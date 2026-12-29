import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { findMatchingUsdtTransfer } from "../src/tron-transfer.mjs";
import { verifyOrderPayment } from "../src/verify-payment.mjs";
import { rateLimitResponse } from "../src/rate-limit.mjs";

const config = "api/wrangler.jsonc";

async function testRateLimitGuard() {
  const request = new Request("https://unit.test/api/orders", {
    method: "POST",
    headers: { "CF-Connecting-IP": "203.0.113.9" }
  });
  let received;
  const allowed = await rateLimitResponse({
    request,
    env: { API_RATE_LIMITER: { async limit(args) { received = args; return { success: true }; } } },
    scope: "create-order",
    weight: 3,
    json: (data, status = 200) => new Response(JSON.stringify(data), { status })
  });
  if (allowed !== null || received?.key !== "create-order:203.0.113.9" || received?.delta !== 3) {
    throw new Error("Rate limiter did not use the scoped client key and expected request weight.");
  }
  const blocked = await rateLimitResponse({
    request,
    env: { API_RATE_LIMITER: { async limit() { return { success: false }; } } },
    scope: "verify-payment",
    weight: 10,
    json: (data, status = 200) => new Response(JSON.stringify(data), { status })
  });
  if (blocked?.status !== 429) throw new Error("Rate-limited requests were not rejected with HTTP 429.");
  const missingIp = await rateLimitResponse({
    request: new Request("https://unit.test/api/orders"),
    env: { API_RATE_LIMITER: { async limit() { return { success: true }; } } },
    scope: "create-order",
    weight: 3,
    json: (data, status = 200) => new Response(JSON.stringify(data), { status })
  });
  if (missingIp?.status !== 503) throw new Error("Requests without a trusted Cloudflare client IP were not failed closed.");
  const unavailable = await rateLimitResponse({
    request,
    env: { API_RATE_LIMITER: { async limit() { throw new Error("simulated limiter outage"); } } },
    scope: "create-order",
    weight: 3,
    json: (data, status = 200) => new Response(JSON.stringify(data), { status })
  });
  if (unavailable?.status !== 503) throw new Error("Rate limiter failures were not handled fail-closed.");
}
await testRateLimitGuard();
const database = "digital-treasures-db";
const port = 8793;
const base = `http://127.0.0.1:${port}`;

