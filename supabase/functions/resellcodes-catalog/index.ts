import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";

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
    const body = data && typeof data === "object" ? data as Record<string, unknown> : {};
    const nestedError = body.error && typeof body.error === "object"
      ? body.error as Record<string, unknown>
      : {};
    const message = String(
      body.message || nestedError.message || nestedError.error ||
      (typeof body.error === "string" ? body.error : "")
    );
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

  // Use a real NGN order-size filter so min/max ad limits are evaluated
  // against the same fiat amount sent to Bybit.
  const targetFiatNgn = 100_000;
  const requestBody = JSON.stringify({
    userId: "",
    tokenId: "USDT",
    currencyId: "NGN",
    payment: [],
    side: "1",
    size: "50",
    page: "1",
    amount: String(targetFiatNgn),
    authMaker: false,
    canTrade: false
  });
  const hosts = ["https://api2.bybit.com", "https://api.bybit.com"];
  let lastError = "Bybit P2P rate source is unavailable.";
  let validCandidates: Array<{ price: number; available: number; minFiat: number; maxFiat: number }> = [];

  for (const host of hosts) {
    try {
      const response = await fetch(`${host}/fiat/otc/item/online`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json, text/plain, */*",
          "Accept-Language": "en-US,en;q=0.9",
          "Origin": "https://www.bybit.com",
          "Referer": "https://www.bybit.com/",
          "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
        },
        body: requestBody,
        signal: AbortSignal.timeout(10_000),
      });

      const raw = await response.text();
      if (!response.ok) {
        lastError = `Bybit P2P source returned HTTP ${response.status}.`;
        continue;
      }

      let payload: Record<string, any>;
      try {
        payload = raw ? JSON.parse(raw) : {};
      } catch {
        lastError = "Bybit P2P source returned an unreadable response.";
        continue;
      }

      const items = payload?.result?.items || payload?.data?.result?.items || payload?.items;
      if (!Array.isArray(items)) {
        lastError = String(payload?.ret_msg || payload?.message || "Bybit P2P response did not contain advertisements.");
        continue;
      }

      const candidates = items.map((item: Record<string, unknown>) => {
        const price = Number(item.price);
        const available = Number(item.lastQuantity ?? item.quantity);
        const minFiat = Number(item.minAmount ?? 0);
        const maxFiat = Number(item.maxAmount ?? Number.POSITIVE_INFINITY);
        return { price, available, minFiat, maxFiat };
      }).filter((item: { price: number; available: number; minFiat: number; maxFiat: number }) =>
        Number.isFinite(item.price) && item.price > 0 &&
        Number.isFinite(item.available) && item.available >= targetFiatNgn / item.price &&
        item.minFiat <= targetFiatNgn && item.maxFiat >= targetFiatNgn
      ).sort((a: { price: number }, b: { price: number }) => a.price - b.price);

      if (candidates.length >= 3) {
        validCandidates = candidates;
        break;
      }
      lastError = "Not enough eligible Bybit P2P sell ads support a ₦100,000 sample.";
    } catch (error) {
      lastError = error instanceof Error ? error.message : "Bybit P2P network request failed.";
      console.warn("Bybit P2P host failed; trying the next host", host, lastError);
    }
  }

  if (validCandidates.length < 3) {
    throw new Error(lastError);
  }

  // The lowest five eligible sell ads are sampled; the median avoids pricing
  // from one unusually low or high advertisement.
  const sample = validCandidates.slice(0, 5).map((item) => item.price);
  const sorted = [...sample].sort((a, b) => a - b);
  const rate = sorted.length % 2
    ? sorted[Math.floor(sorted.length / 2)]
    : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2;
  const data = {
    pair: "USDT/NGN",
    side: "buy_usdt",
    rate_ngn: Math.round(rate * 100) / 100,
    target_order_ngn: targetFiatNgn,
    ads_used: sample.length,
    source: "Bybit P2P public sell ads",
    updated_at: new Date().toISOString(),
  };
  cache.set(key, { data, expiresAt: Date.now() + 60_000 });
  return data;
}

const CRYPTO_ASSETS = [
  { symbol: "BTC", id: "bitcoin", sendingFeeUsd: 5 },
  { symbol: "ETH", id: "ethereum", sendingFeeUsd: 1.5 },
  { symbol: "TRX", id: "tron", sendingFeeUsd: 0.8 },
  { symbol: "USDC", id: "usd-coin", sendingFeeUsd: 0.8 },
  { symbol: "SOL", id: "solana", sendingFeeUsd: 0.8 },
  { symbol: "USDT", id: "tether", sendingFeeUsd: 1 },
  { symbol: "BNB", id: "binancecoin", sendingFeeUsd: 0.7 },
  { symbol: "TON", id: "the-open-network", sendingFeeUsd: 1.5 },
  { symbol: "XRP", id: "ripple", sendingFeeUsd: 0.8 },
  { symbol: "BCH", id: "bitcoin-cash", sendingFeeUsd: 1 },
] as const;

async function getCryptoPricesNgn() {
  const key = "crypto-prices-ngn";
  const cached = cache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.data;

  const ids = CRYPTO_ASSETS.map((asset) => asset.id).join(",");
  const url = "https://api.coingecko.com/api/v3/simple/price?ids=" +
    encodeURIComponent(ids) +
    "&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true";
  const response = await fetch(url, {
    headers: { Accept: "application/json" },
    signal: AbortSignal.timeout(12_000),
  });
  if (!response.ok) throw new Error("The crypto market feed is temporarily unavailable.");

  const market = await response.json().catch(() => null);
  if (!market || typeof market !== "object") {
    throw new Error("The crypto market feed returned invalid data.");
  }

  const p2p = await getP2PBuyRate();
  const rate = Number(p2p.rate_ngn);
  if (!Number.isFinite(rate) || rate < 100 || rate > 10_000) {
    throw new Error("The current market conversion is unavailable.");
  }

  const prices: Record<string, {
    price_ngn: number;
    sending_fee_ngn: number;
    change_24h: number | null;
    provider_updated_at: number | null;
  }> = {};
  for (const asset of CRYPTO_ASSETS) {
    const row = (market as Record<string, any>)[asset.id];
    const usdPrice = Number(row?.usd);
    if (!Number.isFinite(usdPrice) || usdPrice <= 0) {
      throw new Error("A current crypto price is unavailable.");
    }
    const priceNgn = Math.round(usdPrice * rate * 100) / 100;
    const sendingFeeNgn = Math.round(asset.sendingFeeUsd * rate * 100) / 100;
    if (!Number.isFinite(priceNgn) || priceNgn <= 0 ||
        !Number.isFinite(sendingFeeNgn) || sendingFeeNgn < 0) {
      throw new Error("The current crypto price could not be calculated.");
    }
    const change = Number(row?.usd_24h_change);
    const providerUpdatedAt = Number(row?.last_updated_at);
    prices[asset.symbol] = {
      price_ngn: priceNgn,
      sending_fee_ngn: sendingFeeNgn,
      change_24h: Number.isFinite(change) ? change : null,
      provider_updated_at: Number.isFinite(providerUpdatedAt) ? providerUpdatedAt : null,
    };
  }
  const result = { prices, updated_at: new Date().toISOString() };
  cache.set(key, { data: result, expiresAt: Date.now() + CACHE_TTL_MS });
  return result;
}

function numPrice(v: unknown): number {
  if (typeof v==="number") return v;
  if (v===null || v===undefined || String(v).trim()==="") return NaN;
  const s=String(v).replace(/[,₦$\\s]/g,"").replace(/[^0-9.+-]/g,"");
  return s ? Number(s) : NaN;
}
function giftPercent(cost: number) {
  return cost<=3000 ? 30 : cost<=10000 ? 12 : cost<=50000 ? 8 : 4;
}
function retailCatalogue(node: any, action: string, rate: number): any {
  if (Array.isArray(node)) return node.map(x=>retailCatalogue(x,action,rate));
  if (!node || typeof node!=="object") return node;
  const out: Record<string,any>={};
  for (const [k,v] of Object.entries(node)) out[k]=retailCatalogue(v,action,rate);
  const gift=action==="gift_card_offers", game=action==="topup_offers";
  const stars=action==="telegram_stars", premium=action==="telegram_premium";
  if (!(gift||game||stars||premium)) return out;
  if (stars) {
    for (const k of ["price_per_star_ngn","price_per_star_usd","price_per_star","unit_price_usd"]) {
      const p=numPrice(node[k]);
      if (p>0 && Number.isFinite(p)) {
        // Return a neutral, customer-safe NGN price field. The raw supplier
        // unit-price fields are removed below and must never reach the client.
        const retailUnitNgn=Math.round(p*rate*1.12*1_000_000)/1_000_000;
        out.price_per_star_ngn=retailUnitNgn;
        out.retail_price_per_star_ngn=retailUnitNgn;
        break;
      }
    }
  }
  for (const k of ["price_usd","amount_usd","price"]) {
    const p=numPrice(node[k]);
    if (p>0 && Number.isFinite(p)) {
      const cost=p*rate, pct=gift?giftPercent(cost):(game?10:12);
      out.price_usd=Math.ceil(cost*(1+pct/100));
      break;
    }
  }
  for (const k of Object.keys(out)) {
    const compact=k.toLowerCase().replace(/[^a-z0-9]/g,"");
    // Remove supplier-facing USD unit-cost fields so the customer response
    // contains the converted retail NGN amount only.
    if (["price","amountusd","unitpriceusd","priceperstarusd","priceperstar","cost","rate"].includes(compact)
      || /^(supplier|provider|wholesale|api)(price|cost|rate|amount)/.test(compact)
      || /^(price|cost|rate|amount)(supplier|provider|wholesale|api)/.test(compact)
      || ["supplier","provider","wholesale","apicost","apiprice"].includes(compact)) delete out[k];
  }
  return out;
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

  // JWT gateway verification is disabled for the service-to-service rate call.
  // Regular catalogue requests still require a valid signed-in Supabase user.
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (action === "p2p_rate_internal") {
    if (!serviceKey || req.headers.get("apikey") !== serviceKey) {
      return json({ success: false, error: "Not authorized." }, 403);
    }
  } else {
    const supabaseUrl = Deno.env.get("SUPABASE_URL") || "";
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY") || "";
    const authorization = req.headers.get("Authorization") || "";
    if (!supabaseUrl || !anonKey || !authorization.startsWith("Bearer ")) {
      return json({ success: false, error: "Sign in to continue." }, 401);
    }
    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authorization } },
      auth: { persistSession: false, autoRefreshToken: false }
    });
    const { data: { user }, error: authError } = await userClient.auth.getUser();
    if (authError || !user) {
      return json({ success: false, error: "Session expired. Sign in again." }, 401);
    }
  }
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
      // Official grouped endpoint returns each gift-card brand with its
      // country/region subcategories and category_id values.
      path = "/gift-cards/brands?q=";
      cacheKey = "gift-card-brands";
      break;
    case "p2p_rate":
      // Public clients receive a neutral conversion multiplier only. The live supplier FX rate is server-only.
      return json({ success: true, action, data: { rate_ngn: 1, source: "Sparkle retail pricing" } });
    case "customer_pricing":
      // Legacy customer action retained without exposing the private conversion rate.
      return json({ success: true, action, data: { currency: "NGN" } });
    case "crypto_prices": {
      try {
        const data = await getCryptoPricesNgn();
        return json({ success: true, action, data });
      } catch (error) {
        console.error("Customer crypto pricing lookup failed", error);
        return json({ success: false, action, error: "Market pricing is temporarily unavailable." }, 502);
      }
    }
    case "p2p_rate_internal": {
      try {
        const rate = await getP2PBuyRate();
        return json({ success: true, action, data: rate });
      } catch (error) {
        console.error("Internal P2P rate lookup failed", error);
        return json({ success: false, action, error: "Pricing is temporarily unavailable." }, 502);
      }
    }
    case "balance":
      return json({ success: false, error: "Not found." }, 404);
    default:
      return json({ success: false, error: "Unsupported read-only catalogue action." }, 400);
  }

  try {
    let data = ["gift_cards", "gift_card_brands", "topup_categories", "topup_brands"].includes(action)
      ? await supplierGetAllPages(path, cacheKey)
      : await supplierGet(path, cacheKey);


    if (["gift_card_offers", "topup_offers", "telegram_stars", "telegram_premium"].includes(action)) {
      const fx = await getP2PBuyRate();
      data = retailCatalogue(data, action, Number(fx.rate_ngn));
    }
    return json({ success: true, action, data });
  } catch (error) {
    const typed = error as Error & { status?: number };
    const status = typed.status && typed.status >= 400 && typed.status < 500 ? typed.status : 502;
    return json({
      success: false,
      action,
      error: "The catalogue is temporarily unavailable. Please refresh and try again.",
    }, status);
  }
});
