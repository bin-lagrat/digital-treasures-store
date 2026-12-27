export async function getFreshGumroadFiles(productId, env, fetchImpl = fetch) {
  if (!env.GUMROAD_ACCESS_TOKEN) throw new Error("Gumroad file delivery is not configured.");
  const endpoint = new URL(`https://api.gumroad.com/v2/products/${encodeURIComponent(productId)}`);
  if (endpoint.origin !== "https://api.gumroad.com" ||
      !endpoint.pathname.startsWith("/v2/products/")) {
    throw new Error("Blocked an unexpected Gumroad API destination.");
  }
  endpoint.searchParams.set("access_token", env.GUMROAD_ACCESS_TOKEN);
  const response = await fetchImpl(endpoint.toString(), {
    headers: { "Accept": "application/json" },
    redirect: "error"
  });
  if (!response.ok) throw new Error("Gumroad product files are temporarily unavailable.");
  const payload = await response.json();
  const files = payload?.product?.files;
  if (!payload?.success || payload?.product?.id !== productId || !Array.isArray(files)) {
    throw new Error("Gumroad did not return a valid file list for this product.");
  }
  // Preserve every attachment in Gumroad's original order; never silently omit one.
  if (files.some((file) =>
    !file || typeof file.download_url !== "string" || !file.download_url.startsWith("https://")
  )) {
    throw new Error("One or more product attachments are missing a secure download URL.");
  }
  return files;
}
