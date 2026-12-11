import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
};

function reply(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: corsHeaders });
}
function text(value: unknown) { return String(value ?? "").trim(); }
function positive(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function statusOf(value: unknown) { return text(value).toLowerCase().replace(/[\s-]+/g, "_"); }

function rootObject(payload: any): any {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return {};
  if (payload.order && typeof payload.order === "object") return payload.order;
  if (payload.data && typeof payload.data === "object" && !Array.isArray(payload.data)) {
    if (payload.data.order && typeof payload.data.order === "object") return payload.data.order;
    return payload.data;
  }
  return payload;
}

function listFrom(payload: any): any[] {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== "object") return [];
  const candidates = [payload.data, payload.offers, payload.plans, payload.items, payload.packages, payload.prices, payload.tiers];
  for (const candidate of candidates) {
    if (Array.isArray(candidate)) return candidate;
    if (candidate && typeof candidate === "object") {
      const nested = candidate.data || candidate.offers || candidate.plans || candidate.items;
      if (Array.isArray(nested)) return nested;
    }
  }
  return [];
}

async function supplierGet(path: string, apiKey: string) {
  const response = await fetch(new URL(path.replace(/^\/+/, ""), "https://resell.codes/api/v1/"), {
    method: "GET",
    headers: { Authorization: "Bearer " + apiKey, Accept: "application/json" },
    signal: AbortSignal.timeout(15000)
  });
  const raw = await response.text();
  let data: any;
  try { data = raw ? JSON.parse(raw) : {}; } catch {
    throw new Error("ReSellCodes returned an unreadable price response.");
  }
  if (!response.ok) {
    throw new Error(text(data?.message || data?.error?.message || data?.error) || "ReSellCodes price check failed.");
  }
  return data;
}

async function getP2PBuyRate(url: string, anon: string, serviceKey: string) {
  const response = await fetch(url + "/functions/v1/resellcodes-catalog", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + serviceKey,
      apikey: anon,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({ action: "p2p_rate" }),
    signal: AbortSignal.timeout(12000)
  });
  const result = await response.json().catch(() => null);
  const rate = Number(result?.data?.rate_ngn);
  if (!response.ok || result?.success !== true || !Number.isFinite(rate) || rate <= 0) {
    throw new Error("The live Bybit P2P rate is unavailable. No purchase was made.");
  }
  return rate;
}

async function getLiveQuote(type: string, quantity: number | null, months: number | null,
  apiKey: string, url: string, anon: string, serviceKey: string) {
  const [catalogue, rate] = await Promise.all([
    supplierGet(type === "stars" ? "/telegram/stars" : "/telegram/premium", apiKey),
    getP2PBuyRate(url, anon, serviceKey)
  ]);
  const root = rootObject(catalogue);
  let priceUsd: number | null = null;
  let label = "";

  if (type === "stars") {
    const rows = listFrom(catalogue);
    const unit = positive(root.price_per_star_usd || root.price_per_star || root.unit_price_usd) ||
      positive(rows[0]?.price_per_star_usd || rows[0]?.price_per_star || rows[0]?.unit_price_usd);
    if (unit) {
      const minRaw = Number(root.min_amount || root.min_quantity || root.minimum_quantity || 50);
      const maxRaw = Number(root.max_amount || root.max_quantity || root.maximum_quantity || 10000);
      const min = Number.isFinite(minRaw) ? Math.max(50, Math.ceil(minRaw)) : 50;
      const max = Number.isFinite(maxRaw) ? Math.min(10000, Math.floor(maxRaw)) : 10000;
      if (!Number.isInteger(quantity) || (quantity as number) < min || (quantity as number) > max) {
        throw new Error("Choose between " + min.toLocaleString("en-NG") + " and " + max.toLocaleString("en-NG") + " Stars.");
      }
      priceUsd = unit * (quantity as number);
    } else {
      const tier = rows.find((item) => Number(item.quantity || item.stars || item.amount) === quantity);
      priceUsd = positive(tier?.price_usd || tier?.price || tier?.amount_usd);
      if (!priceUsd || !Number.isInteger(quantity)) throw new Error("No current price is available for that Stars quantity.");
    }
    label = (quantity as number).toLocaleString("en-NG") + " Telegram Stars";
  } else {
    if (![3, 6, 12].includes(months as number)) throw new Error("Choose a 3, 6 or 12-month Premium plan.");
    const rows = listFrom(catalogue);
    let plan = rows.find((item) => Number(item.months || item.duration_months || item.period_months || item.term) === months);
    if (!plan) {
      plan = rows.find((item) => {
        const match = text(item.name || item.title || item.label || item.id).match(/\b(3|6|12)\s*(?:months?|mo)\b/i);
        return match && Number(match[1]) === months;
      });
    }
    const planMap = root.plans && typeof root.plans === "object" ? root.plans : {};
    if (!plan) {
      const rawPlan = planMap[String(months)] || planMap[String(months) + "_months"] ||
        root[String(months)] || root[String(months) + "_months"] || root["months_" + String(months)];
      if (rawPlan && typeof rawPlan === "object") plan = rawPlan;
      else if (rawPlan != null) plan = { price_usd: rawPlan };
    }
    priceUsd = positive(plan?.price_usd || plan?.price || plan?.amount_usd);
    if (!priceUsd) throw new Error("No current price is available for that Telegram Premium plan.");
    label = String(months) + " Months Telegram Premium";
  }

  const amountNgn = Math.ceil((priceUsd as number) * rate);
  if (!Number.isSafeInteger(amountNgn) || amountNgn < 1) throw new Error("The Telegram price could not be calculated.");
  return { type, quantity, months, label, priceUsd, rateNgn: rate, amountNgn };
}

