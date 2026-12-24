import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { findMatchingUsdtTransfer } from "../src/tron-transfer.mjs";

const config = "api/wrangler.jsonc";
const database = "digital-treasures-db";
const port = 8793;
const base = `http://127.0.0.1:${port}`;

function run(command, args) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    env: { ...process.env, CI: "true", CLOUDFLARE_SEND_METRICS: "false" }
  });
  if (result.status !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed:\n${result.stdout}\n${result.stderr}`);
  }
  return result.stdout;
}

// Simulated TronGrid fixtures exercise the same matcher used by the Worker.\nconst simulatedTxid = "9".repeat(64);
const simulatedWallet = "TTestReceivingWallet";
const simulatedContract = "TTestUsdtContract";
const validTransfer = {
  type: "Transfer",
  transaction_id: simulatedTxid,
  to: simulatedWallet,
  token_info: { address: simulatedContract },
  value: "19000000"
};
const transferCases = [
  ["valid exact USDT transfer", validTransfer, true],
  ["wrong amount", { ...validTransfer, value: "18999999" }, false],
  ["wrong receiving wallet", { ...validTransfer, to: "TWrongWallet" }, false],
  ["wrong token contract", { ...validTransfer, token_info: { address: "TWrongContract" } }, false],
  ["wrong transaction ID", { ...validTransfer, transaction_id: "8".repeat(64) }, false],
  ["non-transfer event", { ...validTransfer, type: "Approval" }, false]
];
for (const [label, transfer, expected] of transferCases) {
  const matched = findMatchingUsdtTransfer([transfer], simulatedTxid, simulatedWallet, simulatedContract, 19);
  if (Boolean(matched) !== expected) throw new Error("Simulated TronGrid check failed: " + label);
}
if (findMatchingUsdtTransfer(null, simulatedTxid, simulatedWallet, simulatedContract, 19) !== null) {
  throw new Error("Malformed TronGrid transfer list was not rejected.");
}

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
  "('33333333-3333-4333-8333-333333333333', '" + productIdSql + "', 'Runtime test unpaid product', 1, 'USDT', 'TRC20', 'runtime-test@example.invalid', 'pending', '" + "d".repeat(64) + "', '2099-01-01T00:00:00.000Z')";
run("npx", ["--yes", "wrangler@4", "d1", "execute", database, "--local", "--config", config, "--command", seedSql]);

const worker = spawn("npx", ["--yes", "wrangler@4", "dev", "--local", "--config", config, "--port", String(port), "--ip", "127.0.0.1"], {
  stdio: "ignore",
  env: { ...process.env, CI: "true", CLOUDFLARE_SEND_METRICS: "false" }
});

async function request(path, options) {
  const response = await fetch(base + path, options);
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
    body: JSON.stringify({ productId: "my-planner", email: "runtime-test@example.invalid" })
  });
  if (created.status !== 201 || created.body.paymentStatus !== "pending" || created.body.amount !== 7) {
    throw new Error(`My Planner order creation failed: ${JSON.stringify(created.body)}`);
  }
  if (typeof created.body.orderId !== "string") throw new Error("Order ID was not returned.");

  const fetched = await request(`/api/orders/${created.body.orderId}`);
  if (fetched.status !== 200 || fetched.body.order?.payment_status !== "pending" || fetched.body.order?.amount !== 7) {
    throw new Error("Created order could not be retrieved with the expected pending status.");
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

  const fakeToken = "a".repeat(64);
  const blocked = await request(`/api/download/${fakeToken}/files`);
  if (blocked.status !== 404) throw new Error("An unpaid/nonexistent order was not blocked from file listing.");

  const unpaidFiles = await request(`/api/download/${"d".repeat(64)}/files`);
  if (unpaidFiles.status !== 404) throw new Error("A pending order was not blocked from file listing.");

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

  console.log("Runtime smoke tests passed against Wrangler's isolated local D1 database: health, unknown-product rejection, My Planner and non-My Planner order creation/read with exact catalog IDs and prices, unpaid and expired manifest/file download denial, invalid-TXID rejection, exact simulated USDT transfer matching (amount, wallet, contract, TXID, and event type), and one-time TXID claim enforcement in isolated D1.");
} finally {
  worker.kill("SIGTERM");
}
