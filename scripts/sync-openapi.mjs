#!/usr/bin/env node
/**
 * Single-source the OpenAPI spec every Frihet surface publishes.
 *
 * ── Why this exists ────────────────────────────────────────────────────────
 * Four live hosts served four hand-copied openapi.json files. All four said
 * `POST /v1/invoices/:id/credit-note` responds `200` and that "the credit note
 * is created with `sent` status". It responds `201` and creates a DRAFT — no
 * fiscal number, no hash, nothing submitted to VeriFactu. They also omitted the
 * REQUIRED `Idempotency-Key` header, omitted `403` and both `409`s, and
 * inverted `fullCredit`. The oldest copy had been wrong for six weeks. The
 * committed copies had no generator and no gate, so nothing could notice.
 *
 * ── The rule ───────────────────────────────────────────────────────────────
 * CANONICAL is `https://api.frihet.io/openapi.json`, served by the publicApi
 * Cloud Function from the spec BUNDLED WITH ITS OWN DEPLOYED CODE. It cannot
 * describe an API other than the one it is fronting.
 *
 * `api.frihet.io` proxies it live (workers/api-proxy). The full remote-mcp host
 * cannot: Cloudflare Workers Assets serves files from the asset directory
 * before the Worker runs, so `mcp.frihet.io/openapi.json` ships a derived file.
 * The reviewed OpenAI host intentionally publishes no REST/OpenAPI contract;
 * its `/openapi.json` route is pinned to 404 and MCP metadata is authoritative.
 *
 * ── Usage ──────────────────────────────────────────────────────────────────
 *   node scripts/sync-openapi.mjs            # regenerate (run before deploy)
 *   node scripts/sync-openapi.mjs --check    # gate: exit 1 on drift
 *   node scripts/sync-openapi.mjs --live     # also diff what the hosts SERVE
 *
 * ── Pinned mode (#261) ─────────────────────────────────────────────────────
 * `api.frihet.io` can lag the ERP `main` the spec is authored on. To check
 * parity against the spec of the ERP build that is (or will be) DEPLOYED, pin
 * the canonical to an exact backend-repository commit instead of the live origin:
 *
 *   node scripts/sync-openapi.mjs --erp-sha <sha> --write         # sync the Worker copy from that SHA
 *   node scripts/sync-openapi.mjs --erp-sha <sha> --out <file>    # dry run into another file
 *   node scripts/sync-openapi.mjs --check --erp-sha <sha> --expect-sha256 <hex>
 *   node scripts/sync-openapi.mjs --check --live --erp-sha <sha>  # also: does api.frihet.io serve it?
 *
 * <sha> is the full 40-hex commit id. With a pin, --write is the only way to
 * overwrite the committed Worker copy, and it cannot be combined with --check,
 * --live, --expect-sha256 or --out.
 *
 * The pinned spec is `functions/src/openapi.json` at <sha>, read with
 * `git -C $FRIHET_ERP_REPO show <sha>:…` on a local checkout of the backend
 * repository (a default location is used when the variable is unset; no fetch or
 * checkout; a partial clone may still download the blob) and, if that fails,
 * `gh api` on the contents endpoint of the backend repository.
 * `--expect-sha256` hashes the RAW bytes of that file (before any re-format).
 * Without `--erp-sha` nothing below changes: the canonical is the live origin
 * and exit codes stay 0/1/2.
 *
 * Pinned-mode exit codes:
 *   64 usage error
 *    3 pinned spec unreadable (git+gh failed, not JSON, not an OpenAPI document)
 *    4 --expect-sha256 does not match the pinned bytes
 *    1 credit-note guard on the pinned spec
 *    5 committed Worker copy (workers/remote-mcp/public/openapi.json) drifted
 *    6 live api.frihet.io (/openapi.json or /v1/openapi.json) drifted from the pin
 *    1 any other drift (other hosts, retired host)
 *    2 a live host was unreachable and nothing else failed
 * 64, 3, 4 and the guard stop the run at once, in that order. The rest are
 * collected: 5 beats 6, and either beats a plain 1. A 1 does not prove that
 * api.frihet.io matched: it may be listed as unreachable.
 *
 * `--live`, an unpinned run, and a pinned read that falls back to `gh` need
 * network. Wire them into an audit/cron tier, NOT
 * into the PR-blocking tier — a required check that depends on a live host
 * turns someone else's outage into a merge block.
 */

import { readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join, relative, resolve } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Read from the publicApi Cloud Function ORIGIN, not from `api.frihet.io`.
 * `api.frihet.io/openapi.json` is a proxy of this exact response, so the two
 * agree by construction — but reading the origin means this generator cannot
 * be poisoned by an edge cache, a stale Worker deploy, or (as happened here) a
 * redirect that quietly pointed the public alias at a hand-copied file. The
 * public alias is verified separately, under `--live`.
 */
const CANONICAL_URL =
  "https://europe-west1-gen-lang-client-0335716041.cloudfunctions.net/publicApi/openapi.json";

/** Chrome UA: curl's default trips Cloudflare's bot rules and 403s misleadingly. */
const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";

/**
 * Distinguishes "origin unreachable" from every other failure this script
 * reports (drift, malformed spec, missing endpoint) so a transient 503 never
 * masquerades as a content problem in the freshness gate.
 */
class OriginUnavailableError extends Error {}

/**
 * Retry ONLY transient failures — network errors (DNS, timeout, reset) and
 * 5xx responses. A 4xx means the request itself is wrong; retrying it would
 * not help and would hide a real problem behind a slow-looking origin.
 */
async function fetchWithRetry(url, options, attempts = 3, delaysMs = [2000, 8000]) {
  let lastErr;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      // AbortSignal instances are single-use. A signal that timed out during a
      // body read must never poison the next attempt before it starts.
      const res = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(30000),
      });
      if (res.status >= 500) {
        lastErr = new Error(`HTTP ${res.status}`);
      } else if (!res.ok) {
        // A completed 4xx is a semantic/request failure, not an outage.
        return { res };
      } else {
        // The retry boundary includes the complete body transfer. Headers are
        // not availability proof when the stream later stalls or resets.
        return { res, body: await res.text() };
      }
    } catch (err) {
      lastErr = err;
    }
    if (attempt < attempts) {
      await new Promise((r) => setTimeout(r, delaysMs[attempt - 1] ?? delaysMs.at(-1)));
    }
  }
  throw new OriginUnavailableError(lastErr instanceof Error ? lastErr.message : String(lastErr));
}

/** The full-host derived artifact this repo owns. */
const FULL_ASSET = join(root, "workers/remote-mcp/public/openapi.json");
const RETIRED_OPENAI_URL = "https://openai-mcp.frihet.io/openapi.json";

/**
 * EVERY host that publishes an openapi.json, not just this repo's.
 *
 * The drift was never confined to one repo — four surfaces across three repos
 * served the same false credit-note contract, and each repo's own gates were
 * blind to the other three. `owner` says who fixes a red line; this list is the
 * only place that sees all of them at once.
 */
const LIVE_HOSTS = [
  { url: "https://api.frihet.io/openapi.json", owner: "frihet-mcp (workers/api-proxy)", kind: "full" },
  { url: "https://mcp.frihet.io/openapi.json", owner: "frihet-mcp (workers/remote-mcp)", kind: "full" },
  { url: "https://www.frihet.io/openapi.json", owner: "Frihet-Saas-Website (prebuild sync)", kind: "public-projection" },
  { url: "https://docs.frihet.io/openapi.json", owner: "frihet-docs (vercel-build sync)", kind: "full" },
  { url: "https://app.frihet.io/openapi.json", owner: "Frihet-ERP (apps/erp/public, needs a frontend deploy)", kind: "full" },
];

const argv = process.argv.slice(2);
const args = new Set(argv);
const CHECK = args.has("--check");
const LIVE = args.has("--live");

/** Distinct codes for the pinned mode; 0/1/2 (ok / fail / origin unavailable) keep their historical meaning. */
const EXIT = {
  PIN_UNREADABLE: 3,
  SHA256_MISMATCH: 4,
  COMMITTED_DRIFT: 5,
  LIVE_DRIFT: 6,
  USAGE: 64,
};

