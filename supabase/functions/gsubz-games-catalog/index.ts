import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const GSUBZ_BASE = "https://api.gsubz.com";
const CATALOGUE_CACHE_TTL_MS = 5 * 60 * 1000;
const PARTIAL_CACHE_TTL_MS = 60 * 1000;
const LIST_CACHE_TTL_MS = 60 * 1000;
const PRODUCT_CACHE_TTL_MS = 5 * 60 * 1000;
const MIN_UPSTREAM_GAP_MS = 750;

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Expose-Headers": "Retry-After",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};

type CacheEntry = { expiresAt: number; data: unknown };
type UpstreamResult = { data: Record<string, unknown>; status: number; retryAfterSeconds: number | null };

const responseCache = new Map<string, CacheEntry>();
let upstreamQueue: Promise<void> = Promise.resolve();
let lastUpstreamRequestAt = 0;
let catalogueInFlight: Promise<Record<string, unknown>> | null = null;

function hideSupplierBrand(value: unknown): unknown {
  if (typeof value === "string") {
    return value
      .replace(/\bGSUBZ_API_KEY\b/gi, "service configuration")
      .replace(/api\.gsubz\.com/gi, "our service provider")
      .replace(/\bg\s*subz\b/gi, "our service provider");
  }
  if (Array.isArray(value)) return value.map(hideSupplierBrand);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, hideSupplierBrand(item)]));
  }
  return value;
}
function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}) {
  return new Response(JSON.stringify(hideSupplierBrand(data)), {
    status,
    headers: { ...corsHeaders, ...extraHeaders },
  });
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfter(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds > 0) return Math.min(60, Math.ceil(seconds));
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.min(60, Math.max(1, Math.ceil((date - Date.now()) / 1000)));
  return null;
}

// Serialize supplier calls within each warm Edge Function instance.
async function waitForUpstreamSlot() {
  const turn = upstreamQueue.then(async () => {
    const delay = Math.max(0, MIN_UPSTREAM_GAP_MS - (Date.now() - lastUpstreamRequestAt));
    if (delay > 0) await sleep(delay);
    lastUpstreamRequestAt = Date.now();
  });
  upstreamQueue = turn.catch(() => undefined);
  await turn;
}

