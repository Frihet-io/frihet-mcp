# Workflows and Examples

All examples below use the exact MCP tool names and input schemas implemented in `@frihet/mcp-server`.

## 1. Progressive Disclosure Workflow (Grouped Mode)

When connected to `https://mcp.frihet.io/mcp` or running locally with `FRIHET_TOOL_MODE=grouped`:

```json
{
  "name": "search_tools",
  "arguments": {
    "query": "modelo 303"
  }
}
```

Inspect the full schema and required flags before invoking:

```json
{
  "name": "describe_tool",
  "arguments": {
    "name": "send_invoice"
  }
}
```

## 2. Create a Draft Invoice (`create_invoice`)

Creates a draft invoice (`status` defaults to `"draft"`). No fiscal number, VeriFactu hash, or third-party email is triggered until explicitly issued or sent.

```json
{
  "name": "create_invoice",
  "arguments": {
    "clientName": "Acme Consulting SL",
    "items": [
      {
        "description": "Architecture advisory — March 2026",
        "quantity": 10,
        "unitPrice": 150
      }
    ],
    "issueDate": "2026-03-15",
    "dueDate": "2026-04-14",
    "taxRate": 21,
    "irpfRate": 15,
    "status": "draft",
    "notes": "Payment within 30 days by bank transfer."
  }
}
```

## 3. Send an Invoice by Email (`send_invoice`)

Sending an invoice delivers email to a third party and cannot be recalled, so `confirm: true` is enforced before any API call is attempted.

```json
{
  "name": "send_invoice",
  "arguments": {
    "id": "inv_01JABC123",
    "to": "billing@acme.example",
    "confirm": true
  }
}
```

## 4. Record a Business Expense (`create_expense`)

```json
{
  "name": "create_expense",
  "arguments": {
    "description": "Cloud hosting — March 2026",
    "amount": 124.5,
    "category": "software",
    "date": "2026-03-10",
    "vendor": "Hetzner Online",
    "taxDeductible": true,
    "paidDate": "2026-03-10"
  }
}
```

## 5. Categorize a Bank Transaction (`categorize_transaction`)

Assigns an accounting/tax-deductibility category to an imported bank transaction:

```json
{
  "name": "categorize_transaction",
  "arguments": {
    "id": "tx_01JXYZ789",
    "category": "software",
    "notes": "Monthly infrastructure hosting"
  }
}
```

## 6. Reconcile a Bank Transaction to an Invoice (`match_transaction_to_invoice`)

Links a bank transaction to an existing invoice or expense record. Because this modifies fiscal reconciliation state, `confirm: true` is required.

```json
{
  "name": "match_transaction_to_invoice",
  "arguments": {
    "transactionId": "tx_01JXYZ789",
    "documentId": "inv_01JABC123",
    "documentType": "invoice",
    "confirm": true,
    "notes": "Matched by exact EUR amount and invoice reference"
  }
}
```

## 7. Register a Webhook (`create_webhook`)

Note: the response withholds `secret` from the MCP output boundary while preserving `hasSecret: true`.

```json
{
  "name": "create_webhook",
  "arguments": {
    "name": "Invoice lifecycle events",
    "url": "https://app.example.com/webhooks/frihet",
    "events": ["invoice.created", "invoice.paid"],
    "status": "active",
    "secret": "whsec_replace_with_random_secret"
  }
}
```

## 8. Read Quarterly Spanish VAT Summary (`get_modelo_303_summary`)

`period` uses `YYYY-QN` format (defaults to the current quarter when omitted):

```json
{
  "name": "get_modelo_303_summary",
  "arguments": {
    "period": "2026-Q1"
  }
}
```

Review `regulatory.status` and `notModelled` in the returned payload before preparing any official AEAT filing.
