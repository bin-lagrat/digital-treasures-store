import { spawn, spawnSync } from "node:child_process";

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

  const fakeToken = "a".repeat(64);
  const blocked = await request(`/api/download/${fakeToken}/files`);
  if (blocked.status !== 404) throw new Error("An unpaid/nonexistent order was not blocked from file listing.");

  const invalidVerify = await request(`/api/orders/${created.body.orderId}/verify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ txid: "not-a-real-transaction" })
  });
  if (invalidVerify.status !== 400) throw new Error("Invalid TXID was not rejected before payment lookup.");

  console.log("Runtime smoke tests passed against Wrangler's isolated local D1 database: health, unknown-product rejection, order creation/read, unpaid-download denial, and invalid-TXID rejection.");
} finally {
  worker.kill("SIGTERM");
}