async function fetchUpstream(url: URL): Promise<UpstreamResult> {
  await waitForUpstreamSlot();
  const response = await fetch(url.toString(), {
    method: "GET",
    headers: { Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  const raw = await response.text();
  let parsed: unknown;
  try {
    parsed = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error("The game catalogue returned an unreadable response.");
  }
  const data = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  return {
    data,
    status: response.status,
    retryAfterSeconds: parseRetryAfter(response.headers.get("retry-after")),
  };
}

function isSuccessful(result: UpstreamResult): boolean {
  return result.status >= 200 && result.status < 300 &&
    String(result.data.status || "").toLowerCase() === "successful" &&
    Number(result.data.code) !== 429;
}

function countProducts(lines: unknown): number {
  return (Array.isArray(lines) ? lines : []).reduce((total: number, line: unknown) => {
    const products = line && typeof line === "object"
      ? (line as Record<string, unknown>).products
      : null;
    return total + (Array.isArray(products) ? products.length : 0);
  }, 0);
}

function productResponseIsComplete(key: string, data: Record<string, unknown>): boolean {
  if (!key.startsWith("games:products:")) return true;
  const gameID = key.slice("games:products:".length);
  const cachedList = responseCache.get("games:list")?.data as Record<string, unknown> | undefined;
  const games = Array.isArray(cachedList?.games) ? cachedList.games as Record<string, unknown>[] : [];
  const game = games.find((item) => String(item.gameID || "") === gameID);
  const expected = Math.max(0, Number(game?.products) || 0);
  return expected === 0 || countProducts(data.lines) >= expected;
}

async function fetchCached(key: string, url: URL, ttl: number): Promise<UpstreamResult> {
  const cached = responseCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    const cachedData = cached.data as Record<string, unknown>;
    if (productResponseIsComplete(key, cachedData)) {
      return { data: cachedData, status: 200, retryAfterSeconds: null };
    }
    // Do not serve an earlier short product list as a completed catalogue.
    responseCache.delete(key);
  }
  if (cached) responseCache.delete(key);

  const result = await fetchUpstream(url);
  if (isSuccessful(result) && productResponseIsComplete(key, result.data)) {
    responseCache.set(key, { data: result.data, expiresAt: Date.now() + ttl });
  }
  return result;
}

function retryHeaders(result: UpstreamResult): Record<string, string> {
  return result.retryAfterSeconds ? { "Retry-After": String(result.retryAfterSeconds) } : {};
}

async function loadFullCatalogue(): Promise<Record<string, unknown>> {
  const cached = responseCache.get("games:catalogue");
  if (cached && cached.expiresAt > Date.now()) return cached.data as Record<string, unknown>;
  if (catalogueInFlight) return catalogueInFlight;

  catalogueInFlight = (async () => {
    const listUrl = new URL("/api/games/list/", GSUBZ_BASE);
    const listResult = await fetchCached("games:list", listUrl, LIST_CACHE_TTL_MS);
    if (!isSuccessful(listResult)) {
      const err = new Error(String(listResult.data.description || listResult.data.api_response || "The game list is unavailable."));
      (err as Error & { status?: number; retryAfterSeconds?: number | null }).status =
        listResult.status === 429 || Number(listResult.data.code) === 429 ? 429 : listResult.status;
      (err as Error & { retryAfterSeconds?: number | null }).retryAfterSeconds = listResult.retryAfterSeconds;
      throw err;
    }

    const sourceGames = Array.isArray(listResult.data.games) ? listResult.data.games as Record<string, unknown>[] : [];
    const games: Record<string, unknown>[] = [];
    let rateLimited = false;

    for (let index = 0; index < sourceGames.length; index++) {
      const game = sourceGames[index];
      const gameID = String(game.gameID || "").trim();
      if (!/^\d{1,12}$/.test(gameID)) {
        games.push({ ...game, lines: [], catalogueLoaded: false, catalogueError: "Invalid game ID in supplier list." });
        continue;
      }

      const url = new URL("/api/games/products/", GSUBZ_BASE);
      url.searchParams.set("gameID", gameID);
      const cacheKey = "games:products:" + gameID;
      let result: UpstreamResult | null = null;
      let errorMessage = "Catalogue details are unavailable.";

      try {
        result = await fetchCached(cacheKey, url, PRODUCT_CACHE_TTL_MS);
        if (!isSuccessful(result)) {
          const is429 = result.status === 429 || Number(result.data.code) === 429;
          errorMessage = String(result.data.description || result.data.api_response || errorMessage);
          if (is429) {
            // GSubz documents a one-minute cool-off after a 429. Respect its
            // Retry-After header when supplied, then retry this product once.
            const cooldown = result.retryAfterSeconds || 60;
            await sleep(cooldown * 1000);
            result = await fetchCached(cacheKey, url, PRODUCT_CACHE_TTL_MS);
            if (!isSuccessful(result)) {
              rateLimited = result.status === 429 || Number(result.data.code) === 429;
              errorMessage = String(result.data.description || result.data.api_response || "The catalogue service is temporarily rate-limiting requests.");
            }
          }
        }
      } catch (error) {
        errorMessage = error instanceof Error ? error.message : "Catalogue details are unavailable.";
      }

      if (result && isSuccessful(result)) {
        const expectedProducts = Math.max(0, Number(game.products) || 0);
        let receivedProducts = countProducts(result.data.lines);

        if (expectedProducts > 0 && receivedProducts < expectedProducts) {
          // A successful HTTP response can still be an incomplete product list.
          // It must not be cached as complete; retry once from the supplier.
          responseCache.delete(cacheKey);
          try {
            await sleep(800);
            result = await fetchCached(cacheKey, url, PRODUCT_CACHE_TTL_MS);
            receivedProducts = result && isSuccessful(result)
              ? countProducts(result.data.lines)
              : 0;
          } catch (error) {
            result = null;
            errorMessage = error instanceof Error ? error.message : "Catalogue details are unavailable.";
          }

          if (result && isSuccessful(result) && receivedProducts < expectedProducts) {
            responseCache.delete(cacheKey);
            errorMessage = "The catalogue returned " + receivedProducts + " of " + expectedProducts +
              " listed products. This brand will be retried instead of cached as complete.";
            result = null;
          } else if (result && !isSuccessful(result) &&
              (result.status === 429 || Number(result.data.code) === 429)) {
            rateLimited = true;
            errorMessage = String(result.data.description || result.data.api_response ||
              "The catalogue service is temporarily rate-limiting requests.");
          }
        }
      }

      if (result && isSuccessful(result)) {
        games.push({
          ...game,
          lines: Array.isArray(result.data.lines) ? result.data.lines : [],
          catalogueLoaded: true,
        });
      } else {
        games.push({
          ...game,
          lines: [],
          catalogueLoaded: false,
          catalogueError: errorMessage,
        });
      }

      // If GSubz still rejects a request after its cool-off, do not send a
      // burst of further requests. Keep remaining brands visible as unverified.
      if (rateLimited) {
        for (let remaining = index + 1; remaining < sourceGames.length; remaining++) {
          games.push({
            ...sourceGames[remaining],
            lines: [],
            catalogueLoaded: false,
            catalogueError: "Catalogue rate limit; supplier check pending.",
          });
        }
        break;
      }
    }

    const partial = games.some((game) => game.catalogueLoaded !== true);
    const fullResult: Record<string, unknown> = {
      status: "successful",
      code: 200,
      games,
      partial,
      rateLimited,
    };
    responseCache.set("games:catalogue", {
      data: fullResult,
      expiresAt: Date.now() + (partial ? PARTIAL_CACHE_TTL_MS : CATALOGUE_CACHE_TTL_MS),
    });
    return fullResult;
  })();

  try {
    return await catalogueInFlight;
  } finally {
    catalogueInFlight = null;
  }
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

  if (action === "catalogue") {
    try {
      return json(await loadFullCatalogue());
    } catch (error) {
      const typed = error as Error & { status?: number; retryAfterSeconds?: number | null };
      const status = typed.status === 429 ? 429 : 502;
      const headers = typed.retryAfterSeconds ? { "Retry-After": String(typed.retryAfterSeconds) } : {};
      return json({
        status: "failed",
        code: status,
        description: typed.message || "The game catalogue is temporarily unavailable.",
        retryAfterSeconds: typed.retryAfterSeconds || null,
      }, status, headers);
    }
  }

  // Keep the narrow read-only list/products actions available for diagnostics.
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
    cacheTtl = PRODUCT_CACHE_TTL_MS;
  } else {
    return json({ status: "failed", error: "Only read-only game catalogue actions are allowed." }, 403);
  }

  try {
    const result = await fetchCached(cacheKey, endpoint, cacheTtl);
    if (!isSuccessful(result)) {
      const status = result.status === 429 || Number(result.data.code) === 429 ? 429 :
        (result.status >= 400 ? result.status : 502);
      return json(result.data, status, retryHeaders(result));
    }
    return json(result.data);
  } catch {
    return json({ status: "failed", error: "The game catalogue is temporarily unavailable." }, 502);
  }
});
