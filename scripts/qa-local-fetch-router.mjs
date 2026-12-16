/**
 * QA-only local fetch router (`node --import scripts/qa-local-fetch-router.mjs ...`).
 *
 * Activated strictly when `FRIHET_QA_LOCAL_ROUTES_JSON` is set to a JSON object
 * mapping approved HTTPS origin roots (e.g. `https://qa-sandbox.frihet.io` or
 * `https://langfuse.frihet.io`) to ephemeral loopback HTTP servers
 * (`http://127.0.0.1:<port>`, `http://localhost:<port>`, `http://[::1]:<port>`).
 *
 * Lets unmodified production `dist/index.js`, `src/client.ts`, and
 * `src/observability.ts` execute real TCP HTTP calls against local QA test
 * doubles without modifying any hash-pinned source files.
 */

const ALLOWED_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function validateRouteEntry(from, to) {
  if (typeof from !== "string" || typeof to !== "string") return null;
  let fromUrl;
  let toUrl;
  try {
    fromUrl = new URL(from);
    toUrl = new URL(to);
  } catch {
    return null;
  }
  if (fromUrl.protocol !== "https:" || !fromUrl.hostname || fromUrl.pathname !== "/" || fromUrl.search || fromUrl.hash) {
    return null;
  }
  if (toUrl.protocol !== "http:" || !ALLOWED_LOOPBACK_HOSTS.has(toUrl.hostname.toLowerCase())) {
    return null;
  }
  return {
    fromOrigin: fromUrl.origin,
    targetBase: `${toUrl.origin}${toUrl.pathname === "/" ? "" : toUrl.pathname.replace(/\/+$/u, "")}`,
  };
}

const rawMap = process.env.FRIHET_QA_LOCAL_ROUTES_JSON;
if (rawMap) {
  const routes = JSON.parse(rawMap);
  const entries = Object.entries(routes)
    .map(([from, to]) => validateRouteEntry(from, to))
    .filter((entry) => entry !== null);

  if (entries.length > 0 && typeof globalThis.fetch === "function") {
    const originalFetch = globalThis.fetch.bind(globalThis);
    globalThis.fetch = async (input, init) => {
      const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      let parsedRaw;
      try {
        parsedRaw = new URL(rawUrl);
      } catch {
        return originalFetch(input, init);
      }
      for (const { fromOrigin, targetBase } of entries) {
        if (parsedRaw.origin === fromOrigin) {
          const rewritten = `${targetBase}${parsedRaw.pathname}${parsedRaw.search}${parsedRaw.hash}`;
          if (typeof input === "string" || input instanceof URL) {
            return originalFetch(rewritten, init);
          }
          const cloned = new Request(rewritten, input);
          return originalFetch(cloned, init);
        }
      }
      return originalFetch(input, init);
    };
  }
}
