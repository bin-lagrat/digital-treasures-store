import { writeFile } from "node:fs/promises";

const token = process.env.GUMROAD_ACCESS_TOKEN;
if (!token) throw new Error("Missing GUMROAD_ACCESS_TOKEN secret");

const apiBase = "https://api.gumroad.com/v2";
async function gumroadGet(url) {
  const target = new URL(url, apiBase);
  const apiOrigin = new URL(apiBase).origin;
  if (target.origin !== apiOrigin ||
      !/^\/v2\/products(?:\/[^/]+)?$/.test(target.pathname)) {
    throw new Error("Blocked an unexpected Gumroad API destination.");
  }
  target.searchParams.set("access_token", token);
  const response = await fetch(target, {
    headers: { Accept: "application/json" },
    redirect: "error"
  });
  if (!response.ok) throw new Error("Gumroad API returned HTTP " + response.status);
  const payload = await response.json();
  if (!payload.success) throw new Error("Gumroad API request failed: " + (payload.message || "unknown error"));
  return payload;
}

async function getAllProducts() {
  let next = apiBase + "/products";
  const all = [];
  const seen = new Set();
  for (let page = 0; next && page < 100; page++) {
    const payload = await gumroadGet(next);
    for (const product of payload.products || []) {
      if (product.id && !seen.has(String(product.id))) {
        seen.add(String(product.id));
        all.push(product);
      }
    }
    next = payload.next_page_url || "";
  }
  if (next) throw new Error("Gumroad pagination exceeded the safety limit.");
  return all;
}

const decode = value => String(value || "")
  .replace(/&nbsp;/gi, " ")
  .replace(/&amp;/gi, "&")
  .replace(/&quot;/gi, '"')
  .replace(/&#39;|&apos;/gi, "'")
  .replace(/&lt;/gi, "<")
  .replace(/&gt;/gi, ">");
const clean = (value = "") => decode(value).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
const imageUrlsFromHtml = html => {
  const found = [];
  const pattern = /<img\b[^>]*(?:src|data-src)\s*=\s*["']([^"']+)["'][^>]*>/gi;
  for (const match of String(html || "").matchAll(pattern)) {
    const url = decode(match[1]).trim();
    if (/^https:\/\/public-files\.gumroad\.com\//i.test(url)) found.push(url);
  }
  return found;
};
const uniqueImages = values => [...new Set(values.filter(url =>
  typeof url === "string" && /^https:\/\/public-files\.gumroad\.com\//i.test(url)
))];

const categoryFor = p => {
  const t = (clean(p.name) + " " + clean(p.description) + " " + (p.tags || []).join(" ")).toLowerCase();
  if (/planner|budget|finance|tracker|organis|schedule|calendar|template/.test(t)) return "planning";
  if (/coloring|worksheet|kids|children|storybook|book|learn|activity|education/.test(t)) return "books";
  if (/wellness|self.care|mindful|health|relief/.test(t)) return "wellness";
  if (/art|print|poster|wall|decor|illustration/.test(t)) return "art";
  if (/habit|focus|productivity|growth|journal|mindset/.test(t)) return "productivity";
  if (/travel|itinerary|trip|city guide/.test(t)) return "travel";
  return "templates";
};

const listedProducts = (await getAllProducts()).filter(p => p.published === true && p.deleted !== true);
console.log("Found " + listedProducts.length + " published Gumroad products.");

const products = [];
for (const listed of listedProducts) {
  let detail = listed;
  try {
    const result = await gumroadGet(apiBase + "/products/" + encodeURIComponent(listed.id));
    detail = result.product || listed;
  } catch (error) {
    console.warn("Could not load full details for " + (listed.name || listed.id) + ": " + error.message);
  }

  const descriptionHtml = detail.description || listed.description || "";
  const coverImages = (detail.covers || [])
    .filter(cover => cover && cover.type === "image")
    .map(cover => cover.url);
  const mainImage = listed.thumbnail_url || listed.preview_url || coverImages[0] || imageUrlsFromHtml(descriptionHtml)[0] || "";
  const previews = uniqueImages([mainImage, ...imageUrlsFromHtml(descriptionHtml), ...coverImages]);

  products.push({
    id: String(listed.id),
    createdAt: listed.create_date || listed.created_at || listed.published_at || "",
    name: clean(listed.name),
    description: clean(detail.summary || detail.description || listed.description || ""),
    price: listed.formatted_price || new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: String(listed.currency || "USD").toUpperCase()
    }).format((Number(listed.price) || 0) / 100),
    image: mainImage,
    previews,
    url: listed.short_url || listed.url || "",
    category: categoryFor({ ...listed, description: descriptionHtml }),
    published: true
  });
}

products.sort((a, b) => {
  const dateA = Date.parse(a.createdAt) || 0;
  const dateB = Date.parse(b.createdAt) || 0;
  return dateB - dateA;
});

await writeFile("gumroad-products.json", JSON.stringify({
  generatedAt: new Date().toISOString(),
  count: products.length,
  products
}, null, 2) + "\n");

console.log("Synced " + products.length + " published Gumroad products with product galleries.");
