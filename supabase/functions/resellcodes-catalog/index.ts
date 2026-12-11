import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const API_BASE = "https://resell.codes/api/v1";
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};

type CacheEntry = { expiresAt: number; data: unknown };
const cache = new Map<string, CacheEntry>();
const CACHE_TTL_MS = 60_000;

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: corsHeaders });
}

function validId(value: unknown): string | null {
  const id = String(value ?? "").trim();
  return /^[a-zA-Z0-9_-]{1,100}$/.test(id) ? id : null;
}

async function supplierGet(path: string, cacheKey: string) {
  const cached = cache.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.data;

  const apiKey = Deno.env.get("RESELLCODES_API_KEY");
  if (!apiKey) throw new Error("ReSellCodes API key is not configured.");

  const response = await fetch(new URL(path.startsWith("/") ? path.slice(1) : path, `${API_BASE}/`), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    },
    redirect: "follow",
    signal: AbortSignal.timeout(15_000),
  });

  const raw = await response.text();
  let data: unknown;
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    const contentType = response.headers.get("content-type") || "unknown";
    const finalHost = (() => { try { return new URL(response.url).host; } catch { return "unknown"; } })();
    const preview = raw.replace(/<[^>]*>/g, " ").replace(/\\s+/g, " ").trim().slice(0, 180);
    console.error("ReSellCodes non-JSON response", {
      requestedPath: path,
      status: response.status,
      contentType,
      redirected: response.redirected,
      finalHost,
      preview,
    });
    throw new Error(`ReSellCodes returned non-JSON data (HTTP ${response.status}, ${contentType}, host ${finalHost}).`);
  }

  if (!response.ok) {
    const message = data && typeof data === "object"
      ? String((data as Record<string, unknown>).message || (data as Record<string, unknown>).error || "")
      : "";
    const error = new Error(message || `ReSellCodes request failed (${response.status}).`);
    (error as Error & { status?: number }).status = response.status;
    throw error;
  }

  cache.set(cacheKey, { data, expiresAt: Date.now() + CACHE_TTL_MS });
  return data;
}


async function supplierGetAllPages(path: string, cacheKey: string) {
  const first = await supplierGet(`${path}${path.includes("?") ? "&" : "?"}limit=100`, `${cacheKey}:page:1`) as Record<string, unknown>;
  const rows: unknown[] = Array.isArray(first.data) ? [...first.data] : [];
  let cursor = typeof first.next_cursor === "string" ? first.next_cursor : "";
  let page = 1;
  while (first.has_more === true && cursor && page < 30) {
    page += 1;
    const pageData = await supplierGet(
      `${path}${path.includes("?") ? "&" : "?"}limit=100&cursor=${encodeURIComponent(cursor)}`,
      `${cacheKey}:page:${page}`
    ) as Record<string, unknown>;
    if (Array.isArray(pageData.data)) rows.push(...pageData.data);
    cursor = typeof pageData.next_cursor === "string" ? pageData.next_cursor : "";
    if (pageData.has_more !== true) break;
  }
  return { ...first, data: rows, total: Number(first.total) || rows.length, has_more: false, next_cursor: null };
}