// An unrecognised argument must stop the run. Ignoring it is how a typo like
// `--erp_sha X` or `--expect-sha-256 Y` would silently fall back to the unpinned
// canonical, or skip the hash assertion, and report green; and `--help` would
// regenerate (overwrite) the committed Worker copy.
const BOOLEAN_FLAGS = new Set(["--check", "--live", "--write"]);
const VALUE_FLAGS = new Set(["--erp-sha", "--expect-sha256", "--out"]);
for (let i = 0; i < argv.length; i++) {
  const name = argv[i].split("=")[0];
  if (BOOLEAN_FLAGS.has(argv[i])) continue;
  if (VALUE_FLAGS.has(name)) {
    if (!argv[i].includes("=")) i++; // its value; presence is validated by optionValue()
    continue;
  }
  usageError(
    `unknown argument ${JSON.stringify(argv[i])} (known: ${[...BOOLEAN_FLAGS, ...VALUE_FLAGS].join(", ")})`,
  );
}

/** `--name value` or `--name=value`. A flag with no value is a usage error, never a silent no-op. */
function optionValue(name) {
  const hits = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name) {
      const v = argv[i + 1];
      if (v === undefined || v.startsWith("--")) usageError(`${name} needs a value`);
      hits.push(v);
    } else if (argv[i].startsWith(`${name}=`)) {
      hits.push(argv[i].slice(name.length + 1));
    }
  }
  if (hits.length > 1) usageError(`${name} given more than once`);
  if (hits[0] === "") usageError(`${name} needs a value`);
  return hits[0];
}

function usageError(msg) {
  console.error(`USAGE: ${msg}`);
  process.exit(EXIT.USAGE);
}

const WRITE = args.has("--write");
const ERP_SHA = optionValue("--erp-sha")?.toLowerCase();
const EXPECT_SHA256 = optionValue("--expect-sha256");
const OUT = optionValue("--out");
// Full id only: `git show` and GitHub's `?ref=` also resolve a branch or tag
// that happens to be named like an abbreviated SHA.
if (ERP_SHA !== undefined && !/^[0-9a-f]{40}$/.test(ERP_SHA)) {
  usageError(`--erp-sha must be a full 40 hex-digit commit SHA, got ${JSON.stringify(ERP_SHA)}`);
}
if (EXPECT_SHA256 !== undefined && !/^[0-9a-f]{64}$/i.test(EXPECT_SHA256)) {
  usageError("--expect-sha256 must be 64 hex digits");
}
if (EXPECT_SHA256 !== undefined && ERP_SHA === undefined) {
  // A sha256 with nothing pinned would be compared to nothing and look green.
  usageError("--expect-sha256 requires --erp-sha");
}
if (OUT !== undefined && CHECK) usageError("--out only applies when regenerating (without --check)");
if (WRITE) {
  if (ERP_SHA === undefined) usageError("--write requires --erp-sha (unpinned runs write unless --check)");
  if (CHECK || LIVE || EXPECT_SHA256 !== undefined || OUT !== undefined) {
    usageError("--write cannot be combined with --check, --live, --expect-sha256 or --out");
  }
} else if (ERP_SHA !== undefined && !CHECK) {
  // Under a pin, overwriting the committed copy is opt-in: a run that reads like
  // a check (--live, --expect-sha256) must never rewrite it.
  if (OUT === undefined) usageError("with --erp-sha pass --check, --out <file> or --write (overwrites the Worker copy)");
  if (isWorkerCopy(resolve(process.cwd(), OUT))) usageError("--out points at the committed Worker copy; use --write");
}

/** Same file by identity, so a symlink or a case-variant path does not slip through. */
function isWorkerCopy(path) {
  if (path === FULL_ASSET) return true;
  if (!existsSync(path) || !existsSync(FULL_ASSET)) return false;
  const [a, b] = [statSync(path), statSync(FULL_ASSET)];
  return a.dev === b.dev && a.ino === b.ino;
}

const ERP_SPEC_PATH = "functions/src/openapi.json";

/**
 * Bytes of functions/src/openapi.json at an exact backend-repository commit.
 * 1) read-only local `git show` (no fetch/checkout); 2) `gh api` raw fallback.
 * Both failures are reported together so the operator sees why each missed.
 */
