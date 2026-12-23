import { writeFile } from "node:fs/promises";
const token = process.env.GUMROAD_ACCESS_TOKEN;
if (!token) throw new Error("Missing GUMROAD_ACCESS_TOKEN secret");
const response = await fetch("https://api.gumroad.com/v2/products?access_token=" + encodeURIComponent(token), { headers: { Accept: "application/json" } });
if (!response.ok) throw new Error("Gumroad API returned HTTP " + response.status);
const payload = await response.json();
if (!payload.success || !Array.isArray(payload.products)) throw new Error("Unexpected Gumroad products response");
const clean = (value = "") => String(value).replace(/<[^>]*>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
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
const products = payload.products.filter(p => p.published === true && p.deleted !== true).map(p => ({
 id:String(p.id), createdAt:p.create_date || p.created_at || p.published_at || "", name:clean(p.name), description:clean(p.description || p.custom_summary || ""),
 price:p.formatted_price || new Intl.NumberFormat("en-US",{style:"currency",currency:String(p.currency || "USD").toUpperCase()}).format((Number(p.price)||0)/100),
 image:p.thumbnail_url || p.preview_url || "", url:p.short_url || p.url || "", category:categoryFor(p), published:true
})).filter(p => p.name && p.url).sort((a,b) => {
 const dateA=Date.parse(a.createdAt)||0, dateB=Date.parse(b.createdAt)||0;
 return dateB-dateA;
});
await writeFile("gumroad-products.json", JSON.stringify({generatedAt:new Date().toISOString(),count:products.length,products},null,2)+"\n");
console.log("Synced " + products.length + " published Gumroad products.");