async function verifyPin(url: string, anon: string, auth: string, pin: string) {
  const response = await fetch(url + "/functions/v1/sparkle-transaction-pin", {
    method: "POST",
    headers: { Authorization: auth, apikey: anon, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "verify", pin }),
    signal: AbortSignal.timeout(15000)
  });
  const result = await response.json().catch(() => null);
  return response.ok && result?.success === true
    ? { ok: true, error: "" }
    : { ok: false, error: text(result?.error || result?.message) || "Transaction PIN verification failed." };
}

async function walletAction(admin: any, action: string, userId: string, reference: string, amount: number,
  service: string, username: string, metadata: any) {
  const result = await admin.rpc("sparkle_airtime_wallet_action", {
    p_user_id: userId,
    p_action: action,
    p_reference: reference,
    p_amount: amount,
    p_service: service,
    p_phone: "@" + username,
    p_metadata: metadata
  });
  return !result.error && result.data?.success === true;
}

async function getSupplierOrder(apiKey: string, orderNumber: string) {
  const response = await fetch(new URL("orders/" + encodeURIComponent(orderNumber), "https://resell.codes/api/v1/"), {
    method: "GET",
    headers: { Authorization: "Bearer " + apiKey, Accept: "application/json" },
    signal: AbortSignal.timeout(15000)
  });
  const payload = await response.json().catch(() => null);
  if (!response.ok || !payload) throw new Error("Supplier order status is temporarily unavailable.");
  return rootObject(payload);
}

