# Digital Treasures API

This Cloudflare Worker powers secure USDT TRC20 checkout and digital-file delivery for the Digital Treasures storefront.

## Production endpoints

- `GET /health` — checks Worker and D1 connectivity and reports whether payment verification is configured.
- `POST /api/orders` — creates a pending order using the published product catalog and the server-side USDT price. The browser cannot choose the amount.
- `GET /api/orders/:id` — retrieves the payment state for an order.
- `POST /api/orders/recover` — restores an order using its order number, checkout email, and product ID; returns secure download access only for paid, unexpired orders. My Planner keeps its legacy download route.
- `POST /api/orders/:id/verify` — checks a submitted transaction against confirmed TRON USDT transfers, validates the receiving wallet, official token contract and exact amount, and prevents transaction-ID reuse.
- `GET /api/download/:token` — legacy download endpoint reserved exclusively for My Planner.
- `GET /api/download/:token/files` — returns the complete attachment list for a paid, unexpired non-legacy product order. Gumroad's temporary signed URLs are not exposed.
- `GET /api/download/:token/:index` — streams the selected attachment through the Worker after checking paid status and link expiry.

## Checkout behavior

- My Planner uses `my-planner.html`.
- Other published products use `product-checkout.html?id=<Gumroad product ID>`.
- Both checkout pages offer cross-device order recovery using the original order number and checkout email; recovery never creates a new order.
- Only published products in `gumroad-products.json` are eligible for checkout.
- Pay-what-you-want products use their published minimum as a fixed USDT amount.
- A successful generic-product payment unlocks every attached Gumroad file, preserving attachment order and repeated filenames.
- Downloads are served only while the order's download token is active. Missing, mismatched, or unsafe Gumroad attachment URLs fail closed.

## Cloudflare configuration

Deploy from the repository's `api` directory using `api/wrangler.jsonc`:

```bash
npx wrangler deploy --config api/wrangler.jsonc
```

The Worker is named `digital-treasures-api`. Its D1 binding is `DB`, connected to `digital-treasures-db`.

Required Production Worker secrets:
- `TRONGRID_API_KEY`
- `GUMROAD_ACCESS_TOKEN`
- `GITHUB_FILES_TOKEN` (used by the legacy My Planner file path)

Keep `keep_vars: true` enabled so existing runtime variables are preserved during deployment. Never place secrets in source files, frontend code, logs, or this repository.

## Database

The `orders` table stores the product ID, order amount, payment status, transaction ID, download token and expiry. Apply committed SQL migrations to the intended D1 database before deploying a schema-dependent change.

## Safe testing

The GitHub Actions workflow runs isolated simulations for payment verification, duplicate transaction rejection, attachment validation, complete multi-file manifests, indexed streaming, expiry checks, checkout structure, catalog integrity and a Wrangler dry-run build. These tests do not send real USDT and do not deploy the Worker.

A passing simulation or dry-run is not a substitute for a controlled production verification. Never use a real customer's payment or a real transaction ID for test cases.
