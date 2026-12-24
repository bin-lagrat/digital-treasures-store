import gumroadCatalog from "../../gumroad-products.json";

// Build the server-side checkout catalog from published Gumroad products only.
// Prices are fixed at their listed USD value in USDT; "$3+" uses its $3 minimum.
function parseUsdtPrice(value) {
  const match = String(value || "").match(/\$\s*(\d+(?:\.\d{1,6})?)/);
  if (!match) return null;
  const amount = Number(match[1]);
  return Number.isFinite(amount) && amount > 0 ? amount : null;
}

const PRODUCT = Object.fromEntries(
  (Array.isArray(gumroadCatalog.products) ? gumroadCatalog.products : [])
    .filter((item) => item && item.published === true && typeof item.id === "string")
    .map((item) => [item.id, {
      id: item.id,
      name: String(item.name || "Digital product").slice(0, 200),
      amount: parseUsdtPrice(item.price),
      currency: "USDT",
      network: "TRC20"
    }])
    .filter(([, product]) => product.amount !== null)
);

// Keep the existing My Planner checkout identifier working.
PRODUCT["my-planner"] = PRODUCT["C-lYYbH0VxbGVykPvWFdqQ=="];

const ALLOWED_ORIGINS = new Set([
  "https://bin-lagrat.github.io",
  "https://digital-treasures-store.lionforest2017.workers.dev"
]);

const RECEIVING_WALLET = "TRa5Vsj5F3QuuXQUB2LYispmuE2dTFz8Ab";
const USDT_CONTRACT = "TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t";
const USDT_DECIMALS = 6;
const GITHUB_FILE_BLOB_SHA = "33f2300aec61f3c2756aa166b18c695362ceb596";
const DOWNLOAD_FILE_NAME = "My-Planner-A-Quiet-Ride-Through-Every-Day.pdf";

function createDownloadToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isDownloadActive(expiresAt) {
  const expiry = typeof expiresAt === "string" ? Date.parse(expiresAt) : NaN;
  return Number.isFinite(expiry) && expiry > Date.now();
}

