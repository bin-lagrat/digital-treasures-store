import { findMatchingUsdtTransfer } from "./tron-transfer.mjs";

export async function verifyOrderPayment({
  request, env, orderId, json, isDownloadActive, createDownloadToken,
  receivingWallet, usdtContract
}) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Invalid JSON body" }, 400, request);
  }

  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return json({ error: "Enter a valid transaction ID." }, 400, request);
  }

  const txid = typeof body.txid === "string" ? body.txid.trim() : "";
  if (!/^[a-fA-F0-9]{64}$/.test(txid)) {
    return json({ error: "Enter a valid 64-character transaction ID (TXID)." }, 400, request);
  }
  if (!env.TRONGRID_API_KEY) {
    return json({ error: "Payment verification is not configured." }, 503, request);
  }

  let order;
  try {
    order = await env.DB.prepare(
      "SELECT id, product_id, amount, payment_status, transaction_id, download_token, download_expires_at, CAST((julianday(created_at) - 2440587.5) * 86400000 AS INTEGER) AS created_at_ms FROM orders WHERE id = ?"
    ).bind(orderId).first();
  } catch {
    return json({ error: "Could not retrieve order." }, 500, request);
  }
  if (!order) return json({ error: "Order not found." }, 404, request);
  if (order.payment_status === "paid") {
    const downloadActive = order.download_token && isDownloadActive(order.download_expires_at);
    return json({
      paymentStatus: "paid",
      message: downloadActive
        ? "This order is already marked as paid."
        : "The download link has expired. Please contact support.",
      downloadUrl: downloadActive && order.product_id === "C-lYYbH0VxbGVykPvWFdqQ==" ? `/api/download/${order.download_token}` : null,
      filesUrl: downloadActive && order.product_id !== "C-lYYbH0VxbGVykPvWFdqQ==" ? `/api/download/${order.download_token}/files` : null
    }, 200, request);
  }

  try {
    const params = new URLSearchParams({
      only_confirmed: "true",
      only_to: "true",
      limit: "200",
      order_by: "block_timestamp,desc",
      contract_address: usdtContract
    });
    let fingerprint = "";
    let matchedTransfer = null;
    for (let page = 0; page < 5; page++) {
      const pageUrl = new URL(
        `https://api.trongrid.io/v1/accounts/${receivingWallet}/transactions/trc20?${params.toString()}`
      );
      if (fingerprint) pageUrl.searchParams.set("fingerprint", fingerprint);
      const tronResponse = await fetch(pageUrl.toString(), {
        headers: { "TRON-PRO-API-KEY": env.TRONGRID_API_KEY },
        redirect: "error"
      });
      if (!tronResponse.ok) {
        return json({ error: "The blockchain provider is temporarily unavailable. Please try again later." }, 503, request);
      }
      const tronData = await tronResponse.json();
      const transfers = Array.isArray(tronData.data) ? tronData.data : [];
      matchedTransfer = findMatchingUsdtTransfer(
        transfers, txid, receivingWallet, usdtContract, order.amount, order.created_at_ms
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

    const downloadToken = order.download_token || createDownloadToken();
    const update = await env.DB.prepare(
      `UPDATE orders
         SET transaction_id = ?, payment_status = 'paid', paid_at = CURRENT_TIMESTAMP,
             download_token = COALESCE(download_token, ?),
             download_expires_at = COALESCE(download_expires_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+24 hours'))
       WHERE id = ?
         AND payment_status = 'pending'
         AND transaction_id IS NULL
         AND NOT EXISTS (SELECT 1 FROM orders WHERE transaction_id = ?)`
    ).bind(txid.toLowerCase(), downloadToken, order.id, txid.toLowerCase()).run();

    if (update.meta?.changes !== 1) {
      const latest = await env.DB.prepare(
        "SELECT product_id, payment_status, transaction_id, download_token, download_expires_at FROM orders WHERE id = ?"
      ).bind(order.id).first();
      if (latest?.payment_status === "paid" && latest.transaction_id === txid.toLowerCase()) {
        const downloadActive = latest.download_token && isDownloadActive(latest.download_expires_at);
        return json({
          paymentStatus: "paid",
          message: downloadActive
            ? "Payment confirmed."
            : "The download link has expired. Please contact support.",
          downloadUrl: downloadActive && latest.product_id === "C-lYYbH0VxbGVykPvWFdqQ==" ? `/api/download/${latest.download_token}` : null,
          filesUrl: downloadActive && latest.product_id !== "C-lYYbH0VxbGVykPvWFdqQ==" ? `/api/download/${latest.download_token}/files` : null
        }, 200, request);
      }
      return json({ error: "This transaction ID has already been used or the order has changed." }, 409, request);
    }

    return json({
      paymentStatus: "paid",
      message: "Payment confirmed on the TRON network.",
      downloadUrl: order.product_id === "C-lYYbH0VxbGVykPvWFdqQ==" ? `/api/download/${downloadToken}` : null,
      filesUrl: order.product_id === "C-lYYbH0VxbGVykPvWFdqQ==" ? null : `/api/download/${downloadToken}/files`
    }, 200, request);
  } catch {
    return json({ error: "Could not verify the transaction right now. Please try again later." }, 503, request);
  }
}
