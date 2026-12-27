// Apply weighted per-client limits to sensitive API actions.
// Cloudflare supplies CF-Connecting-IP at the Worker edge; do not trust forwarded headers.
export async function rateLimitResponse({ request, env, scope, weight = 1, json }) {
  const clientIp = request.headers.get("CF-Connecting-IP");
  if (!clientIp || !env.API_RATE_LIMITER || typeof env.API_RATE_LIMITER.limit !== "function") {
    return json({ error: "Request protection is temporarily unavailable. Please try again shortly." }, 503, request);
  }

  try {
    const result = await env.API_RATE_LIMITER.limit({
      key: `${scope}:${clientIp}`,
      delta: weight
    });
    if (!result?.success) {
      return json({ error: "Too many requests. Please wait a minute before trying again." }, 429, request);
    }
    return null;
  } catch {
    // Fail closed: do not process sensitive actions if rate limiting is unavailable.
    return json({ error: "Request protection is temporarily unavailable. Please try again shortly." }, 503, request);
  }
}
