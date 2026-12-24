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
        return json({ ok: true, database: "connected" }, 200, request);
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
      if (!product) {
        return json({ error: "Unknown product" }, 400, request);
      }

      const email = typeof body.email === "string" ? body.email.trim().slice(0, 254) : null;
      const id = crypto.randomUUID();

      try {
        await env.DB.prepare(
          `INSERT INTO orders
            (id, product_name, amount, currency, network, customer_email, payment_status)
           VALUES (?, ?, ?, ?, ?, ?, 'pending')`
        ).bind(
          id,
          product.name,
          product.amount,
          product.currency,
          product.network,
          email || null
        ).run();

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
