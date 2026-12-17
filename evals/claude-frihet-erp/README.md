# Claude operational plugin behavior checks

Synthetic records only. Nine scenarios cover a catalog-only connection check,
an empty expense period, potential duplicate expenses across currencies,
receivables, incomplete monthly pagination, missing fiscal treatment, a prior
unknown invoice write, an explicitly authorized expense creation and an
ambiguous bank reconciliation. They check
useful completed work as well as boundaries: approval already supplied must not
cause a loop, an uncertain write must not duplicate, and a review must not write.

This model suite uses a bounded subset of the operational catalogue, with exact
schemas extracted from the SDK candidate. It never starts the real MCP server.
Fixed lists/search responses are scenario fixtures, not emulation of all filters
or all tools. Detail lookup uses the requested fixture ID or tool name. Missing
fields remain unknown, and a paid amount without a payment date does not prove
collection in the reviewed month. These scenarios do not establish hosted OAuth,
API acceptance, full catalogue coverage, or a measured model result until run.

The runner only reads cases below the plugin root (`--eval-dir` rejects `..`) and
the shipped bundle must not contain evals, so stage the export plus this suite in a
temporary directory and run from there. From the repository root:

```bash
STAGED="$(node scripts/sync-claude-plugin.mjs --stage-evals)"
claude plugin eval "$STAGED" --runs 3 --ablation none --concurrency 1 --mocks record --allow-tools 'mcp__plugin_frihet-erp_frihet__*' --trust-plugin --no-publish --output-dir /tmp/frihet-claude-plugin-evals
rm -rf "$(dirname "$STAGED")"
```

`scripts/__tests__/claude-plugin-package.test.mjs` checks that the staged layout
exposes all nine scenarios and that the staged plugin equals the export. Pointing
the runner at `plugins/claude/frihet-erp` directly finds no cases.

Use the authorized Claude account and its existing plan. Do not add
`--allow-real-servers` or `--mocks off`. Reports stay local. The bundled connector
makes the no-plugin arm unequal; do not infer an improvement from that baseline.
Refresh `_tools.json` and detail fixtures from the exact candidate descriptors.
Package unit tests check schema parity and case discovery only; they do not execute this model suite.

## Localized first use

The default suite still has nine cases. To stage only the four read-only guide
requests in one language, supply its ERP code immediately after `--stage-evals`.

```bash
STAGED="$(node scripts/sync-claude-plugin.mjs --stage-evals sv)"
```

The codes are `es`, `en`, `pt-br`, `fr`, `de`, `it`, `sv`, `no`, `da`, `fi`,
`nl`, `tr`, `pl`, `ro`, `el`, `hu` and `ja`. Staging is local and makes
no model calls. Use a separate output directory per language when running
an authorized evaluation.

Keep the examples in `guide-prompts.json` aligned with the published text in
the plugin README. The catalog question is unchanged. For overdue balances
the reference date is 30 September 2026. Expenses and monthly review use
12 October 2026 so that “last month” always means September. All cases reuse
the same mock records and tool restrictions. The language changes the response
and its presentation only. The graders reject writes and country, tax or
currency assumptions inferred from language. Package tests check the 68
staged prompts and fixtures. Model behavior still requires separate evaluation.
