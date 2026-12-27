export async function recoverOrder({ request, env, json, isDownloadActive }) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Enter a valid order number and email address." }, 400, request);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "Enter the order number and email address." }, 400, request);
  }

  const orderId = typeof body.orderId === "string" ? body.orderId.trim() : "";
  const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
  const productId = typeof body.productId === "string" ? body.productId : "";

  if (!/^[0-9a-f-]{36}$/i.test(orderId) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
      email.length > 254 || !productId) {
    return json({ error: "Enter the order number and the email used at checkout." }, 400, request);
  }

  try {
    const order = await env.DB.prepare(
      `SELECT id, product_id, product_name, amount, currency, network,
              payment_status, created_at, paid_at, download_token, download_expires_at
       FROM orders
       WHERE id = ? AND product_id = ? AND lower(trim(customer_email)) = ?`
    ).bind(orderId, productId, email).first();

    // Use the same response for an unknown order, wrong email, or another product.
    if (!order) {
      return json({ error: "We couldn't find an order matching those details for this product. Check them and try again." }, 404, request);
    }

    const downloadActive = order.payment_status === "paid" &&
      typeof order.download_token === "string" &&
      /^[a-f0-9]{64}$/i.test(order.download_token) &&
      isDownloadActive(order.download_expires_at);

    return json({
      order: {
        id: order.id,
        product_id: order.product_id,
        product_name: order.product_name,
        amount: order.amount,
        currency: order.currency,
        network: order.network,
        payment_status: order.payment_status,
        created_at: order.created_at,
        paid_at: order.paid_at
      },
      filesUrl: downloadActive && order.product_id !== "C-lYYbH0VxbGVykPvWFdqQ==" ? `/api/download/${order.download_token}/files` : null,
      downloadUrl: downloadActive && order.product_id === "C-lYYbH0VxbGVykPvWFdqQ==" ? `/api/download/${order.download_token}` : null,
      downloadExpired: order.payment_status === "paid" && !downloadActive
    }, 200, request);
  } catch {
    return json({ error: "We couldn't recover the order right now. Please try again shortly." }, 500, request);
  }
}
