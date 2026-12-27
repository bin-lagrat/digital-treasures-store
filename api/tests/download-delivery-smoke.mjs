import { createDownloadFileResponse, createDownloadManifestResponse } from "../src/download-delivery.mjs";
import { getFreshGumroadFiles } from "../src/gumroad-files.mjs";

const token = "b".repeat(64);
const productId = "p_nSyzUbpt4fo4hB2cPk2w==";
const env = { GUMROAD_ACCESS_TOKEN: "isolated-test-token" };
const sourceFiles = Array.from({ length: 13 }, (_, index) => ({
  name: index === 0 || index === 1 ? "Repeated worksheet.pdf" : `CHIC MONEY RESET part ${index + 1}.pdf`,
  size: 1000 + index,
  download_url: `https://signed-files.example.invalid/file-${index}`
}));
let signedDownloadCalls = [];
const mockFetch = async (url, options) => {
  const parsed = new URL(String(url));
  if (parsed.hostname === "api.gumroad.com") {
    if (parsed.pathname !== `/v2/products/${encodeURIComponent(productId)}` ||
        parsed.searchParams.get("access_token") !== "isolated-test-token" ||
        options?.headers?.Accept !== "application/json") {
      throw new Error("Unexpected Gumroad API request in isolated delivery test.");
    }
    return new Response(JSON.stringify({ success: true, product: { id: productId, files: sourceFiles } }), {
      status: 200, headers: { "Content-Type": "application/json" }
    });
  }
  if (parsed.hostname === "signed-files.example.invalid") {
    signedDownloadCalls.push({ url: String(url), range: options?.headers?.Range || null, ifRange: options?.headers?.["If-Range"] || null });
    if (options?.headers?.Range === "bytes=10-19") {
      return new Response("RANGE-CONTENT", {
        status: 206,
        headers: {
          "Content-Type": "application/pdf", "Content-Length": "13",
          "Content-Range": "bytes 10-22/28", "Accept-Ranges": "bytes"
        }
      });
    }
    if (options?.headers?.Range === "bytes=999-") {
      return new Response(null, { status: 416, headers: { "Content-Range": "bytes */28" } });
    }
    return new Response("SIMULATED-ATTACHMENT-CONTENT", {
      status: 200,
      headers: { "Content-Type": "application/pdf", "Content-Length": "28", "Accept-Ranges": "bytes" }
    });
  }
  throw new Error("Unexpected external request in isolated delivery test: " + url);
};

const paidAccess = async (_env, suppliedToken) => suppliedToken === token
  ? { order: { id: "test-order", product_id: productId } }
  : { error: "Download link is invalid or payment is not confirmed.", status: 404 };
