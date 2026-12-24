// Redeploy: ensure the production TRONGRID_API_KEY secret is available to this Worker version.
const PRODUCT = {
  "my-planner": {
    name: "My Planner",
    amount: 7,
    currency: "USDT",
    network: "TRC20"
  }
};

const ALLOWED_ORIGINS = new Set([
  "https://bin-lagrat.github.io",
  "https://digital-treasures-store.lionforest2017.workers.dev"
]);

const RECEIVING_WALLET = "TRa5Vsj5F3QuuXQUB2LYispmuE2dTFz8Ab";
const USDT_CONTRACT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const USDT_DECIMALS = 6;

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.has(origin) ? origin : "https://bin-lagrat.github.io",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function json(data, status = 200, request) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(request)
    }
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/$/, "") || "/";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }

    if (request.method === "GET" && path === "/health") {
      try {
        await env.DB.prepare("SELECT 1").first();
        return json({ ok: true, database: "connected", paymentVerificationConfigured: Boolean(env.TRONGRID_API_KEY) }, 200, request);
      } catch {
        return json({ ok: false, error: "Database connection failed" }, 500, request);
      }
    }

    if (request.method === "POST" && path === "/api/orders") {
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON body" }, 400, request);
      }

      const product = PRODUCT[body.productId];
      if (!product) return json({ error: "Unknown product" }, 400, request);

      const email = typeof body.email === "string" ? body.email.trim().slice(0, 254) : null;
      const id = crypto.randomUUID();

      try {
        await env.DB.prepare(
          `INSERT INTO orders
            (id, product_name, amount, currency, network, customer_email, payment_status)
           VALUES (?, ?, ?, ?, ?, ?, 'pending')`
        ).bind(id, product.name, product.amount, product.currency, product.network, email || null).run();

        return json({
          orderId: id,
          productName: product.name,
          amount: product.amount,
          currency: product.currency,
          network: product.network,
          paymentStatus: "pending"
        }, 201, request);
      } catch {
        return json({ error: "Could not create order" }, 500, request);
      }
    }

    const verifyMatch = path.match(/^\/api\/orders\/([0-9a-f-]{36})\/verify$/i);
    if (request.method === "POST" && verifyMatch) {
      if (!env.TRONGRID_API_KEY) {
        return json({ error: "Payment verification is not configured." }, 503, request);
      }

      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON body" }, 400, request);
      }

      const txid = typeof body.txid === "string" ? body.txid.trim() : "";
      if (!/^[a-fA-F0-9]{64}$/.test(txid)) {
        return json({ error: "Enter a valid 64-character transaction ID (TXID)." }, 400, request);
      }

      let order;
      try {
        order = await env.DB.prepare(
          "SELECT id, amount, payment_status, transaction_id FROM orders WHERE id = ?"
        ).bind(verifyMatch[1]).first();
      } catch {
        return json({ error: "Could not retrieve order." }, 500, request);
      }

      if (!order) return json({ error: "Order not found." }, 404, request);
      if (order.payment_status === "paid") {
        return json({ paymentStatus: "paid", message: "This order is already marked as paid." }, 200, request);
      }

      try {
        const params = new URLSearchParams({
          only_confirmed: "true",
          only_to: "true",
          limit: "200",
          order_by: "block_timestamp,desc",
          contract_address: USDT_CONTRACT
        });
        let fingerprint = "";
        let matchedTransfer = null;

        // Search a bounded number of confirmed pages; never trust customer-supplied payment details.
        for (let page = 0; page < 5; page++) {
          const pageUrl = new URL(
            `https://api.trongrid.io/v1/accounts/${RECEIVING_WALLET}/transactions/trc20?${params.toString()}`
          );
          if (fingerprint) pageUrl.searchParams.set("fingerprint", fingerprint);

          const tronResponse = await fetch(pageUrl.toString(), {
            headers: { "TRON-PRO-API-KEY": env.TRONGRID_API_KEY }
          });
          if (!tronResponse.ok) {
            return json({ error: "The blockchain provider is temporarily unavailable. Please try again later." }, 503, request);
          }

          const tronData = await tronResponse.json();
          const transfers = Array.isArray(tronData.data) ? tronData.data : [];
          matchedTransfer = transfers.find((item) =>
            item.type === "Transfer" &&
            typeof item.transaction_id === "string" &&
            item.transaction_id.toLowerCase() === txid.toLowerCase() &&
            item.to === RECEIVING_WALLET &&
            item.token_info?.address === USDT_CONTRACT &&
            /^\d+$/.test(String(item.value || "")) &&
            BigInt(item.value) === BigInt(Math.round(Number(order.amount) * (10 ** USDT_DECIMALS)))
          );

          if (matchedTransfer) break;
          fingerprint = tronData.meta?.fingerprint || "";
          if (!fingerprint) break;
        }

        if (!matchedTransfer) {
          return json({
            paymentStatus: "pending",
            message: "No matching confirmed payment was found yet. Check the TXID and try again after the transaction is confirmed."
          }, 202, request);
        }

        // The conditional update prevents one TXID from paying two orders, including concurrent requests.
        const update = await env.DB.prepare(
          `UPDATE orders
             SET transaction_id = ?, payment_status = 'paid', paid_at = CURRENT_TIMESTAMP
           WHERE id = ?
             AND payment_status = 'pending'
             AND transaction_id IS NULL
             AND NOT EXISTS (SELECT 1 FROM orders WHERE transaction_id = ?)`
        ).bind(txid.toLowerCase(), order.id, txid.toLowerCase()).run();

        if (update.meta?.changes !== 1) {
          const latest = await env.DB.prepare(
            "SELECT payment_status, transaction_id FROM orders WHERE id = ?"
          ).bind(order.id).first();

          if (latest?.payment_status === "paid" && latest.transaction_id === txid.toLowerCase()) {
            return json({ paymentStatus: "paid", message: "Payment confirmed." }, 200, request);
          }
          return json({ error: "This transaction ID has already been used or the order has changed." }, 409, request);
        }

        return json({
          paymentStatus: "paid",
          message: "Payment confirmed on the TRON network."
        }, 200, request);
      } catch {
        return json({ error: "Could not verify the transaction right now. Please try again later." }, 503, request);
      }
    }

    const orderMatch = path.match(/^\/api\/orders\/([0-9a-f-]{36})$/i);
    if (request.method === "GET" && orderMatch) {
      try {
        const order = await env.DB.prepare(
          "SELECT id, product_name, amount, currency, network, payment_status, created_at, paid_at FROM orders WHERE id = ?"
        ).bind(orderMatch[1]).first();

        if (!order) return json({ error: "Order not found" }, 404, request);
        return json({ order }, 200, request);
      } catch {
        return json({ error: "Could not retrieve order" }, 500, request);
      }
    }

    return json({ error: "Not found" }, 404, request);
  }
};