function readPinnedBytes(sha) {
  const repo = process.env.FRIHET_ERP_REPO || join(homedir(), "Documents/Frihet-ERP");
  const errors = [];
  try {
    return execFileSync("git", ["-C", repo, "show", `${sha}:${ERP_SPEC_PATH}`], {
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    errors.push(`git -C ${repo} show: ${String(err.stderr || err.message).trim().split("\n")[0]}`);
  }
  try {
    return execFileSync(
      "gh",
      ["api", `repos/berthelius/Frihet-ERP/contents/${ERP_SPEC_PATH}?ref=${sha}`, "-H", "Accept: application/vnd.github.raw"],
      { maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] },
    );
  } catch (err) {
    errors.push(`gh api: ${String(err.stderr || err.message).trim().split("\n")[0]}`);
  }
  throw new Error(errors.join(" | "));
}

async function fetchSpec(url) {
  const { res, body } = await fetchWithRetry(`${url}?cb=${Date.now()}`, {
    headers: { "User-Agent": UA, Accept: "application/json" },
    // Without a signal, undici waits 300 000 ms on a blackholed host — six
    // hosts is a half-hour hang instead of a red gate. 30 s covers a Cloud
    // Function cold start on a 372 KB body (warm is ~1 s).
  });
  if (!res.ok) throw new Error(`GET ${url} → HTTP ${res.status}`);
  // Parsing and semantic validation deliberately sit outside the retry
  // boundary: a completed malformed/non-spec response is drift, not outage.
  return assertIsSpec(JSON.parse(body), url);
}

/**
 * A 200 with parseable JSON is NOT a spec. `JSON.parse` rejects HTML and
 * truncation and nothing else, so an error envelope (`{"error":"Not found"}`,
 * which this API serves with 200 from some handlers) would sail through: in
 * generate mode it gets written verbatim over the published artifact, and in
 * `--live` mode `creditNoteContract` returns null and the host is reported as
 * "ok". Both are false greens on the exact surface this script exists to
 * protect, so assert the floor before anything downstream trusts the payload.
 */
function assertIsSpec(doc, url) {
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    throw new Error(`GET ${url} → not a JSON object`);
  }
  if (typeof doc.openapi !== "string") {
    throw new Error(`GET ${url} → no "openapi" version field — this is not an OpenAPI document`);
  }
  const paths = doc.paths;
  if (!paths || typeof paths !== "object" || Object.keys(paths).length === 0) {
    throw new Error(`GET ${url} → OpenAPI document with 0 paths`);
  }
  return doc;
}

/**
 * Stable serialization so a key-order change alone never reads as drift, and
 * so two structurally identical specs always produce the same bytes.
 */
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((k) => [k, stable(value[k])]),
    );
  }
  return value;
}

const fingerprint = (spec) => JSON.stringify(stable(spec));

/** What the credit-note operation claims — the exact thing that drifted. */
function creditNoteContract(spec) {
  const path = Object.keys(spec.paths ?? {}).find((p) => p.endsWith("/credit-note"));
  if (!path) return null;
  const op = spec.paths[path].post ?? {};
  return {
    path,
    responses: Object.keys(op.responses ?? {}).sort().join(","),
    requiresIdempotencyKey: (op.parameters ?? []).some(
      (p) => p?.name === "Idempotency-Key" && p.required === true,
    ),
    // The exact stale sentence, present tense. Canonical mentions `sent`
    // status too — to say the old behaviour is GONE — so a bare
    // /`sent` status/ match flags the correct spec as broken.
    saysSent: /credit note is created with `sent` status/.test(op.description ?? ""),
  };
}

const PINNED = ERP_SHA !== undefined;
const fail = [];
/** Pinned-mode exit codes raised by a failure; empty in unpinned mode (exit stays 1). */
const failCodes = new Set();
const flag = (code) => {
  if (PINNED) failCodes.add(code);
};
const outages = [];
const note = (m) => console.log(m);

