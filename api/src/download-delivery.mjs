export async function createDownloadManifestResponse({
  request, token, env, getPaidDownloadOrder, getFreshGumroadFiles, json, safeDownloadName
}) {
  try {
    const access = await getPaidDownloadOrder(env, token);
    if (access.error) return json({ error: access.error }, access.status, request);
    const files = await getFreshGumroadFiles(access.order.product_id, env);
    if (!files.length) return json({ error: "No downloadable files are currently available for this product." }, 404, request);

    return json({
      productId: access.order.product_id,
      files: files.map((file, index) => ({
        index,
        name: safeDownloadName(file.name, `file-${index + 1}`),
        size: Number.isFinite(Number(file.size)) ? Number(file.size) : null,
        downloadUrl: `/api/download/${token}/${index}`
      }))
    }, 200, request);
  } catch {
    return json({ error: "Could not retrieve the secure file list. Please try again later." }, 503, request);
  }
}

export async function createDownloadFileResponse({
  request, token, indexText, env, getPaidDownloadOrder, getFreshGumroadFiles,
  json, safeDownloadName, fetchImpl = fetch
}) {
  try {
    const access = await getPaidDownloadOrder(env, token);
    if (access.error) return json({ error: access.error }, access.status, request);
    const files = await getFreshGumroadFiles(access.order.product_id, env);
    const index = Number(indexText);
    if (!Number.isSafeInteger(index) || index < 0 || index >= files.length) {
      return json({ error: "File not found." }, 404, request);
    }

    const file = files[index];
    const fileResponse = await fetchImpl(file.download_url, { redirect: "follow" });
    if (!fileResponse.ok || !fileResponse.body) {
      return json({ error: "The requested file is temporarily unavailable." }, 502, request);
    }

    const filename = safeDownloadName(file.name, `download-${index + 1}`);
    const headers = {
      "Content-Type": fileResponse.headers.get("Content-Type") || "application/octet-stream",
      "Content-Disposition": `attachment; filename="download"; filename*=UTF-8''${encodeURIComponent(filename)}`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
      ...Object.fromEntries(new Headers({
        "Access-Control-Allow-Origin": request.headers.get("Origin") || "https://bin-lagrat.github.io",
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400",
        "Vary": "Origin"
      }))
    };
    const contentLength = fileResponse.headers.get("Content-Length");
    if (contentLength && /^[0-9]+$/.test(contentLength)) headers["Content-Length"] = contentLength;

    return new Response(fileResponse.body, { status: 200, headers });
  } catch {
    return json({ error: "Could not prepare the secure download. Please try again later." }, 503, request);
  }
}
