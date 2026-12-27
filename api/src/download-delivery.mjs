export async function createDownloadManifestResponse({
  request, token, env, getPaidDownloadOrder, getFreshGumroadFiles, json, safeDownloadName, corsHeaders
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
  json, safeDownloadName, corsHeaders, fetchImpl = fetch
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
    const range = request.headers.get("Range");
    const rangeHeaders = {};
    if (range && /^bytes=(?:\\d+-\\d*|-\\d+)$/.test(range)) {
      rangeHeaders.Range = range;
      const ifRange = request.headers.get("If-Range");
      if (ifRange) rangeHeaders["If-Range"] = ifRange;
    }
    const fileResponse = await fetchImpl(file.download_url, {
      redirect: "follow",
      headers: rangeHeaders
    });
    if (fileResponse.status === 416) {
      const rangeErrorHeaders = {
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        ...corsHeaders(request)
      };
      const contentRange = fileResponse.headers.get("Content-Range");
      if (contentRange) rangeErrorHeaders["Content-Range"] = contentRange;
      return new Response(null, { status: 416, headers: rangeErrorHeaders });
    }
    if (![200, 206].includes(fileResponse.status) || !fileResponse.body) {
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
    for (const headerName of ["Content-Length", "Content-Range", "Accept-Ranges"]) {
      const value = fileResponse.headers.get(headerName);
      if (value && (headerName !== "Content-Length" || /^[0-9]+$/.test(value))) {
        headers[headerName] = value;
      }
    }

    return new Response(fileResponse.body, { status: fileResponse.status, headers });
  } catch {
    return json({ error: "Could not prepare the secure download. Please try again later." }, 503, request);
  }
}