let canonical;
let canonicalLabel = CANONICAL_URL;
let pinnedSha256;
if (ERP_SHA !== undefined) {
  canonicalLabel = `Frihet-ERP@${ERP_SHA}:${ERP_SPEC_PATH}`;
  let bytes;
  try {
    bytes = readPinnedBytes(ERP_SHA);
    pinnedSha256 = createHash("sha256").update(bytes).digest("hex");
    canonical = assertIsSpec(JSON.parse(bytes.toString("utf8")), canonicalLabel);
  } catch (err) {
    console.error(`\nPIN_UNREADABLE: ${canonicalLabel} — ${err instanceof Error ? err.message : String(err)}`);
    process.exit(EXIT.PIN_UNREADABLE);
  }
  if (EXPECT_SHA256 !== undefined && pinnedSha256 !== EXPECT_SHA256.toLowerCase()) {
    console.error(
      `\nSHA256_MISMATCH: ${canonicalLabel} hashes to ${pinnedSha256}, expected ${EXPECT_SHA256.toLowerCase()}`,
    );
    process.exit(EXIT.SHA256_MISMATCH);
  }
} else {
  try {
    canonical = await fetchSpec(CANONICAL_URL);
  } catch (err) {
    if (err instanceof OriginUnavailableError) {
      console.error(`\nORIGIN_UNAVAILABLE: canonical spec unreachable after retries — ${err.message}`);
      process.exit(2);
    }
    throw err;
  }
}
const canonicalBytes = `${JSON.stringify(canonical, null, 2)}\n`;
const cn = creditNoteContract(canonical);

note(`canonical  ${canonicalLabel}`);
if (pinnedSha256) note(`           sha256 ${pinnedSha256}`);
note(`           ${Object.keys(canonical.paths ?? {}).length} paths`);
if (cn) {
  note(`           credit-note responses: ${cn.responses}`);
  note(`           Idempotency-Key required: ${cn.requiresIdempotencyKey}`);
}

// A canonical that itself carries the falsehood must stop the run — otherwise
// this script would faithfully propagate it to every surface.
//
// It has to stop HERE, not at the exit below: `fail.push` is not a stop, and
// the generate branch 20 lines down writes the published artifact before
// `process.exit(1)` is ever reached. The guard then "fails" with the poisoned
// spec already on disk, one `wrangler deploy` away from mcp.frihet.io.
if (cn?.saysSent) {
  console.error(
    "\nFAIL (1):\n  - CANONICAL describes the credit note as created with `sent` status. " +
      "It creates a draft. Fix functions/src/openapi.yaml in Frihet-ERP before syncing anything.",
  );
  process.exit(1);
}

// Canonical must carry the operation this script is here to police. Losing it
// means the endpoint was renamed or dropped upstream — the loudest drift there
// is, and the one that would otherwise surface as a null-deref stack trace.
if (!cn) {
  console.error(
    "\nFAIL (1):\n  - CANONICAL has no `*/credit-note` path. Either the endpoint moved " +
      "(update this script) or the origin is serving something that is not the Frihet API.",
  );
  process.exit(1);
}

// ── committed artifacts ─────────────────────────────────────────────────────
if (CHECK) {
  if (!existsSync(FULL_ASSET)) {
    fail.push(`${relative(root, FULL_ASSET)} is missing`);
    flag(EXIT.COMMITTED_DRIFT);
  } else {
    const committed = JSON.parse(readFileSync(FULL_ASSET, "utf8"));
    if (fingerprint(committed) !== fingerprint(canonical)) {
      const c = creditNoteContract(committed);
      fail.push(
        `${relative(root, FULL_ASSET)} has drifted from canonical` +
          (c ? ` (credit-note responses ${c.responses} vs ${cn.responses})` : "") +
          (PINNED
            ? ` — regenerate with \`node scripts/sync-openapi.mjs --erp-sha ${ERP_SHA} --write\``
            : " — regenerate with `node scripts/sync-openapi.mjs`"),
      );
      flag(EXIT.COMMITTED_DRIFT);
    } else {
      note(`ok         ${relative(root, FULL_ASSET)} matches canonical`);
    }
  }
} else {
  const target = OUT === undefined ? FULL_ASSET : resolve(process.cwd(), OUT);
  writeFileSync(target, canonicalBytes);
  note(`wrote      ${OUT === undefined ? relative(root, FULL_ASSET) : OUT}`);
}

