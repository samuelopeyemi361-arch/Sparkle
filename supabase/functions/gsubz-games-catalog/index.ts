import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const GSUBZ_BASE = "https://api.gsubz.com";
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: corsHeaders });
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

  if (action === "list") {
    endpoint = new URL("/api/games/list/", GSUBZ_BASE);
  } else if (action === "products") {
    const gameID = String(body.gameID || "").trim();
    if (!/^\d{1,12}$/.test(gameID)) {
      return json({ status: "failed", error: "A valid game ID is required." }, 400);
    }
    endpoint = new URL("/api/games/products/", GSUBZ_BASE);
    endpoint.searchParams.set("gameID", gameID);
  } else {
    return json({ status: "failed", error: "Only read-only game catalogue actions are allowed." }, 403);
  }

  try {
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
    if (!upstream.ok) return json(data, upstream.status);
    return json(data);
  } catch {
    return json({ status: "failed", error: "GSubz catalogue is temporarily unavailable." }, 502);
  }
});