function safeDownloadName(value, fallback = "download") {
  const name = String(value || fallback)
    .replaceAll("/", "_")
    .replaceAll("\\", "_")
    .replaceAll("\r", "_")
    .replaceAll("\n", "_")
    .replaceAll("\0", "_")
    .replace(/[<>:"|?*]/g, "_")
    .trim()
    .slice(0, 180);
  return name || fallback;
}

async function getPaidDownloadOrder(env, token) {
  const order = await env.DB.prepare(
    "SELECT id, product_id, download_expires_at FROM orders WHERE download_token = ? AND payment_status = 'paid'"
  ).bind(token).first();

  if (!order) return { error: "Download link is invalid or payment is not confirmed.", status: 404 };
  if (!isDownloadActive(order.download_expires_at)) {
    return { error: "Download link has expired. Please contact support.", status: 410 };
  }
  if (!order.product_id || !PRODUCT[order.product_id]) {
    return { error: "The product is not available for secure delivery.", status: 409 };
  }
  return { order };
}

async function getFreshGumroadFiles(productId, env) {
  if (!env.GUMROAD_ACCESS_TOKEN) throw new Error("Gumroad file delivery is not configured.");
  const endpoint = new URL(`https://api.gumroad.com/v2/products/${encodeURIComponent(productId)}`);
  endpoint.searchParams.set("access_token", env.GUMROAD_ACCESS_TOKEN);
  const response = await fetch(endpoint.toString(), { headers: { "Accept": "application/json" } });
  if (!response.ok) throw new Error("Gumroad product files are temporarily unavailable.");
  const payload = await response.json();
  const files = payload?.product?.files;
  if (!payload?.success || payload?.product?.id !== productId || !Array.isArray(files)) {
    throw new Error("Gumroad did not return a valid file list for this product.");
  }
  // Fail closed rather than silently omitting an attachment from a paid order.
  if (files.some((file) =>
    !file || typeof file.download_url !== "string" || !file.download_url.startsWith("https://")
  )) {
    throw new Error("One or more product attachments are missing a secure download URL.");
  }
  return files;
}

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
      const downloadToken = createDownloadToken();

      try {
        await env.DB.prepare(
          `INSERT INTO orders
            (id, product_id, product_name, amount, currency, network, customer_email, payment_status, download_token)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?)`
        ).bind(id, product.id, product.name, product.amount, product.currency, product.network, email || null, downloadToken).run();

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

      if (!env.TRONGRID_API_KEY) {
        return json({ error: "Payment verification is not configured." }, 503, request);
      }

      let order;
      try {
        order = await env.DB.prepare(
          "SELECT id, product_id, amount, payment_status, transaction_id, download_token, download_expires_at FROM orders WHERE id = ?"
        ).bind(verifyMatch[1]).first();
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
          filesUrl: downloadActive ? `/api/download/${order.download_token}/files` : null
        }, 200, request);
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
              filesUrl: downloadActive ? `/api/download/${latest.download_token}/files` : null
            }, 200, request);
          }
          return json({ error: "This transaction ID has already been used or the order has changed." }, 409, request);
        }

        return json({
          paymentStatus: "paid",
          message: "Payment confirmed on the TRON network.",
          downloadUrl: order.product_id === "C-lYYbH0VxbGVykPvWFdqQ==" ? `/api/download/${downloadToken}` : null,
          filesUrl: `/api/download/${downloadToken}/files`
        }, 200, request);
      } catch {
        return json({ error: "Could not verify the transaction right now. Please try again later." }, 503, request);
      }
    }

    const downloadFilesMatch = path.match(new RegExp('^/api/download/([a-f0-9]{64})/files$', 'i'));
    if (request.method === "GET" && downloadFilesMatch) {
      try {
        const access = await getPaidDownloadOrder(env, downloadFilesMatch[1]);
        if (access.error) return json({ error: access.error }, access.status, request);
        const files = await getFreshGumroadFiles(access.order.product_id, env);
        if (!files.length) return json({ error: "No downloadable files are currently available for this product." }, 404, request);

        return json({
          productId: access.order.product_id,
          files: files.map((file, index) => ({
            index,
            name: safeDownloadName(file.name, `file-${index + 1}`),
            size: Number.isFinite(Number(file.size)) ? Number(file.size) : null,
            downloadUrl: `/api/download/${downloadFilesMatch[1]}/${index}`
          }))
        }, 200, request);
      } catch {
        return json({ error: "Could not retrieve the secure file list. Please try again later." }, 503, request);
      }
    }

    const downloadFileMatch = path.match(new RegExp('^/api/download/([a-f0-9]{64})/([0-9]+)$', 'i'));
    if (request.method === "GET" && downloadFileMatch) {
      try {
        const access = await getPaidDownloadOrder(env, downloadFileMatch[1]);
        if (access.error) return json({ error: access.error }, access.status, request);
        const files = await getFreshGumroadFiles(access.order.product_id, env);
        const index = Number(downloadFileMatch[2]);
        if (!Number.isSafeInteger(index) || index < 0 || index >= files.length) {
          return json({ error: "File not found." }, 404, request);
        }

        const file = files[index];
        const fileResponse = await fetch(file.download_url, { redirect: "follow" });
        if (!fileResponse.ok || !fileResponse.body) {
          return json({ error: "The requested file is temporarily unavailable." }, 502, request);
        }

        const filename = safeDownloadName(file.name, `download-${index + 1}`);
        const headers = {
          "Content-Type": fileResponse.headers.get("Content-Type") || "application/octet-stream",
          "Content-Disposition": `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(filename)}`,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
          ...corsHeaders(request)
        };
        const contentLength = fileResponse.headers.get("Content-Length");
        if (contentLength && /^[0-9]+$/.test(contentLength)) headers["Content-Length"] = contentLength;

        return new Response(fileResponse.body, { status: 200, headers });
      } catch {
        return json({ error: "Could not prepare the secure download. Please try again later." }, 503, request);
      }
    }

    const downloadMatch = path.match(/^\/api\/download\/([a-f0-9]{64})$/i);
    if (request.method === "GET" && downloadMatch) {
      if (!env.GITHUB_FILES_TOKEN) {
        return json({ error: "Secure file delivery is not configured." }, 503, request);
      }

      try {
        const order = await env.DB.prepare(
          "SELECT id, product_id, download_expires_at FROM orders WHERE download_token = ? AND payment_status = 'paid'"
        ).bind(downloadMatch[1]).first();

        if (!order) return json({ error: "Download link is invalid or payment is not confirmed." }, 404, request);
        // This legacy endpoint is reserved exclusively for the original My Planner file.
        if (order.product_id !== "C-lYYbH0VxbGVykPvWFdqQ==") {
          return json({ error: "This download link is not valid for the requested file." }, 404, request);
        }
        if (!isDownloadActive(order.download_expires_at)) {
          return json({ error: "Download link has expired. Please contact support." }, 410, request);
        }

        const blobResponse = await fetch(
          `https://api.github.com/repos/bin-lagrat/digital-treasures-files/git/blobs/${GITHUB_FILE_BLOB_SHA}`,
          {
            headers: {
              "Authorization": `Bearer ${env.GITHUB_FILES_TOKEN}`,
              "Accept": "application/vnd.github+json",
              "X-GitHub-Api-Version": "2022-11-28",
              "User-Agent": "Digital-Treasures-Private-Delivery"
            }
          }
        );

        if (!blobResponse.ok) {
          return json({ error: "The private download file is temporarily unavailable." }, 502, request);
        }

        const blob = await blobResponse.json();
        if (blob.encoding !== "base64" || typeof blob.content !== "string") {
          return json({ error: "The private download file could not be read." }, 502, request);
        }

        const binary = atob(blob.content.replace(/\s/g, ""));
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

        return new Response(bytes, {
          status: 200,
          headers: {
            "Content-Type": "application/pdf",
            "Content-Disposition": `attachment; filename="${DOWNLOAD_FILE_NAME}"`,
            "Content-Length": String(bytes.byteLength),
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
            ...corsHeaders(request)
          }
        });
      } catch {
        return json({ error: "Could not prepare the secure download. Please try again later." }, 503, request);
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
