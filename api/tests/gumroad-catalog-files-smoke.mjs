import assert from "node:assert/strict";
import fs from "node:fs";
import { getFreshGumroadFiles } from "../src/gumroad-files.mjs";

const catalog = JSON.parse(fs.readFileSync("gumroad-products.json", "utf8"));
const products = catalog.products.filter((product) => product?.published === true);
assert.equal(products.length, 31, "the published catalog must contain 31 products");

function expectedAttachmentCount(product) {
  if (product.name.startsWith("CHIC MONEY RESET")) return 13;
  if (
    product.name.startsWith("Cozy Aesthetic Cat Poster") ||
    product.name.startsWith("wall art -Cozy Cat Reading Book") ||
    product.name.startsWith("خطة لتطوير ذاتك في فترة قصيرة")
  ) return 2;
  return 1;
}

let totalAttachments = 0;
for (const product of products) {
  const expectedCount = expectedAttachmentCount(product);
  const expectedFiles = Array.from({ length: expectedCount }, (_, index) => ({
    name: index === 1 && expectedCount === 2 ? "same-name.pdf" : `${product.id}-file-${index + 1}.pdf`,
    download_url: `https://files.example.invalid/${encodeURIComponent(product.id)}/${index + 1}?signed=test`
  }));
  const mockFetch = async (url) => {
    const requested = new URL(url);
    assert.equal(requested.pathname, `/v2/products/${encodeURIComponent(product.id)}`);
    return new Response(JSON.stringify({
      success: true,
      product: { id: product.id, files: expectedFiles }
    }), { status: 200, headers: { "Content-Type": "application/json" } });
  };

  const files = await getFreshGumroadFiles(
    product.id,
    { GUMROAD_ACCESS_TOKEN: "catalog-test-token" },
    mockFetch
  );
  assert.equal(files.length, expectedCount, `attachment count mismatch for ${product.name}`);
  assert.deepEqual(files, expectedFiles, `files or their order changed for ${product.name}`);
  totalAttachments += files.length;
}

assert.equal(totalAttachments, 46, "the audited catalog attachment total must remain 46");
console.log(`Catalog-wide attachment test passed: ${products.length} published products and all ${totalAttachments} attachments preserved in order.`);
