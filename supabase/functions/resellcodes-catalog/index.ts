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

  const response = await fetch(new URL(path, API_BASE), {
    method: "GET",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      Accept: "application/json",
    },
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });

  const raw = await response.text();
  let data: unknown;
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error("ReSellCodes returned an unreadable response.");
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
    case "balance":
      path = "/me";
      cacheKey = "balance";
      break;
    default:
      return json({ success: false, error: "Unsupported read-only catalogue action." }, 400);
  }

  try {
    const data = await supplierGet(path, cacheKey);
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