const json = (data, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" }
});
const corsHeaders = () => ({ "Access-Control-Allow-Origin": "https://bin-lagrat.github.io", "Vary": "Origin" });
const safeName = (value, fallback = "download") => String(value || fallback)
  .replace(/[<>:"/\\|?*\r\n\0]/g, "_").slice(0, 180) || fallback;
const request = new Request("https://worker.test/api/download/" + token + "/files", {
  headers: { Origin: "https://bin-lagrat.github.io" }
});

const manifestResponse = await createDownloadManifestResponse({
  request, token, env, getPaidDownloadOrder: paidAccess,
  getFreshGumroadFiles: (id, settings) => getFreshGumroadFiles(id, settings, mockFetch),
  json, safeDownloadName: safeName, corsHeaders
});
const manifest = await manifestResponse.json();
if (manifestResponse.status !== 200 || manifest.files?.length !== 13) {
  throw new Error("Paid manifest did not return all 13 simulated attachments.");
}
if (manifest.files[0].name !== manifest.files[1].name ||
    manifest.files[0].downloadUrl !== `/api/download/${token}/0` ||
    manifest.files[12].downloadUrl !== `/api/download/${token}/12`) {
  throw new Error("Manifest changed attachment order, duplicate names, or local download paths.");
}
if (JSON.stringify(manifest).includes("signed-files.example.invalid") ||
    JSON.stringify(manifest).includes("isolated-test-token")) {
  throw new Error("Manifest exposed a private Gumroad download URL or access token.");
}

const streamedResponse = await createDownloadFileResponse({
  request, token, indexText: "12", env, getPaidDownloadOrder: paidAccess,
  getFreshGumroadFiles: (id, settings) => getFreshGumroadFiles(id, settings, mockFetch),
  json, safeDownloadName: safeName, corsHeaders, fetchImpl: mockFetch
});
const streamedBody = await streamedResponse.text();
if (streamedResponse.status !== 200 || streamedBody !== "SIMULATED-ATTACHMENT-CONTENT" ||
    streamedResponse.headers.get("Content-Type") !== "application/pdf" ||
    !streamedResponse.headers.get("Content-Disposition")?.includes("CHIC%20MONEY%20RESET%20part%2013.pdf") ||
    streamedResponse.headers.get("Cache-Control") !== "private, no-store" ||
    streamedResponse.headers.get("X-Content-Type-Options") !== "nosniff") {
  throw new Error("Individual attachment was not streamed with the expected content and secure headers.");
}
if (signedDownloadCalls.length !== 1 ||
    signedDownloadCalls[0].url !== sourceFiles[12].download_url) {
  throw new Error("The requested file index did not resolve to the matching signed Gumroad attachment.");
}

const rangeRequest = new Request("https://worker.test/api/download/" + token + "/12", {
  headers: { Origin: "https://bin-lagrat.github.io", Range: "bytes=10-19", "If-Range": '"test-etag"' }
});
const rangeResponse = await createDownloadFileResponse({
  request: rangeRequest, token, indexText: "12", env, getPaidDownloadOrder: paidAccess,
  getFreshGumroadFiles: (id, settings) => getFreshGumroadFiles(id, settings, mockFetch),
  json, safeDownloadName: safeName, corsHeaders, fetchImpl: mockFetch
});
if (rangeResponse.status !== 206 || await rangeResponse.text() !== "RANGE-CONTENT" ||
    rangeResponse.headers.get("Content-Range") !== "bytes 10-22/28" ||
    rangeResponse.headers.get("Accept-Ranges") !== "bytes" ||
    signedDownloadCalls.at(-1).range !== "bytes=10-19" ||
    signedDownloadCalls.at(-1).ifRange !== '"test-etag"') {
  throw new Error("Byte-range requests were not forwarded and streamed as partial content.");
}

const unsatisfiedRangeRequest = new Request("https://worker.test/api/download/" + token + "/12", {
  headers: { Range: "bytes=999-" }
});
const unsatisfiedRange = await createDownloadFileResponse({
  request: unsatisfiedRangeRequest, token, indexText: "12", env, getPaidDownloadOrder: paidAccess,
  getFreshGumroadFiles: (id, settings) => getFreshGumroadFiles(id, settings, mockFetch),
  json, safeDownloadName: safeName, corsHeaders, fetchImpl: mockFetch
});
if (unsatisfiedRange.status !== 416 ||
    unsatisfiedRange.headers.get("Content-Range") !== "bytes */28") {
  throw new Error("Unsatisfied byte ranges did not preserve the upstream 416 response.");
}

const invalidIndex = await createDownloadFileResponse({
  request, token, indexText: "13", env, getPaidDownloadOrder: paidAccess,
  getFreshGumroadFiles: (id, settings) => getFreshGumroadFiles(id, settings, mockFetch),
  json, safeDownloadName: safeName, corsHeaders, fetchImpl: mockFetch
});
if (invalidIndex.status !== 404) throw new Error("An out-of-range attachment index was not rejected.");

const blockedManifest = await createDownloadManifestResponse({
  request, token: "c".repeat(64), env, getPaidDownloadOrder: paidAccess,
  getFreshGumroadFiles: (id, settings) => getFreshGumroadFiles(id, settings, mockFetch),
  json, safeDownloadName: safeName, corsHeaders
});
if (blockedManifest.status !== 404) throw new Error("A token without paid-order authorization was allowed to list files.");

const expiredAccess = async () => ({ error: "Download link has expired. Please contact support.", status: 410 });
const expiredFile = await createDownloadFileResponse({
  request, token, indexText: "0", env, getPaidDownloadOrder: expiredAccess,
  getFreshGumroadFiles: (id, settings) => getFreshGumroadFiles(id, settings, mockFetch),
  json, safeDownloadName: safeName, corsHeaders, fetchImpl: mockFetch
});
if (expiredFile.status !== 410) throw new Error("An expired download token was allowed to stream a file.");

console.log("Isolated paid-download route tests passed: 13-file manifest, preserved order and duplicate names, private URL protection, exact indexed streaming, byte-range resume support, secure headers, invalid-index rejection, unpaid-token denial, and expired-token denial.");
