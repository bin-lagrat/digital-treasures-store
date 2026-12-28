import gumroadCatalog from "../../gumroad-products.json";
import { getFreshGumroadFiles } from "./gumroad-files.mjs";
import { createDownloadFileResponse, createDownloadManifestResponse } from "./download-delivery.mjs";
import { verifyOrderPayment } from "./verify-payment.mjs";
import { recoverOrder } from "./order-recovery.mjs";
import { rateLimitResponse } from "./rate-limit.mjs";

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
  // My Planner keeps its original private-file endpoint; never expose it through generic Gumroad delivery.
  if (order.product_id === "C-lYYbH0VxbGVykPvWFdqQ==") {
    return { error: "This product uses its dedicated download route.", status: 404 };
  }
  return { order };
}



function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  return {
    "Access-Control-Allow-Origin": ALLOWED_ORIGINS.has(origin) ? origin : "https://bin-lagrat.github.io",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
    "Strict-Transport-Security": "max-age=31536000"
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
      const limited = await rateLimitResponse({ request, env, scope: "create-order", weight: 3, json });
      if (limited) return limited;
      let body;
      try {
        body = await request.json();
      } catch {
        return json({ error: "Invalid JSON body" }, 400, request);
      }

      if (!body || typeof body !== "object" || Array.isArray(body)) {
        return json({ error: "Enter a valid product and email address." }, 400, request);
      }

      const product = PRODUCT[body.productId];
      if (!product) return json({ error: "Unknown product" }, 400, request);

      const email = typeof body.email === "string" ? body.email.trim().toLowerCase() : "";
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return json({ error: "Enter a valid email address so you can recover your order." }, 400, request);
      }
      const id = crypto.randomUUID();
      const downloadToken = createDownloadToken();
      const createdAt = new Date().toISOString();

      try {
        await env.DB.prepare(
          `INSERT INTO orders
            (id, product_id, product_name, amount, currency, network, customer_email, payment_status, download_token, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
        ).bind(id, product.id, product.name, product.amount, product.currency, product.network, email, downloadToken, createdAt).run();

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

    if (request.method === "POST" && path === "/api/orders/recover") {
      const limited = await rateLimitResponse({ request, env, scope: "recover-order", weight: 6, json });
      if (limited) return limited;
      return recoverOrder({ request, env, json, isDownloadActive });
    }

    const verifyMatch = path.match(/^\/api\/orders\/([0-9a-f-]{36})\/verify$/i);
    if (request.method === "POST" && verifyMatch) {
      const limited = await rateLimitResponse({ request, env, scope: "verify-payment", weight: 10, json });
      if (limited) return limited;
      return verifyOrderPayment({
        request,
        env,
        orderId: verifyMatch[1],
        json,
        isDownloadActive,
        createDownloadToken,
        receivingWallet: RECEIVING_WALLET,
        usdtContract: USDT_CONTRACT
      });
    }

    const downloadFilesMatch = path.match(new RegExp('^/api/download/([a-f0-9]{64})/files$', 'i'));
    if (request.method === "GET" && downloadFilesMatch) {
      return createDownloadManifestResponse({
        request,
        token: downloadFilesMatch[1],
        env,
        getPaidDownloadOrder,
        getFreshGumroadFiles,
        json,
        safeDownloadName,
        corsHeaders
      });
    }

    const downloadFileMatch = path.match(new RegExp('^/api/download/([a-f0-9]{64})/([0-9]+)$', 'i'));
    if (request.method === "GET" && downloadFileMatch) {
      return createDownloadFileResponse({
        request,
        token: downloadFileMatch[1],
        indexText: downloadFileMatch[2],
        env,
        getPaidDownloadOrder,
        getFreshGumroadFiles,
        json,
        safeDownloadName,
        corsHeaders
      });
    }

    // TEMPORARY: protected private-repository connectivity check. Remove after verification.
    if (request.method === "POST" && path === "/__private-files-check") {
      const expectedKey = env.PRIVATE_FILES_TEST_KEY;
      const suppliedKey = request.headers.get("X-Private-Files-Test-Key") || "";
      if (!expectedKey || suppliedKey.length !== expectedKey.length) {
        return json({ ok: false, error: "Unauthorized" }, 401, request);
      }
      let keyMatches = true;
      for (let i = 0; i < expectedKey.length; i++) {
        keyMatches = keyMatches && suppliedKey.charCodeAt(i) === expectedKey.charCodeAt(i);
      }
      if (!keyMatches) return json({ ok: false, error: "Unauthorized" }, 401, request);
      if (!env.PRIVATE_FILES_TOKEN) {
        return json({ ok: false, stage: "configuration" }, 503, request);
      }
      try {
        const response = await fetch(
          `https://api.github.com/repos/bin-lagrat/digital-treasures-files/git/blobs/${GITHUB_FILE_BLOB_SHA}`,
          {
            headers: {
              "Authorization": `Bearer ${env.PRIVATE_FILES_TOKEN}`,
              "Accept": "application/vnd.github+json",
              "X-GitHub-Api-Version": "2022-11-28",
              "User-Agent": "Digital-Treasures-Private-Delivery"
            },
            redirect: "error"
          }
        );
        if (!response.ok) {
          return json({ ok: false, stage: "github", status: response.status }, 502, request);
        }
        const blob = await response.json();
        if (blob.encoding !== "base64" || typeof blob.content !== "string") {
          return json({ ok: false, stage: "blob-format" }, 502, request);
        }
        const binary = atob(blob.content.replace(/\\s/g, ""));
        const isPdf = binary.length >= 5 && binary.slice(0, 5) === "%PDF-";
        return json({ ok: isPdf, fileReadable: isPdf, fileType: isPdf ? "PDF" : "unexpected" }, isPdf ? 200 : 502, request);
      } catch {
        return json({ ok: false, stage: "request" }, 503, request);
      }
    }

    const downloadMatch = path.match(/^\/api\/download\/([a-f0-9]{64})$/i);
    if (request.method === "GET" && downloadMatch) {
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
        // Check delivery configuration only after authorization, so unpaid requests are consistently denied.
        if (!env.PRIVATE_FILES_TOKEN) {
          return json({ error: "Secure file delivery is not configured." }, 503, request);
        }

        if (!env.PRIVATE_FILES_TOKEN) {
          return json({ error: "Secure file delivery is not configured." }, 503, request);
        }

        const blobResponse = await fetch(
          `https://api.github.com/repos/bin-lagrat/digital-treasures-files/git/blobs/${GITHUB_FILE_BLOB_SHA}`,
          {
            headers: {
              "Authorization": `Bearer ${env.PRIVATE_FILES_TOKEN}`,
              "Accept": "application/vnd.github+json",
              "X-GitHub-Api-Version": "2022-11-28",
              "User-Agent": "Digital-Treasures-Private-Delivery"
            },
            redirect: "error"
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