async function checkOrder(admin: any, userId: string, reference: string, apiKey: string) {
  const { data: tx, error } = await admin.from("wallet_transactions")
    .select("reference,user_id,amount,status,service,metadata")
    .eq("user_id", userId).eq("reference", reference).maybeSingle();
  if (error) return reply({ success: false, status: "pending", reference, error: "Sparkle could not read this Telegram order yet." }, 503);
  if (!tx) return reply({ success: false, status: "not_found", reference, error: "Telegram order was not found." }, 404);

  const txStatus = statusOf(tx.status);
  if (txStatus === "successful") return reply({ success: true, status: "successful", reference, amount: Number(tx.amount), service: tx.service });
  if (["refunded", "failed"].includes(txStatus)) return reply({ success: false, status: "refunded", reference, amount: Number(tx.amount), error: "This Telegram order has been refunded." });

  const meta = tx.metadata && typeof tx.metadata === "object" ? tx.metadata : {};
  const orderNumber = text(meta.telegram_supplier_order_number || meta.supplier_order_number || meta.order_number);
  const username = text(meta.telegram_username || meta.username).replace(/^@+/, "");
  if (!orderNumber) return reply({
    success: false, status: "pending", reference,
    error: "The supplier has not returned an order number yet. Your funds remain reserved while Sparkle reconciles this request. Do not submit it again."
  }, 202);

  let order: any;
  try { order = await getSupplierOrder(apiKey, orderNumber); } catch {
    return reply({ success: false, status: "pending", reference, supplier_order_number: orderNumber,
      error: "Telegram delivery status is not available yet. Your funds remain reserved while we check again." }, 202);
  }

  const supplierStatus = statusOf(order.status);
  const service = text(tx.service);
  const reserveAmount = Number(tx.amount);
  const latestMeta = { ...meta, telegram_last_supplier_check: order, telegram_supplier_status: supplierStatus };

  if (["completed", "complete", "success", "successful"].includes(supplierStatus)) {
    const chargedUsd = positive(order.charged_usd);
    const fx = positive(meta.telegram_rate_ngn);
    const finalAmount = chargedUsd && fx ? Math.ceil(chargedUsd * fx) : reserveAmount;
    const settled = await walletAction(admin, "success", userId, reference, finalAmount, service, username, latestMeta);
    if (!settled) return reply({ success: false, status: "pending", reference, supplier_order_number: orderNumber,
      error: "Telegram confirms delivery, but Sparkle is still reconciling the wallet. Do not retry." }, 202);
    return reply({ success: true, status: "successful", reference, supplier_order_number: orderNumber,
      amount: finalAmount, message: "Telegram delivery was confirmed." });
  }

  if (["refund", "refunded"].includes(supplierStatus)) {
    const refunded = await walletAction(admin, "failure", userId, reference, reserveAmount, service, username,
      { ...latestMeta, stage: "supplier_refund_confirmed" });
    if (!refunded) return reply({ success: false, status: "pending", reference, supplier_order_number: orderNumber,
      error: "The supplier confirmed a refund, but Sparkle is reconciling your wallet reversal. Do not retry." }, 202);
    return reply({ success: false, status: "refunded", reference, supplier_order_number: orderNumber,
      amount: reserveAmount, error: "The supplier returned the order charge. Your Sparkle wallet has been refunded." });
  }

  await walletAction(admin, "pending", userId, reference, reserveAmount, service, username, latestMeta);
  const message = supplierStatus === "failed"
    ? "The supplier reports a failure, but the supplier refund is not yet confirmed. Your funds remain reserved while Sparkle checks."
    : "Your Telegram order is still processing. Your funds remain reserved until the supplier completes delivery.";
  return reply({ success: false, status: "pending", reference, supplier_order_number: orderNumber,
    supplier_status: supplierStatus || "unknown", error: message }, 202);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return reply({ success: false, status: "not_started", error: "Method not allowed." }, 405);

  const auth = req.headers.get("Authorization") || "";
  if (!auth.startsWith("Bearer ")) return reply({ success: false, status: "not_started", error: "Sign in to continue." }, 401);

  const url = Deno.env.get("SUPABASE_URL") || "";
  const anon = Deno.env.get("SUPABASE_ANON_KEY") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  const apiKey = Deno.env.get("RESELLCODES_API_KEY") || "";
  if (!url || !anon || !serviceKey || !apiKey) {
    return reply({ success: false, status: "not_started", error: "Telegram purchase service is not configured." }, 503);
  }

  const userClient = createClient(url, anon, {
    global: { headers: { Authorization: auth } },
    auth: { persistSession: false, autoRefreshToken: false }
  });
  const { data: { user }, error: authError } = await userClient.auth.getUser();
  if (authError || !user) return reply({ success: false, status: "not_started", error: "Session expired. Sign in again." }, 401);

  let body: any;
  try { body = await req.json(); } catch {
    return reply({ success: false, status: "not_started", error: "Invalid request." }, 400);
  }
  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const action = text(body.action || "quote").toLowerCase();

  if (action === "check") {
    const id = text(body.reference).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 100);
    const reference = id.startsWith("SPK-TG-") ? id : "SPK-TG-" + id;
    if (!/^SPK-TG-[A-Za-z0-9_-]{8,100}$/.test(reference)) return reply({ success: false, status: "not_started", error: "Invalid Telegram order reference." }, 400);
    return await checkOrder(admin, user.id, reference, apiKey);
  }

  const type = text(body.type).toLowerCase();
  if (type !== "stars" && type !== "premium") return reply({ success: false, status: "not_started", error: "Choose Telegram Stars or Telegram Premium." }, 400);
  const username = text(body.telegram_username || body.username).replace(/^@+/, "");
  if (!/^[A-Za-z0-9_]{5,32}$/.test(username)) return reply({ success: false, status: "not_started", error: "Enter a valid public Telegram username." }, 400);
  const quantity = type === "stars" ? Number(body.quantity) : null;
  const months = type === "premium" ? Number(body.months) : null;
  if (type === "stars" && (!Number.isInteger(quantity) || quantity < 50 || quantity > 10000)) {
    return reply({ success: false, status: "not_started", error: "Telegram Stars quantity must be between 50 and 10,000." }, 400);
  }
  if (type === "premium" && ![3, 6, 12].includes(months)) return reply({ success: false, status: "not_started", error: "Choose a 3, 6 or 12-month Premium plan." }, 400);

  if (action === "quote") {
    try {
      const quote = await getLiveQuote(type, quantity, months, apiKey, url, anon, serviceKey);
      return reply({ success: true, action: "quote", quote });
    } catch (error) {
      return reply({ success: false, status: "not_started", error: error instanceof Error ? error.message : "Telegram price is unavailable." }, 502);
    }
  }
  if (action !== "purchase") return reply({ success: false, status: "not_started", error: "Unsupported Telegram action." }, 400);

  const pin = text(body.pin);
  if (!/^\d{4}$/.test(pin)) return reply({ success: false, status: "not_started", error: "Enter your 4-digit transaction PIN." }, 400);
  const requestId = text(body.request_id || body.requestID || body.reference).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
  if (requestId.length < 8) return reply({ success: false, status: "not_started", error: "A valid purchase reference is required." }, 400);
  const reference = requestId.startsWith("SPK-TG-") ? requestId : "SPK-TG-" + requestId;

  const { data: existing } = await admin.from("wallet_transactions")
    .select("reference,user_id,amount,status,service")
    .eq("user_id", user.id).eq("reference", reference).maybeSingle();
  if (existing) {
    const savedStatus = statusOf(existing.status);
    return reply({ success: savedStatus === "successful", status: ["refunded", "failed"].includes(savedStatus) ? "refunded" : (savedStatus === "successful" ? "successful" : "pending"),
      reference, amount: Number(existing.amount), error: "This Telegram request has already been started. Check its status instead of ordering again." }, 409);
  }

  const pinResult = await verifyPin(url, anon, auth, pin);
  if (!pinResult.ok) return reply({ success: false, status: "not_started", error: pinResult.error }, 400);

  let quote: any;
  try { quote = await getLiveQuote(type, quantity, months, apiKey, url, anon, serviceKey); } catch (error) {
    return reply({ success: false, status: "not_started", error: error instanceof Error ? error.message : "Live Telegram pricing is unavailable." }, 502);
  }

  const expectedAmount = Number(body.expected_amount_ngn);
  if (!Number.isSafeInteger(expectedAmount) || expectedAmount !== quote.amountNgn) {
    return reply({ success: false, status: "not_started", refresh_required: true, amount_ngn: quote.amountNgn,
      error: "The Telegram price changed. Refresh the price and review your order again. No money was deducted." }, 409);
  }

  const service = type === "stars" ? "Telegram Stars" : "Telegram Premium";
  const metadata = {
    provider: "ReSellCodes",
    telegram_type: type,
    telegram_username: username,
    telegram_quantity: quantity,
    telegram_months: months,
    telegram_product: quote.label,
    telegram_supplier_price_usd: quote.priceUsd,
    telegram_rate_ngn: quote.rateNgn,
    telegram_quoted_amount_ngn: quote.amountNgn,
    currency: "NGN",
    stage: "wallet_reserved"
  };

  const reserve = await admin.rpc("sparkle_airtime_wallet_action", {
    p_user_id: user.id, p_action: "reserve", p_reference: reference, p_amount: quote.amountNgn,
    p_service: service, p_phone: "@" + username, p_metadata: metadata
  });
  if (reserve.error) return reply({ success: false, status: "not_started", error: "Wallet reservation failed. No Telegram order was sent." }, 500);
  if (!reserve.data?.success) return reply({ success: false, status: "not_started", error: reserve.data?.error || "Wallet reservation failed." },
    /insufficient/i.test(text(reserve.data?.error)) ? 402 : 400);
  if (reserve.data?.duplicate) return reply({ success: false, status: "pending", reference, error: "This Telegram reference was already processed. Check its status before retrying." }, 409);

  const orderPath = type === "stars" ? "/telegram/stars/buy" : "/telegram/premium/buy";
  const orderBody = type === "stars" ? { telegram_username: username, quantity } : { telegram_username: username, months };
  let supplierResponse: Response;
  let supplierData: any;
  try {
    supplierResponse = await fetch(new URL(orderPath.replace(/^\/+/, ""), "https://resell.codes/api/v1/"), {
      method: "POST",
      headers: { Authorization: "Bearer " + apiKey, Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify(orderBody),
      signal: AbortSignal.timeout(45000)
    });
    supplierData = await supplierResponse.json().catch(() => ({}));
  } catch {
    await walletAction(admin, "pending", user.id, reference, quote.amountNgn, service, username,
      { ...metadata, stage: "supplier_request_uncertain", supplier_response_uncertain: true });
    return reply({ success: false, status: "pending", reference,
      error: "The supplier response is uncertain. Your funds remain reserved while Sparkle checks the order. Do not submit it again." }, 202);
  }

  const supplierOrder = rootObject(supplierData);
  const orderNumber = text(supplierOrder.number || supplierOrder.order_number || supplierOrder.id);
  const supplierStatus = statusOf(supplierOrder.status);
  const savedMeta = { ...metadata, stage: "supplier_order_submitted", telegram_supplier_order_number: orderNumber || null,
    telegram_supplier_status: supplierStatus || "unknown", telegram_supplier_order: supplierOrder, telegram_supplier_http_status: supplierResponse.status };

  if (!supplierResponse.ok && supplierResponse.status >= 400 && supplierResponse.status < 500 && !orderNumber) {
    const refunded = await walletAction(admin, "failure", user.id, reference, quote.amountNgn, service, username,
      { ...savedMeta, stage: "supplier_rejected_refunded" });
    if (!refunded) return reply({ success: false, status: "pending", reference,
      error: "The supplier rejected the order, but Sparkle is reconciling your wallet reversal. Do not retry." }, 202);
    const providerMessage = text(supplierData?.error?.message || supplierData?.message || supplierData?.error);
    return reply({ success: false, status: "refunded", reference, amount: quote.amountNgn,
      error: providerMessage || "The supplier rejected this Telegram order. Your wallet has been refunded." });
  }

  if (!supplierResponse.ok && !orderNumber) {
    await walletAction(admin, "pending", user.id, reference, quote.amountNgn, service, username,
      { ...savedMeta, stage: "supplier_server_error_uncertain" });
    return reply({ success: false, status: "pending", reference,
      error: "The supplier has not confirmed whether it accepted this order. Your funds remain reserved; do not retry." }, 202);
  }

  if (!orderNumber) {
    await walletAction(admin, "pending", user.id, reference, quote.amountNgn, service, username,
      { ...savedMeta, stage: "supplier_order_number_missing" });
    return reply({ success: false, status: "pending", reference,
      error: "The supplier did not return an order number. Your funds remain reserved while Sparkle reconciles this request. Do not retry." }, 202);
  }

  if (["refund", "refunded"].includes(supplierStatus)) {
    const refunded = await walletAction(admin, "failure", user.id, reference, quote.amountNgn, service, username,
      { ...savedMeta, stage: "supplier_refund_confirmed" });
    if (!refunded) return reply({ success: false, status: "pending", reference, supplier_order_number: orderNumber,
      error: "The supplier confirmed a refund, but Sparkle is reconciling your wallet reversal. Do not retry." }, 202);
    return reply({ success: false, status: "refunded", reference, supplier_order_number: orderNumber, amount: quote.amountNgn,
      error: "The supplier refunded this Telegram order. Your Sparkle wallet has been refunded." });
  }

  if (["completed", "complete", "success", "successful"].includes(supplierStatus)) {
    const chargedUsd = positive(supplierOrder.charged_usd);
    const finalAmount = chargedUsd ? Math.ceil(chargedUsd * quote.rateNgn) : quote.amountNgn;
    const settled = await walletAction(admin, "success", user.id, reference, finalAmount, service, username,
      { ...savedMeta, stage: "supplier_delivery_confirmed" });
    if (!settled) return reply({ success: false, status: "pending", reference, supplier_order_number: orderNumber,
      error: "The supplier confirms delivery, but Sparkle is reconciling your wallet transaction. Do not retry." }, 202);
    return reply({ success: true, status: "successful", reference, supplier_order_number: orderNumber, amount: finalAmount,
      message: "Telegram delivery was confirmed." });
  }

  await walletAction(admin, "pending", user.id, reference, quote.amountNgn, service, username, savedMeta);
  return reply({ success: false, status: "pending", reference, supplier_order_number: orderNumber,
    supplier_status: supplierStatus || "unknown", amount: quote.amountNgn,
    message: "Your Telegram order was accepted. Delivery is processing; your funds remain reserved until the supplier confirms the final status." }, 202);
});