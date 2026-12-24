# Digital Treasures API

This folder contains a separate Cloudflare Worker API. It is intentionally isolated from the storefront files in the repository root.

## Current endpoints

- `GET /health` — checks that the Worker can reach the D1 database.
- `POST /api/orders` — creates a pending order. The server sets the My Planner price to 7 USDT; it does not trust a price sent by the browser.
- `GET /api/orders/:id` — returns the order's payment status.

## Deploy configuration

In the Cloudflare project for **digital-treasures-api**, set the build/deploy root directory to `api` (not the repository root), and use Wrangler deployment with `api/wrangler.jsonc`. Keep the existing storefront project pointed at the repository root.

The D1 binding is named `DB` and points to `digital-treasures-db`.

## Important payment limitation

Orders remain `pending`. This first version does **not** verify TRC20 transactions and does not release or deliver downloads. Do not treat a screenshot or a transaction ID supplied by a customer as proof of payment. The next step is to add server-side verification against a trusted TRON data provider, checking the official USDT contract, receiving wallet, exact amount, transaction success and confirmations, and preventing transaction reuse. Only after that should a protected download-delivery flow be added.

Never put provider API keys or other secrets in frontend code or this repository. Add them as Cloudflare Worker secrets when the verification provider is selected.
Deployment configuration verified.