// ── what the hosts actually SERVE ───────────────────────────────────────────
// A committed file that matches proves nothing about a host that was never
// redeployed — that is exactly how app.frihet.io ended up a deploy behind.
if (LIVE) {
  // Pinned: api.frihet.io is the surface the deploy changes, so its /v1 alias is
  // compared too and a mismatch has its own exit code (LIVE_DRIFT).
  const hosts = PINNED
    ? [
        ...LIVE_HOSTS,
        { url: "https://api.frihet.io/v1/openapi.json", owner: "frihet-mcp (workers/api-proxy)", kind: "full" },
      ]
    : LIVE_HOSTS;
  for (const host of hosts) {
    const isApiHost = PINNED && new URL(host.url).hostname === "api.frihet.io";
    let served;
    try {
      served = await fetchSpec(host.url);
    } catch (err) {
      if (err instanceof OriginUnavailableError) {
        outages.push(`${host.url}: ${err.message} — owner: ${host.owner}`);
      } else {
        fail.push(`${host.url}: ${err.message}`);
        if (isApiHost) flag(EXIT.LIVE_DRIFT);
      }
      continue;
    }
    if (host.kind === "public-projection") {
      const servedPaths = Object.keys(served.paths ?? {});
      const canonicalPaths = new Set(Object.keys(canonical.paths ?? {}));
      const unknownPaths = servedPaths.filter((p) => !canonicalPaths.has(p));
      const servedCn = creditNoteContract(served);
      if (unknownPaths.length > 0) {
        fail.push(
          `${host.url} serves unexpected paths not in canonical: ${unknownPaths.join(", ")} — owner: ${host.owner}`,
        );
      } else if (servedCn?.saysSent) {
        fail.push(`${host.url} still describes credit note as created with 'sent' status — owner: ${host.owner}`);
      } else if (servedPaths.length < 80) {
        fail.push(`${host.url} serves only ${servedPaths.length} paths (expected at least 80) — owner: ${host.owner}`);
      } else {
        note(`ok         ${host.url} is a valid public projection (${servedPaths.length} paths, subset of canonical)`);
      }
    } else if (fingerprint(served) !== fingerprint(canonical)) {
      fail.push(
        `${host.url} serves ${Object.keys(served.paths ?? {}).length} paths and does not match the ` +
          `full canonical (${Object.keys(canonical.paths ?? {}).length} paths) — a committed fix still ` +
          `needs the owning surface to deploy — owner: ${host.owner}`,
      );
      if (isApiHost) flag(EXIT.LIVE_DRIFT);
    } else {
      note(`ok         ${host.url} matches the full canonical`);
    }
  }

  try {
    const { res } = await fetchWithRetry(`${RETIRED_OPENAI_URL}?cb=${Date.now()}`, {
      headers: { "User-Agent": UA, Accept: "application/json" },
    });
    if (res.status !== 404) {
      fail.push(
        `${RETIRED_OPENAI_URL} must return 404 because the reviewed connector publishes no REST/OpenAPI contract; got HTTP ${res.status}`,
      );
    } else {
      note(`ok         ${RETIRED_OPENAI_URL} is retired (HTTP 404)`);
    }
  } catch (err) {
    if (err instanceof OriginUnavailableError) outages.push(`${RETIRED_OPENAI_URL}: ${err.message}`);
    else fail.push(`${RETIRED_OPENAI_URL}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

if (fail.length) {
  console.error(`\nFAIL (${fail.length}):`);
  for (const f of fail) console.error(`  - ${f}`);
  if (outages.length) {
    console.error(`\nAlso unreachable (${outages.length}, not counted as drift):`);
    for (const o of outages) console.error(`  - ${o}`);
  }
  // Unpinned: always 1. Pinned: 5 if raised, else 6 if raised, else 1.
  process.exit(failCodes.size ? Math.min(...failCodes) : 1);
}
if (outages.length) {
  console.error(`\nORIGIN_UNAVAILABLE (${outages.length}):`);
  for (const o of outages) console.error(`  - ${o}`);
  process.exit(2);
}
note("\nOK");