function run(command, args) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    env: { ...process.env, CI: "true", CLOUDFLARE_SEND_METRICS: "false" }
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed:
${result.stdout}
${result.stderr}`);
  }
  return result.stdout;
}

// Simulated TronGrid fixtures exercise the same matcher used by the Worker.
const simulatedTxid = "9".repeat(64);
const simulatedWallet = "TTestReceivingWallet";
const simulatedContract = "TTestUsdtContract";
const validTransfer = {
  type: "Transfer",
  transaction_id: simulatedTxid,
  to: simulatedWallet,
  token_info: { address: simulatedContract },
  value: "19000000",
  block_timestamp: 2_000_000
};
const transferCases = [
  ["valid exact USDT transfer", validTransfer, true],
  ["wrong amount", { ...validTransfer, value: "18999999" }, false],
  ["wrong receiving wallet", { ...validTransfer, to: "TWrongWallet" }, false],
  ["wrong token contract", { ...validTransfer, token_info: { address: "TWrongContract" } }, false],
  ["wrong transaction ID", { ...validTransfer, transaction_id: "8".repeat(64) }, false],
  ["non-transfer event", { ...validTransfer, type: "Approval" }, false],
  ["transfer before order creation", { ...validTransfer, block_timestamp: 999_999 }, false],
  ["missing transfer timestamp", (({ block_timestamp, ...rest }) => rest)(validTransfer), false]
];
for (const [label, transfer, expected] of transferCases) {
  const matched = findMatchingUsdtTransfer([transfer], simulatedTxid, simulatedWallet, simulatedContract, 19, 1_000_000);
  if (Boolean(matched) !== expected) throw new Error("Simulated TronGrid check failed: " + label);
}
if (findMatchingUsdtTransfer(null, simulatedTxid, simulatedWallet, simulatedContract, 19, 1_000_000) !== null) {
  throw new Error("Malformed TronGrid transfer list was not rejected.");
}


async function runPaymentVerifyIntegration(simulatedValue, expectedStatus, txidAlreadyUsed = false, simulatedTimestamp = 2_000_000) {
  const orderId = "66666666-6666-4666-8666-666666666666";
  const txid = "7".repeat(64);
  const order = {
    id: orderId,
    product_id: nonPlannerProductIdForVerifyTest,
    amount: 19,
    payment_status: "pending",
    transaction_id: null,
    download_token: "a".repeat(64),
    download_expires_at: null,
    created_at_ms: 1_000_000
  };
  const existingTransactionIds = new Set(txidAlreadyUsed ? [txid] : []);
  const db = {
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async first() {
              if (sql.includes("SELECT id, product_id, amount")) return { ...order };
              if (sql.includes("SELECT product_id, payment_status, transaction_id")) return { ...order };
              throw new Error("Unexpected mock D1 first() query: " + sql);
            },
            async run() {
              if (!sql.includes("UPDATE orders")) throw new Error("Unexpected mock D1 run() query: " + sql);
              const [usedTxid, token, id, duplicateTxid] = args;
              if (order.id === id && order.payment_status === "pending" && !order.transaction_id && usedTxid === duplicateTxid && !existingTransactionIds.has(usedTxid)) {
                existingTransactionIds.add(usedTxid);
                order.transaction_id = usedTxid;
                order.payment_status = "paid";
                order.download_token = order.download_token || token;
                order.download_expires_at = "2099-01-01T00:00:00.000Z";
                return { meta: { changes: 1 } };
              }
              return { meta: { changes: 0 } };
            }
          };
        }
      };
    }
  };
  const originalFetch = globalThis.fetch;
  let requestedUrl = "";
  globalThis.fetch = async (url, options) => {
    requestedUrl = String(url);
    if (!requestedUrl.startsWith("https://api.trongrid.io/")) throw new Error("Unexpected network request in payment test.");
    if (options?.headers?.["TRON-PRO-API-KEY"] !== "isolated-test-key") throw new Error("TronGrid API key header was not passed.");
    if (options?.redirect !== "error") throw new Error("TronGrid requests carrying the API key must reject redirects.");
    return new Response(JSON.stringify({
      data: [{
        type: "Transfer",
        transaction_id: txid,
        to: "TTestReceivingWallet",
        token_info: { address: "TTestUsdtContract" },
        value: String(simulatedValue),
        block_timestamp: simulatedTimestamp
      }],
      meta: {}
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };
  try {
    const response = await verifyOrderPayment({ request: new Request("https://unit.test/api/orders/" + orderId + "/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ txid })
    }), env: { DB: db, TRONGRID_API_KEY: "isolated-test-key" }, orderId,
      json: (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }),
      isDownloadActive: (value) => Date.parse(value) > Date.now(),
      createDownloadToken: () => "8".repeat(64),
      receivingWallet: "TTestReceivingWallet",
      usdtContract: "TTestUsdtContract"
    });
    const payload = await response.json();
    if (response.status !== expectedStatus) throw new Error("Payment verify integration returned " + response.status + " instead of " + expectedStatus + ": " + JSON.stringify(payload));
    const params = new URL(requestedUrl).searchParams;
    if (params.get("only_confirmed") !== "true" || params.get("contract_address") !== "TTestUsdtContract") {
      throw new Error("Payment verification did not request confirmed transfers for the configured USDT contract.");
    }
    if (expectedStatus === 200) {
      if (payload.paymentStatus !== "paid" || !payload.filesUrl || order.payment_status !== "paid" || order.transaction_id !== txid) {
        throw new Error("A matching simulated transfer did not complete the paid-order transition.");
      }
      if (payload.downloadUrl !== null) throw new Error("Non-My Planner payment unexpectedly received the legacy download URL.");
      const firstRequestedUrl = requestedUrl;
      const restoredResponse = await verifyOrderPayment({ request: new Request("https://unit.test/api/orders/" + orderId + "/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ txid: "0".repeat(64) })
      }), env: { DB: db, TRONGRID_API_KEY: "isolated-test-key" }, orderId,
        json: (data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } }),
        isDownloadActive: (value) => Date.parse(value) > Date.now(),
        createDownloadToken: () => "9".repeat(64),
        receivingWallet: "TTestReceivingWallet",
        usdtContract: "TTestUsdtContract"
      });
      const restoredPayload = await restoredResponse.json();
      if (restoredResponse.status !== 200 || restoredPayload.paymentStatus !== "paid" ||
          !restoredPayload.filesUrl || restoredPayload.downloadUrl !== null || requestedUrl !== firstRequestedUrl) {
        throw new Error("An already-paid generic order did not restore its file manifest without another blockchain lookup.");
      }
    } else if (expectedStatus === 202) {
      if (payload.paymentStatus !== "pending" || order.payment_status !== "pending" || order.transaction_id !== null) {
        throw new Error("A mismatched simulated transfer changed the order payment state.");
      }
    } else if (expectedStatus === 409) {
      if (!payload.error?.includes("already been used") || order.payment_status !== "pending" || order.transaction_id !== null) {
        throw new Error("A reused simulated TXID was not rejected while leaving the order unpaid.");
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
}

const nonPlannerProductIdForVerifyTest = "runtime-test-product";
await runPaymentVerifyIntegration(19000000, 200);
await runPaymentVerifyIntegration(18999999, 202);
await runPaymentVerifyIntegration(19000000, 409, true);
await runPaymentVerifyIntegration(19000000, 202, false, 999_999);

const schema = `CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  product_name TEXT NOT NULL,
  amount REAL NOT NULL,
  currency TEXT DEFAULT 'USDT',
  network TEXT DEFAULT 'TRC20',
  customer_email TEXT,
  transaction_id TEXT UNIQUE,
  payment_status TEXT DEFAULT 'pending',
  download_token TEXT UNIQUE,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  paid_at TEXT,
  download_expires_at TEXT,
  product_id TEXT
);`;

run("npx", ["--yes", "wrangler@4", "d1", "execute", database, "--local", "--config", config, "--command", schema]);

const catalog = JSON.parse(fs.readFileSync("gumroad-products.json", "utf8"));
const nonPlanner = catalog.products.find((item) =>
  item?.published === true && item.id !== "C-lYYbH0VxbGVykPvWFdqQ==" && typeof item.id === "string"
);
if (!nonPlanner) throw new Error("No published non-My Planner product is available for download-route tests.");
const productIdSql = nonPlanner.id.replaceAll("'", "''");
const seedSql =
  "INSERT OR REPLACE INTO orders " +
  "(id, product_id, product_name, amount, currency, network, customer_email, payment_status, download_token, download_expires_at) VALUES " +
  "('11111111-1111-4111-8111-111111111111', '" + productIdSql + "', 'Runtime test paid product', 1, 'USDT', 'TRC20', 'runtime-test@example.invalid', 'paid', '" + "b".repeat(64) + "', '2099-01-01T00:00:00.000Z'), " +
  "('22222222-2222-4222-8222-222222222222', '" + productIdSql + "', 'Runtime test expired product', 1, 'USDT', 'TRC20', 'runtime-test@example.invalid', 'paid', '" + "c".repeat(64) + "', '2000-01-01T00:00:00.000Z'), " +
  "('33333333-3333-4333-8333-333333333333', '" + productIdSql + "', 'Runtime test unpaid product', 1, 'USDT', 'TRC20', 'runtime-test@example.invalid', 'pending', '" + "d".repeat(64) + "', '2099-01-01T00:00:00.000Z'), " +
  "('66666666-6666-4666-8666-666666666666', 'C-lYYbH0VxbGVykPvWFdqQ==', 'Runtime test My Planner paid', 7, 'USDT', 'TRC20', 'runtime-test@example.invalid', 'paid', '" + "9".repeat(64) + "', '2099-01-01T00:00:00.000Z'), " +
  "('77777777-7777-4777-8777-777777777777', 'C-lYYbH0VxbGVykPvWFdqQ==', 'Runtime test My Planner pending', 7, 'USDT', 'TRC20', 'runtime-test@example.invalid', 'pending', '" + "7".repeat(64) + "', '2099-01-01T00:00:00.000Z'), " +
  "('88888888-8888-4888-8888-888888888888', 'C-lYYbH0VxbGVykPvWFdqQ==', 'Runtime test My Planner expired', 7, 'USDT', 'TRC20', 'runtime-test@example.invalid', 'paid', '" + "8".repeat(64) + "', '2000-01-01T00:00:00.000Z')";
run("npx", ["--yes", "wrangler@4", "d1", "execute", database, "--local", "--config", config, "--command", seedSql]);

const worker = spawn("npx", ["--yes", "wrangler@4", "dev", "--local", "--config", config, "--port", String(port), "--ip", "127.0.0.1"], {
  stdio: "ignore",
  env: { ...process.env, CI: "true", CLOUDFLARE_SEND_METRICS: "false" }
});

async function request(path, options) {
  const headers = new Headers(options?.headers || {});
  if (!headers.has("CF-Connecting-IP")) headers.set("CF-Connecting-IP", "127.0.0.1");
  const response = await fetch(base + path, { ...options, headers });
  const body = await response.json();
  return { status: response.status, body };
}

try {
  let ready = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    if (worker.exitCode !== null) throw new Error("Local Wrangler Worker exited before becoming ready.");
    try {
      const health = await request("/health");
      if (health.status === 200 && health.body.ok === true && health.body.database === "connected") {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!ready) throw new Error("Local Worker did not become healthy within 40 seconds.");

  const allowedOrigin = "https://bin-lagrat.github.io";
  const preflight = await fetch(base + "/api/orders/recover", {
    method: "OPTIONS",
    headers: {
      Origin: allowedOrigin,
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "content-type"
    }
  });
  if (preflight.status !== 204 ||
      preflight.headers.get("Access-Control-Allow-Origin") !== allowedOrigin ||
      !preflight.headers.get("Access-Control-Allow-Methods")?.includes("POST") ||
      preflight.headers.get("Access-Control-Allow-Headers") !== "Content-Type" ||
      preflight.headers.get("Access-Control-Allow-Origin") === "*" ||
      preflight.headers.get("Vary") !== "Origin" ||
      preflight.headers.get("X-Content-Type-Options") !== "nosniff" ||
      preflight.headers.get("X-Frame-Options") !== "DENY" ||
      preflight.headers.get("Referrer-Policy") !== "no-referrer" ||
      preflight.headers.get("Permissions-Policy") !== "camera=(), microphone=(), geolocation=()" ||
      preflight.headers.get("Strict-Transport-Security") !== "max-age=31536000") {
    throw new Error("Allowed-origin CORS preflight returned unsafe or incomplete headers.");
  }

  const rejectedOrigin = "https://attacker.invalid";
  const rejectedPreflight = await fetch(base + "/api/orders/recover", {
    method: "OPTIONS",
    headers: {
      Origin: rejectedOrigin,
      "Access-Control-Request-Method": "POST"
    }
  });
  if (rejectedPreflight.status !== 204 ||
      rejectedPreflight.headers.get("Access-Control-Allow-Origin") === rejectedOrigin ||
      rejectedPreflight.headers.get("Access-Control-Allow-Origin") === "*") {
    throw new Error("CORS unexpectedly authorized an unlisted origin.");
  }

  const healthWithOrigin = await fetch(base + "/health", {
    headers: { Origin: allowedOrigin }
  });
  if (healthWithOrigin.status !== 200 ||
      healthWithOrigin.headers.get("Access-Control-Allow-Origin") !== allowedOrigin ||
      healthWithOrigin.headers.get("Cache-Control") !== "no-store" ||
      healthWithOrigin.headers.get("Vary") !== "Origin" ||
      healthWithOrigin.headers.get("X-Content-Type-Options") !== "nosniff" ||
      healthWithOrigin.headers.get("X-Frame-Options") !== "DENY" ||
      healthWithOrigin.headers.get("Referrer-Policy") !== "no-referrer" ||
      healthWithOrigin.headers.get("Permissions-Policy") !== "camera=(), microphone=(), geolocation=()" ||
      healthWithOrigin.headers.get("Strict-Transport-Security") !== "max-age=31536000") {
    throw new Error("API JSON response is missing the expected CORS or no-store headers.");
  }

  const malformedCreate = await request("/api/orders", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "null"
  });
  if (malformedCreate.status !== 400) throw new Error("A null checkout body was not safely rejected.");

  const missingEmailCreate = await request("/api/orders", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ productId: "my-planner" })
  });
  if (missingEmailCreate.status !== 400) throw new Error("Checkout allowed an order without a valid recovery email.");

  const unknown = await request("/api/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ productId: "not-a-real-product", email: "runtime-test@example.invalid" })
  });
  if (unknown.status !== 400 || unknown.body.error !== "Unknown product") {
    throw new Error("Unknown product was not rejected as expected.");
  }

  const created = await request("/api/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      productId: "my-planner",
      email: "runtime-test@example.invalid",
      amount: 0.01,
      productName: "Forged product name",
      currency: "FAKE",
      network: "FAKE-NETWORK"
    })
  });
  if (created.status !== 201 || created.body.paymentStatus !== "pending" || created.body.amount !== 7 ||
      typeof created.body.productName !== "string" || !created.body.productName.includes("My Planner") ||
      created.body.productName === "Forged product name" || created.body.currency !== "USDT" || created.body.network !== "TRC20") {
    throw new Error(`Checkout trusted client-supplied price or product details (status=${created.status}): ${JSON.stringify(created.body)}`);
  }
  if (typeof created.body.orderId !== "string") throw new Error("Order ID was not returned.");

  const malformedVerify = await request(`/api/orders/${created.body.orderId}/verify`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "null"
  });
  if (malformedVerify.status !== 400) throw new Error("A null payment verification body was not safely rejected.");

  const malformedRecovery = await request("/api/orders/recover", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: "null"
  });
  if (malformedRecovery.status !== 400) throw new Error("A null order recovery body was not safely rejected.");

  const fetched = await request(`/api/orders/${created.body.orderId}`);
  if (fetched.status !== 200 || fetched.body.order?.payment_status !== "pending" ||
      typeof fetched.body.order?.product_name !== "string" || !fetched.body.order.product_name.includes("My Planner") ||
      fetched.body.order.product_name === "Forged product name" || fetched.body.order?.amount !== 7 ||
      fetched.body.order?.currency !== "USDT" || fetched.body.order?.network !== "TRC20") {
    throw new Error("Created order stored forged client-supplied price or product details.");
  }
  if ("customer_email" in fetched.body.order || "download_token" in fetched.body.order ||
      "transaction_id" in fetched.body.order) {
    throw new Error("The public order-status endpoint exposed private customer or payment credentials.");
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(fetched.body.order?.created_at || "")) {
    throw new Error("New orders must store an ISO timestamp with millisecond precision.");
  }
  const preciseTimestamp = run("npx", ["--yes", "wrangler@4", "d1", "execute", database, "--local", "--config", config,
    "--command", "SELECT CAST((julianday(created_at) - 2440587.5) * 86400000 AS INTEGER) AS created_at_ms FROM orders WHERE id = '" + created.body.orderId + "'"]);
  if (!/created_at_ms/.test(preciseTimestamp) || !/\d{13}/.test(preciseTimestamp)) {
    throw new Error("D1 did not convert the stored order timestamp into millisecond precision.");
  }

  const recoveredCreated = await request("/api/orders/recover", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderId: created.body.orderId, productId: "C-lYYbH0VxbGVykPvWFdqQ==", email: " RUNTIME-TEST@example.invalid " })
  });
  if (recoveredCreated.status !== 200 || recoveredCreated.body.order?.id !== created.body.orderId ||
      recoveredCreated.body.order?.payment_status !== "pending" || recoveredCreated.body.filesUrl !== null ||
      "customer_email" in recoveredCreated.body.order || "download_token" in recoveredCreated.body.order) {
    throw new Error("Order recovery did not safely restore a pending My Planner order using the matching email.");
  }
  const wrongEmailRecovery = await request("/api/orders/recover", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderId: created.body.orderId, productId: "C-lYYbH0VxbGVykPvWFdqQ==", email: "wrong@example.invalid" })
  });
  if (wrongEmailRecovery.status !== 404) throw new Error("Order recovery exposed an order when the checkout email did not match.");
  const wrongProductRecovery = await request("/api/orders/recover", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderId: created.body.orderId, productId: nonPlanner.id, email: "runtime-test@example.invalid" })
  });
  if (wrongProductRecovery.status !== 404) throw new Error("Order recovery allowed an order to be recovered from a different product page.");

  const paidRecovery = await request("/api/orders/recover", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderId: "11111111-1111-4111-8111-111111111111", productId: nonPlanner.id, email: "runtime-test@example.invalid" })
  });
  if (paidRecovery.status !== 200 || paidRecovery.body.order?.payment_status !== "paid" ||
      paidRecovery.body.filesUrl !== "/api/download/" + "b".repeat(64) + "/files" ||
      paidRecovery.body.downloadExpired !== false) {
    throw new Error("A paid order did not recover its active secure download manifest.");
  }
  const expiredRecovery = await request("/api/orders/recover", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderId: "22222222-2222-4222-8222-222222222222", productId: nonPlanner.id, email: "runtime-test@example.invalid" })
  });
  if (expiredRecovery.status !== 200 || expiredRecovery.body.order?.payment_status !== "paid" ||
      expiredRecovery.body.filesUrl !== null || expiredRecovery.body.downloadExpired !== true) {
    throw new Error("An expired paid order did not recover safely without exposing an expired download link.");
  }
  const unpaidSeedRecovery = await request("/api/orders/recover", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderId: "33333333-3333-4333-8333-333333333333", productId: nonPlanner.id, email: "runtime-test@example.invalid" })
  });
  if (unpaidSeedRecovery.status !== 200 || unpaidSeedRecovery.body.order?.payment_status !== "pending" ||
      unpaidSeedRecovery.body.filesUrl !== null) {
    throw new Error("An unpaid order recovery unexpectedly exposed download access.");
  }

  const plannerGenericManifest = await request(`/api/download/${"9".repeat(64)}/files`);
  if (plannerGenericManifest.status !== 404) throw new Error("My Planner was exposed through the generic Gumroad manifest route.");
  const plannerGenericFile = await request(`/api/download/${"9".repeat(64)}/0`);
  if (plannerGenericFile.status !== 404) throw new Error("My Planner was exposed through the generic Gumroad file route.");

  const plannerRecovery = await request("/api/orders/recover", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderId: "66666666-6666-4666-8666-666666666666", productId: "C-lYYbH0VxbGVykPvWFdqQ==", email: "runtime-test@example.invalid" })
  });
  if (plannerRecovery.status !== 200 || plannerRecovery.body.order?.payment_status !== "paid" ||
      plannerRecovery.body.downloadUrl !== "/api/download/" + "9".repeat(64) ||
      plannerRecovery.body.filesUrl !== null) {
    throw new Error("My Planner recovery did not preserve its exclusive legacy download route: " + JSON.stringify(plannerRecovery));
  }

  const nonPlannerPrice = String(nonPlanner.price || "").match(/\$\s*(\d+(?:\.\d{1,6})?)/);
  if (!nonPlannerPrice) throw new Error("Selected non-My Planner product has no valid listed price.");
  const expectedNonPlannerAmount = Number(nonPlannerPrice[1]);
  const genericCreated = await request("/api/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ productId: nonPlanner.id, email: "runtime-test@example.invalid" })
  });
  if (genericCreated.status !== 201 || genericCreated.body.paymentStatus !== "pending" || genericCreated.body.amount !== expectedNonPlannerAmount || genericCreated.body.productName !== nonPlanner.name) {
    throw new Error("Non-My Planner order creation returned unexpected data: " + JSON.stringify(genericCreated.body));
  }
  const genericFetched = await request("/api/orders/" + genericCreated.body.orderId);
  if (genericFetched.status !== 200 || genericFetched.body.order?.product_name !== nonPlanner.name || genericFetched.body.order?.amount !== expectedNonPlannerAmount || genericFetched.body.order?.payment_status !== "pending") {
    throw new Error("Non-My Planner order was not retrieved with its exact product name, price, and pending status.");
  }

  const minimumPriceProduct = catalog.products.find((item) =>
    item?.published === true && typeof item.price === "string" && /\+\s*$/.test(item.price)
  );
  if (!minimumPriceProduct) throw new Error("No published pay-what-you-want minimum-price product is available.");
  const minimumPriceMatch = minimumPriceProduct.price.match(/\$\s*(\d+(?:\.\d{1,6})?)/);
  if (!minimumPriceMatch) throw new Error("The selected minimum-price product has no valid minimum.");
  const expectedMinimumAmount = Number(minimumPriceMatch[1]);
  const minimumCreated = await request("/api/orders", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ productId: minimumPriceProduct.id, email: "runtime-test@example.invalid" })
  });
  if (minimumCreated.status !== 201 || minimumCreated.body.amount !== expectedMinimumAmount ||
      minimumCreated.body.productName !== minimumPriceProduct.name || minimumCreated.body.paymentStatus !== "pending") {
    throw new Error("Pay-what-you-want order did not use the exact listed minimum: " + JSON.stringify(minimumCreated.body));
  }
  const storedProduct = run("npx", ["--yes", "wrangler@4", "d1", "execute", database, "--local", "--config", config, "--command", "SELECT product_id FROM orders WHERE id = '" + genericCreated.body.orderId + "'"]);
  if (!storedProduct.includes(nonPlanner.id)) throw new Error("Non-My Planner order did not store the exact catalog product ID in local D1.");


  const replayTxid = "e".repeat(64);
  const replayOrdersSql = "INSERT INTO orders (id, product_id, product_name, amount, payment_status, download_token) VALUES " +
    "('44444444-4444-4444-8444-444444444444', '" + productIdSql + "', 'Replay test A', 1, 'pending', '" + "e".repeat(64) + "'), " +
    "('55555555-5555-4555-8555-555555555555', '" + productIdSql + "', 'Replay test B', 1, 'pending', '" + "f".repeat(64) + "')";
  run("npx", ["--yes", "wrangler@4", "d1", "execute", database, "--local", "--config", config, "--command", replayOrdersSql]);
  const claimSql = (id) => "UPDATE orders SET transaction_id = '" + replayTxid + "', payment_status = 'paid' " +
    "WHERE id = '" + id + "' AND payment_status = 'pending' AND transaction_id IS NULL " +
    "AND NOT EXISTS (SELECT 1 FROM orders WHERE transaction_id = '" + replayTxid + "')";
  run("npx", ["--yes", "wrangler@4", "d1", "execute", database, "--local", "--config", config, "--command", claimSql("44444444-4444-4444-8444-444444444444")]);
  run("npx", ["--yes", "wrangler@4", "d1", "execute", database, "--local", "--config", config, "--command", claimSql("55555555-5555-4555-8555-555555555555")]);
  const replayCheck = run("npx", ["--yes", "wrangler@4", "d1", "execute", database, "--local", "--config", config, "--command", "SELECT CASE WHEN COUNT(*) = 1 THEN 'PASS' ELSE 'FAIL' END AS txid_single_use FROM orders WHERE transaction_id = '" + replayTxid + "'"]);
  if (!replayCheck.includes("PASS")) throw new Error("A transaction ID was allowed to pay more than one order in isolated D1.");
  const salesResponse = await request("/api/catalog/sales");
  const salesByProduct = new Map((salesResponse.body.sales || []).map((item) => [item.productId, item.sold]));
  if (salesResponse.status !== 200 ||
      salesByProduct.get(productIdSql) !== 3 ||
      salesByProduct.get("C-lYYbH0VxbGVykPvWFdqQ==") !== 2) {
    throw new Error("Product sales endpoint must count only paid orders, including expired paid orders, and exclude pending orders: " + JSON.stringify(salesResponse));
  }
  if ((salesResponse.body.sales || []).some((item) => !item.productId || !Number.isSafeInteger(item.sold) || item.sold <= 0)) {
    throw new Error("Product sales endpoint returned an invalid or non-positive public sales count.");
  }


  const fakeToken = "a".repeat(64);
  const blocked = await request(`/api/download/${fakeToken}/files`);
  if (blocked.status !== 404) throw new Error("An unpaid/nonexistent order was not blocked from file listing.");

  const unpaidFiles = await request(`/api/download/${"d".repeat(64)}/files`);
  if (unpaidFiles.status !== 404) throw new Error("A pending order was not blocked from file listing.");
  const unpaidIndividualFile = await request(`/api/download/${"d".repeat(64)}/0`);
  if (unpaidIndividualFile.status !== 404) throw new Error("A pending order was not blocked from individual file download.");
  const unpaidPlannerFile = await request(`/api/download/${"7".repeat(64)}`);
  if (unpaidPlannerFile.status !== 404) throw new Error("An unpaid My Planner order was not blocked from its legacy file download.");

  const genericPaidLegacyFile = await request(`/api/download/${"b".repeat(64)}`);
  if (genericPaidLegacyFile.status !== 404) throw new Error("A paid non-My Planner order was allowed through the legacy My Planner download route.");

  const expiredPlannerFile = await request(`/api/download/${"8".repeat(64)}`);
  if (expiredPlannerFile.status !== 410) throw new Error("An expired My Planner download token was not rejected.");

  const authorizedPlannerMissingConfig = await request(`/api/download/${"9".repeat(64)}`);
  if (authorizedPlannerMissingConfig.status !== 503 ||
      authorizedPlannerMissingConfig.body.error !== "Secure file delivery is not configured.") {
    throw new Error("A paid, active My Planner order did not reach the secure-delivery configuration check after authorization.");
  }

  const expiredFiles = await request(`/api/download/${"c".repeat(64)}/files`);
  if (expiredFiles.status !== 410) throw new Error("An expired paid download link was not rejected.");

  const expiredFile = await request(`/api/download/${"c".repeat(64)}/0`);
  if (expiredFile.status !== 410) throw new Error("An expired individual file download was not rejected.");

  const invalidVerify = await request(`/api/orders/${created.body.orderId}/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ txid: "not-a-real-transaction" })
  });
  if (invalidVerify.status !== 400) throw new Error("Invalid TXID was not rejected before payment lookup.");

  console.log("Runtime smoke tests passed against Wrangler's isolated local D1 database: health, unknown-product rejection, My Planner and non-My Planner order creation/read with exact catalog IDs and prices, unpaid and expired manifest/file download denial, invalid-TXID rejection, exact simulated USDT transfer matching, full Worker payment-verification integration (successful post-order transfer, pre-order transfer rejection, mismatched-amount pending state, and reused-TXID rejection using mocked TronGrid and D1), and one-time TXID claim enforcement in isolated D1.");
} finally {
  worker.kill("SIGTERM");
}