async function getP2PBuyRate() {
  const key = "p2p-usdt-ngn-buy";
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.data;

  // Bybit P2P side=1 lists merchants selling USDT to buyers.
  const response = await fetch("https://api2.bybit.com/fiat/otc/item/online", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Accept": "application/json" },
    body: JSON.stringify({
      userId: "",
      tokenId: "USDT",
      currencyId: "NGN",
      payment: [],
      side: "1",
      size: "20",
      page: "1",
      amount: "100"
    }),
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error(`P2P rate source returned HTTP ${response.status}.`);
  const payload = await response.json();
  const items = payload?.result?.items || payload?.data?.result?.items || payload?.items;
  if (!Array.isArray(items)) throw new Error("P2P rate source returned an unexpected response.");

  const candidates = items.map((item: Record<string, unknown>) => {
    const price = Number(item.price);
    const available = Number(item.lastQuantity ?? item.quantity);
    const minFiat = Number(item.minAmount ?? 0);
    const maxFiat = Number(item.maxAmount ?? Number.POSITIVE_INFINITY);
    return { price, available, minFiat, maxFiat };
  }).filter((item: {price:number;available:number;minFiat:number;maxFiat:number}) =>
    Number.isFinite(item.price) && item.price > 0 &&
    Number.isFinite(item.available) && item.available >= 100 &&
    item.minFiat <= item.price * 100 && item.maxFiat >= item.price * 100
  ).sort((a: {price:number}, b: {price:number}) => a.price - b.price);

  if (candidates.length < 3) {
    throw new Error("Not enough eligible Bybit P2P sell ads to calculate a reliable rate.");
  }
  const sample = candidates.slice(0, 5).map((item: {price:number}) => item.price);
  const sorted = [...sample].sort((a, b) => a - b);
  const rate = sorted.length % 2
    ? sorted[Math.floor(sorted.length / 2)]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const data = {
    pair: "USDT/NGN",
    side: "buy_usdt",
    rate_ngn: Math.round(rate * 100) / 100,
    order_size_usdt: 100,
    ads_used: sample.length,
    source: "Bybit P2P public sell ads",
    updated_at: new Date().toISOString(),
  };
  cache.set(key, { data, expiresAt: Date.now() + 60_000 });
  return data;
}
Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ success: false, error: "Method not allowed." }, 405);

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ success: false, error: "Invalid JSON request." }, 400);
  }

  const action = String(body.action || "").trim().toLowerCase();
  let path = "";
  let cacheKey = "";

  switch (action) {
    case "gift_cards":
      path = "/gift-cards/categories";
      cacheKey = "gift-cards";
      break;
    case "gift_card_offers": {
      const id = validId(body.category_id);
      if (!id) return json({ success: false, error: "A valid gift-card category is required." }, 400);
      path = `/gift-cards/categories/${encodeURIComponent(id)}/cards`;
      cacheKey = `gift-card-offers:${id}`;
      break;
    }
    case "topup_brands":
      path = "/top-ups/brands";
      cacheKey = "topup-brands";
      break;
    case "topup_categories":
      path = "/top-ups/categories";
      cacheKey = "topup-categories";
      break;
    case "topup_offers": {
      const id = validId(body.category_id);
      if (!id) return json({ success: false, error: "A valid top-up category is required." }, 400);
      path = `/top-ups/categories/${encodeURIComponent(id)}/offers`;
      cacheKey = `topup-offers:${id}`;
      break;
    }
    case "telegram_stars":
      path = "/telegram/stars";
      cacheKey = "telegram-stars";
      break;
    case "telegram_premium":
      path = "/telegram/premium";
      cacheKey = "telegram-premium";
      break;
    case "gift_card_brands":
      // Build brand/region groups from the documented categories endpoint.
      // The supplier's /gift-cards/brands route is currently returning an HTML 404.
      path = "/gift-cards/categories?q=";
      cacheKey = "gift-card-brands-from-categories";
      break;
    case "p2p_rate": {
      try {
        const rate = await getP2PBuyRate();
        return json({ success: true, action, data: rate });
      } catch (error) {
        const message = error instanceof Error ? error.message : "P2P rate source is unavailable.";
        console.error("Bybit P2P rate error", message);
        return json({ success: false, action, error: message }, 502);
      }
    }
    case "balance":
      path = "/me";
      cacheKey = "balance";
      break;
    default:
      return json({ success: false, error: "Unsupported read-only catalogue action." }, 400);
  }

  try {
    let data = ["gift_cards", "gift_card_brands", "topup_categories", "topup_brands"].includes(action)
      ? await supplierGetAllPages(path, cacheKey)
      : await supplierGet(path, cacheKey);

    if (action === "gift_card_brands") {
      // Normalize supplier categories into one brand tile with regions beneath it.
      // Supplier naming is inconsistent: some records expose brand/region fields,
      // while others append the country to the category name.
      const categories = Array.isArray((data as Record<string, unknown>)?.data)
        ? (data as Record<string, unknown>).data as Array<Record<string, unknown>>
        : [];
      const groups = new Map<string, { brand: string; subcategories: Array<Record<string, unknown>>; image?: unknown }>();
      const textValue = (value: unknown): string =>
        typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
      const regionSuffix = /(?:\s*[-–—|:,]\s*|\s+)(United States(?: of America)?|USA|US|United Kingdom|UK|Canada|Australia|New Zealand|Germany|France|Italy|Spain|South Africa|Nigeria|Ghana|India|Japan|Singapore|UAE|United Arab Emirates|Saudi Arabia|Turkey|Brazil|Mexico|[A-Z]{2})\s*$/i;
      for (const item of categories) {
        const id = textValue(item.category_id || item.id || item.slug);
        if (!id) continue;
        const originalName = textValue(item.name || item.title || item.label || id);
        const explicitBrand = textValue(item.brand_name || item.brand || item.brand_title || item.product_brand);
        const explicitRegion = textValue(item.region_name || item.country_name || item.country || item.region);
        const explicitCode = textValue(item.country_code || item.region_code || item.iso_code || item.code);
        const suffix = originalName.match(regionSuffix);
        let brand = explicitBrand || (suffix ? originalName.slice(0, suffix.index).trim() : originalName);
        let region = explicitRegion || (suffix ? suffix[1].trim() : "") || explicitCode;
        // Collapse common Apple/iTunes naming variants into one single brand tile.
        if (/\b(apple|itunes|app\s*store)\b/i.test(brand)) brand = "Apple Gift Card";
        const key = brand.toLocaleLowerCase().replace(/\s+/g, " ").trim();
        if (!key) continue;
        let group = groups.get(key);
        if (!group) {
          group = { brand, subcategories: [], image: item.image || item.icon || item.logo };
          groups.set(key, group);
        }
        const regionLabel = region || originalName;
        const codeMatch = explicitCode.match(/^[A-Za-z]{2}$/);
        group.subcategories.push({
          category_id: id,
          name: originalName,
          region: regionLabel,
          country_code: codeMatch ? explicitCode.toUpperCase() : "",
          image: item.image || item.icon || item.logo || group.image || null
        });
      }
      data = { object: "gift_card_brands", total: groups.size, data: Array.from(groups.values()) };
    }
    return json({ success: true, action, data });
  } catch (error) {
    const typed = error as Error & { status?: number };
    const status = typed.status && typed.status >= 400 && typed.status < 500 ? typed.status : 502;
    return json({
      success: false,
      action,
      error: typed.message || "ReSellCodes is temporarily unavailable.",
    }, status);
  }
});
