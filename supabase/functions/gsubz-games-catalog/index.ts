import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const GSUBZ_BASE = "https://api.gsubz.com";
const CACHE_TTL_MS = 5 * 60 * 1000;
const LIST_CACHE_TTL_MS = 60 * 1000;
const MIN_UPSTREAM_GAP_MS = 1200;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Expose-Headers": "Retry-After",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};

type CacheEntry = { expiresAt: number; data: unknown };
const responseCache = new Map<string, CacheEntry>();
let upstreamQueue: Promise<void> = Promise.resolve();
let lastUpstreamRequestAt = 0;

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, ...extraHeaders },
  });
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Serialize requests in a warm Edge Function instance. The browser also
// throttles catalogue scans; this queue protects against concurrent sessions.
async function waitForUpstreamSlot() {
  const turn = upstreamQueue.then(async () => {
    const delay = Math.max(0, MIN_UPSTREAM_GAP_MS - (Date.now() - lastUpstreamRequestAt));
    if (delay > 0) await sleep(delay);
    lastUpstreamRequestAt = Date.now();
  });
  upstreamQueue = turn.catch(() => undefined);
  await turn;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ status: "failed", error: "Method not allowed." }, 405);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ status: "failed", error: "Invalid JSON request." }, 400);
  }

  const action = String(body.action || "").trim().toLowerCase();
  let endpoint: URL;
  let cacheKey: string;
  let cacheTtl: number;

  if (action === "list") {
    endpoint = new URL("/api/games/list/", GSUBZ_BASE);
    cacheKey = "games:list";
    cacheTtl = LIST_CACHE_TTL_MS;
  } else if (action === "products") {
    const gameID = String(body.gameID || "").trim();
    if (!/^\d{1,12}$/.test(gameID)) {
      return json({ status: "failed", error: "A valid game ID is required." }, 400);
    }
    endpoint = new URL("/api/games/products/", GSUBZ_BASE);
    endpoint.searchParams.set("gameID", gameID);
    cacheKey = "games:products:" + gameID;
    cacheTtl = CACHE_TTL_MS;
  } else {
    return json({ status: "failed", error: "Only read-only game catalogue actions are allowed." }, 403);
  }

  const cached = responseCache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return json(cached.data);
  if (cached) responseCache.delete(cacheKey);

  try {
    await waitForUpstreamSlot();
    const upstream = await fetch(endpoint.toString(), {
      method: "GET",
      headers: { Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    });
    const raw = await upstream.text();
    let data: unknown;
    try {
      data = raw ? JSON.parse(raw) : {};
    } catch {
      return json({ status: "failed", error: "GSubz returned an unreadable catalogue response." }, 502);
    }

    const dataRecord = data && typeof data === "object" ? data as Record<string, unknown> : {};
    const isRateLimited = upstream.status === 429 || Number(dataRecord.code) === 429;
    const retryAfter = upstream.headers.get("retry-after");
    const responseHeaders: Record<string, string> = {};
    if (retryAfter) responseHeaders["Retry-After"] = retryAfter;

    if (!upstream.ok || isRateLimited) {
      return json(data, isRateLimited ? 429 : upstream.status, responseHeaders);
    }

    if (String(dataRecord.status || "").toLowerCase() === "successful") {
      responseCache.set(cacheKey, { data, expiresAt: Date.now() + cacheTtl });
    }
    return json(data);
  } catch {
    return json({ status: "failed", error: "GSubz catalogue is temporarily unavailable." }, 502);
  }
});
