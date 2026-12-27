import assert from "node:assert/strict";
import { getFreshGumroadFiles } from "../src/gumroad-files.mjs";

const productId = "test-product-123";
const attachments = Array.from({ length: 13 }, (_, index) => ({
  name: index === 6 ? "duplicate-name.pdf" : `attachment-${index + 1}.pdf`,
  size: 1000 + index,
  download_url: `https://files.example.invalid/${index + 1}?signed=test`
}));
let requestedUrl;
let requestedOptions;
const mockFetch = async (url, options) => {
  requestedUrl = new URL(url);
  requestedOptions = options;
  assert.equal(options.headers.Accept, "application/json");
  return new Response(JSON.stringify({ success: true, product: { id: productId, files: attachments } }), {
    status: 200, headers: { "Content-Type": "application/json" }
  });
};

const result = await getFreshGumroadFiles(productId, { GUMROAD_ACCESS_TOKEN: "test-token" }, mockFetch);
assert.equal(result.length, 13, "all attachments must be retained");
assert.deepEqual(result.map((file) => file.name), attachments.map((file) => file.name), "attachment order and duplicate names must be preserved");
assert.equal(result[12].download_url, attachments[12].download_url, "signed URL must be retained for each file");
assert.equal(requestedUrl.pathname, `/v2/products/${productId}`);
assert.equal(requestedOptions.redirect, "error", "Gumroad API credentials must not follow redirects");
assert.equal(requestedUrl.searchParams.get("access_token"), "test-token");

await assert.rejects(
  () => getFreshGumroadFiles(productId, {}, mockFetch),
  /not configured/
);
await assert.rejects(
  () => getFreshGumroadFiles(productId, { GUMROAD_ACCESS_TOKEN: "test" }, async () =>
    new Response("unavailable", { status: 503 })
  ),
  /temporarily unavailable/
);
await assert.rejects(
  () => getFreshGumroadFiles(productId, { GUMROAD_ACCESS_TOKEN: "test" }, async () =>
    new Response(JSON.stringify({ success: true, product: { id: "different-product", files: attachments } }), { status: 200 })
  ),
  /valid file list/
);
await assert.rejects(
  () => getFreshGumroadFiles(productId, { GUMROAD_ACCESS_TOKEN: "test" }, async () =>
    new Response(JSON.stringify({ success: true, product: { id: productId, files: [
      ...attachments.slice(0, 12), { name: "missing-url.pdf" }
    ] } }), { status: 200 })
  ),
  /missing a secure download URL/
);
await assert.rejects(
  () => getFreshGumroadFiles(productId, { GUMROAD_ACCESS_TOKEN: "test" }, async () =>
    new Response(JSON.stringify({ success: true, product: { id: productId, files: [
      ...attachments.slice(0, 12), { name: "insecure.pdf", download_url: "http://files.example.invalid/file" }
    ] } }), { status: 200 })
  ),
  /missing a secure download URL/
);

console.log("Gumroad file delivery unit tests passed: all 13 attachments preserved in order (including duplicate names), and missing config, API errors, product mismatch, missing URLs, and insecure URLs are rejected.");
