import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const PROVIDER_BASE = "https://api.gsubz.com";
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Content-Type": "application/json",
};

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

function reply(data: unknown, status = 200) {
  return new Response(JSON.stringify(hideSupplierBrand(data)), { status, headers: corsHeaders });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "GET") return reply({ error: "Method not allowed." }, 405);

  const apiKey = Deno.env.get("GSUBZ_API_KEY");
  if (!apiKey) return reply({ error: "The catalogue service is not configured." }, 503);

  try {
    const incoming = new URL(req.url);
    const rawPath = incoming.searchParams.get("path") || "";
    const requested = new URL(rawPath, PROVIDER_BASE);
    if (requested.origin !== PROVIDER_BASE ||
        !["/api/store/categories/", "/api/store/search/", "/api/store/product/"].includes(requested.pathname)) {
      return reply({ error: "This catalogue request is not supported." }, 403);
    }
    const response = await fetch(requested.toString(), {
      method: "GET",
      headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(25000),
    });
    const raw = await response.text();
    let data: unknown;
    try { data = raw ? JSON.parse(raw) : {}; }
    catch { return reply({ error: "The catalogue returned an unreadable response." }, 502); }
    return reply(data, response.status);
  } catch {
    return reply({ error: "The catalogue is temporarily unavailable." }, 502);
  }
});
