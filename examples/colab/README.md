# Open in Colab

Run the Frihet MCP server (`@frihet/mcp-server` 3.1.3) from a Google Colab notebook, driven by the official MCP Python SDK. Nothing to install on your machine.

| Notebook | What it does | Needs a key? | Open |
|---|---|---|---|
| [01-quickstart-demo.ipynb](01-quickstart-demo.ipynb) | Starts the server in demo mode (`FRIHET_DEMO=1`), lists tools, calls read-only tools on example data, and shows the 3.0.0 `confirm: true` refusal. | No | [![Open in Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/Frihet-io/frihet-mcp/blob/main/examples/colab/01-quickstart-demo.ipynb) |
| [02-connect-your-account.ipynb](02-connect-your-account.ipynb) | Connects to your own workspace and makes read-only calls. No writes. | Yes, from Colab Secrets | [![Open in Colab](https://colab.research.google.com/assets/colab-badge.svg)](https://colab.research.google.com/github/Frihet-io/frihet-mcp/blob/main/examples/colab/02-connect-your-account.ipynb) |

## Requirements

- A Google account for Colab. Colab provides Node.js and Python; the notebooks check Node and install it only if it is missing.
- Notebook 02 only: a Frihet API key from [app.frihet.io](https://app.frihet.io) under Settings > API.

## Security rules

- **API keys live in Colab Secrets only.** Click the key icon, add `FRIHET_API_KEY`, switch on "Notebook access". Never paste a key into a cell, a markdown cell or a form field, and never commit one.
- **Do not share a notebook with outputs.** Outputs from notebook 02 contain your business data. Use Edit > Clear all outputs first. The notebooks in this repository are committed without outputs, and CI rejects any that have them.
- **Use test data.** Demo mode uses invented data. Do not type real tax IDs, IBANs or client details into a notebook.
- **Reads only on a real account.** Notebook 02 refuses to call any tool the server does not mark read-only. Write tools need `confirm: true` (see notebook 01 and [docs/effect-policy.md](../../docs/effect-policy.md)); try them only in a test workspace with a separate key.

## How these stay working

Each notebook pins the exact server version (`npx -y @frihet/mcp-server@3.1.3`) and the MCP SDK (`mcp==1.30.0`). CI runs `node scripts/check-colab-notebooks.mjs` (no outputs, no secrets, pins equal `package.json`, badge URLs resolve, notebook 02 read-only) and `node scripts/run-colab-notebooks.mjs`, which executes notebook 01 end to end against the local build by setting `FRIHET_MCP_CMD="node dist/index.js"`. When you bump the package version, update the pin in both notebooks and the version in this README, or CI fails.
