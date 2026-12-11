import { createClient } from "npm:@supabase/supabase-js@2";

const API_BASE = "https://resell.codes/api/v1";
const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
  "Cache-Control": "no-store"
};

function reply(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: corsHeaders });
}
function str(value: unknown) { return String(value ?? "").trim(); }
function positive(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function numeric(value: unknown): number | null {
  if (value === null || value === undefined || String(value).trim() === "") return null;
  const n = Number(String(value).replace(/,/g, ""));
  return Number.isFinite(n) ? n : null;
}
function statusOf(value: unknown) {
  return str(value).toLowerCase().replace(/[\s-]+/g, "_");
}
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
  if (!payload || typeof payload !== "object") return [];
  const root = rootObject(payload);
  for (const candidate of [root.offers, root.cards, root.data, payload.offers, payload.data]) {
    if (Array.isArray(candidate)) return candidate;
    if (candidate && typeof candidate === "object" && Array.isArray(candidate.offers)) return candidate.offers;
  }
  return Array.isArray(payload) ? payload : [];
}
function giftPercent(costNgn: number) {
  return costNgn <= 3000 ? 30 : costNgn <= 10000 ? 12 : costNgn <= 50000 ? 8 : 4;
}
function retailAmount(costNgn: number, type: "gift_card" | "topup") {
  const percent = type === "gift_card" ? giftPercent(costNgn) : 10;
  const amount = Math.ceil(costNgn * (1 + percent / 100));
  if (!Number.isSafeInteger(amount) || amount < 1) throw new Error("The current retail price could not be calculated.");
  return amount;
}
function validId(value: unknown) {
  const id = str(value);
  return /^[A-Za-z0-9_-]{1,100}$/.test(id) ? id : "";
}
async function supplierRequest(path: string, apiKey: string, method = "GET", body?: unknown) {
  const response = await fetch(new URL(path.replace(/^\/+/, ""), API_BASE + "/"), {
    method,
    headers: {
      Authorization: "Bearer " + apiKey,
      Accept: "application/json",
      ...(body === undefined ? {} : { "Content-Type": "application/json" })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(method === "POST" ? 45000 : 15000)
  });
  const raw = await response.text();
  let data: any;
  try { data = raw ? JSON.parse(raw) : {}; } catch {
    throw new Error("The supplier returned an unreadable response.");
  }
  return { response, data };
}
async function getBybitRate(url: string, serviceKey: string) {
  const response = await fetch(url + "/functions/v1/resellcodes-catalog", {
    method: "POST",
    headers: { apikey: serviceKey, "Content-Type": "application/json" },
    body: JSON.stringify({ action: "p2p_rate_internal" }),
    signal: AbortSignal.timeout(12000)
  });
  const result = await response.json().catch(() => null);
  const rate = Number(result?.data?.rate_ngn);
  if (!response.ok || result?.success !== true || !Number.isFinite(rate) || rate <= 0) {
    throw new Error("Live pricing is temporarily unavailable. No purchase was made.");
  }
  return rate;
}
async function getCurrentQuote(type: "gift_card" | "topup", categoryId: string, productId: string,
  quantity: number, apiKey: string, url: string, serviceKey: string) {
  const path = type === "gift_card"
    ? "/gift-cards/categories/" + encodeURIComponent(categoryId) + "/cards"
    : "/top-ups/categories/" + encodeURIComponent(categoryId) + "/offers";
  const [catalogueResult, rate] = await Promise.all([
    supplierRequest(path, apiKey),
    getBybitRate(url, serviceKey)
  ]);
  if (!catalogueResult.response.ok) throw new Error("The supplier catalogue is temporarily unavailable. Refresh and try again.");
  const root = rootObject(catalogueResult.data);
  const offers = listFrom(catalogueResult.data);
  const product = offers.find((row: any) => str(row.card_id || row.offer_id || row.id || row.sku) === productId);
  if (!product) throw new Error("This option is no longer available. Refresh the catalogue.");
  const offerStatus = statusOf(product.status || product.availability || product.state);
  if (["disabled", "inactive", "removed", "archived", "unavailable", "sold_out", "out_of_stock"].includes(offerStatus)) {
    throw new Error("This option is currently unavailable.");
  }
  const usd = positive(product.price_usd || product.price || product.amount_usd);
  if (!usd) throw new Error("A current supplier price is not available for this option.");

  if (type === "gift_card") {
    const min = Math.max(1, Math.floor(numeric(product.min_quantity) ?? 1));
    const max = Math.min(100, Math.floor(numeric(product.max_quantity) ?? 100));
    const stock = numeric(product.stock ?? product.available_stock ?? product.quantity_available);
    if (!Number.isInteger(quantity) || quantity < min || quantity > max) {
      throw new Error("Choose a quantity between " + min + " and " + max + " cards.");
    }
    if (stock !== null && (stock <= 0 || stock < quantity)) throw new Error("There is not enough stock for that quantity. Refresh and choose again.");
  } else if (quantity !== 1) {
    throw new Error("Game and app top-ups are ordered one at a time.");
  }

  const supplierCostNgn = usd * rate;
  const unitAmountNgn = retailAmount(supplierCostNgn, type);
  const amountNgn = type === "gift_card" ? unitAmountNgn * quantity : unitAmountNgn;
  if (!Number.isSafeInteger(amountNgn) || amountNgn < 1) throw new Error("The final price could not be calculated.");
  return {
    amountNgn,
    unitAmountNgn,
    productName: str(product.name || product.title || product.label || product.card_id || product.offer_id),
    fields: Array.isArray(root.fields) ? root.fields : (Array.isArray(catalogueResult.data?.fields) ? catalogueResult.data.fields : [])
  };
}
function validateTopupFields(definitions: any[], supplied: unknown) {
  if (!supplied || typeof supplied !== "object" || Array.isArray(supplied)) {
    throw new Error("Enter the required player or account details.");
  }
  const values = supplied as Record<string, unknown>;
  const allowed = new Set(definitions.map((field: any) => str(field.key)).filter(Boolean));
  for (const key of Object.keys(values)) {
    if (!allowed.has(key)) throw new Error("An account detail is not recognised. Refresh this top-up and try again.");
  }
  const clean: Record<string, string> = {};
  for (const field of definitions) {
    const key = str(field.key);
    if (!key) continue;
    const value = str(values[key]);
    if (field.required !== false && !value) {
      throw new Error("Enter " + str(field.label || key) + ".");
    }
    if (value.length > 255 || /[\u0000-\u001f]/.test(value)) {
      throw new Error("Check " + str(field.label || key) + " and enter a valid value.");
    }
    if (value) clean[key] = value;
  }
  return clean;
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
    : { ok: false, error: str(result?.error || result?.message) || "Transaction PIN verification failed." };
}
async function walletAction(admin: any, action: string, userId: string, reference: string, amount: number,
  service: string, phone: string, metadata: any) {
  const result = await admin.rpc("sparkle_digital_wallet_action", {
    p_user_id: userId, p_action: action, p_reference: reference, p_amount: amount,
    p_service: service, p_phone: phone, p_metadata: metadata
  });
  return !result.error && result.data?.success === true;
}
async function savePrivateOrder(admin: any, row: Record<string, unknown>) {
  const result = await admin.schema("private").from("resellcodes_order_secrets")
    .upsert({ ...row, updated_at: new Date().toISOString() }, { onConflict: "reference" });
  return !result.error;
}
async function getSupplierOrder(apiKey: string, orderNumber: string) {
  const result = await supplierRequest("/orders/" + encodeURIComponent(orderNumber), apiKey);
  if (!result.response.ok) throw new Error("Supplier order status is temporarily unavailable.");
  return rootObject(result.data);
}
function safeCodes(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => str(item)).filter((item) => item.length > 0 && item.length <= 500).slice(0, 100);
}
function stableFields(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "{}";
  const record = value as Record<string, unknown>;
  return JSON.stringify(Object.keys(record).sort().map((key) => [key, str(record[key])]));
}

async function recoverRecentSupplierOrder(admin: any, tx: any, reference: string, apiKey: string) {
  const meta = tx.metadata && typeof tx.metadata === "object" ? tx.metadata : {};
  const type = str(meta.digital_type);
  const categoryId = str(meta.category_id);
  const productId = str(meta.product_id);
  const quantity = Number(meta.quantity || 1);
  const createdAt = Date.parse(String(tx.created_at || ""));
  if (!["gift_card", "topup"].includes(type) || !categoryId || !productId ||
      !Number.isInteger(quantity) || quantity < 1 || !Number.isFinite(createdAt)) return "";

  // Do not assign an anonymous supplier order to a transaction when another
  // Sparkle pending order has the same catalogue selection in the same window.
  const from = new Date(createdAt - 5 * 60 * 1000).toISOString();
  const to = new Date(createdAt + 5 * 60 * 1000).toISOString();
  const { data: nearby, error: nearbyError } = await admin.from("wallet_transactions")
    .select("reference,metadata,created_at")
    .eq("status", "pending").gte("created_at", from).lte("created_at", to).limit(100);
  if (nearbyError || !Array.isArray(nearby)) return "";
  const sameSelection = nearby.filter((row: any) => {
    if (str(row.reference) === reference) return false;
    const other = row.metadata && typeof row.metadata === "object" ? row.metadata : {};
    return str(other.digital_type) === type &&
      str(other.category_id) === categoryId &&
      str(other.product_id) === productId &&
      Number(other.quantity || 1) === quantity &&
      stableFields(other.account_fields) === stableFields(meta.account_fields);
  });
  if (sameSelection.length) return "";

  let orders: any[];
  try {
    const result = await supplierRequest("/orders?limit=100", apiKey);
    if (!result.response.ok) return "";
    orders = listFrom(result.data);
  } catch {
    return "";
  }
  const expectedType = type === "gift_card" ? "gift_card" : "game_topup";
  const candidates = orders.filter((order: any) => {
    const orderTime = Date.parse(String(order.created_at || ""));
    if (!Number.isFinite(orderTime) || Math.abs(orderTime - createdAt) > 5 * 60 * 1000) return false;
    if (str(order.type).toLowerCase() !== expectedType) return false;
    if (order.channel && str(order.channel).toLowerCase() !== "api") return false;
    if (str(order.category_id) !== categoryId) return false;
    const supplierProductId = str(order.card_id || order.offer_id || "");
    if (supplierProductId !== productId || Number(order.quantity || 1) !== quantity) return false;
    if (type === "topup" && stableFields(order.fields) !== stableFields(meta.account_fields)) return false;
    return !!str(order.number || order.order_number || order.id);
  });
  if (candidates.length !== 1) return "";
  return str(candidates[0].number || candidates[0].order_number || candidates[0].id);
}

async function checkOrder(admin: any, userId: string, reference: string, apiKey: string) {
  const { data: tx, error } = await admin.from("wallet_transactions")
    .select("reference,user_id,amount,status,service,metadata,created_at")
    .eq("user_id", userId).eq("reference", reference).maybeSingle();
  if (error) return reply({ success: false, status: "pending", reference, error: "Sparkle could not read this order yet." }, 503);
  if (!tx) return reply({ success: false, status: "not_found", reference, error: "This order was not found." }, 404);

  const txStatus = statusOf(tx.status);
  const { data: secret } = await admin.schema("private").from("resellcodes_order_secrets")
    .select("order_type,supplier_order_number,supplier_status,delivered_codes")
    .eq("reference", reference).eq("user_id", userId).maybeSingle();
  let orderNumber = str(secret?.supplier_order_number);
  if (!orderNumber && txStatus === "pending") {
    const recoveredNumber = await recoverRecentSupplierOrder(admin, tx, reference, apiKey);
    if (recoveredNumber) {
      const saved = await savePrivateOrder(admin, {
        reference, user_id: userId,
        order_type: str(secret?.order_type) || str((tx.metadata || {}).digital_type) || "gift_card",
        supplier_order_number: recoveredNumber,
        supplier_status: "recovered",
        delivered_codes: safeCodes(secret?.delivered_codes)
      });
      if (saved) orderNumber = recoveredNumber;
    }
  }
  if (!orderNumber) {
    if (["successful", "success", "completed"].includes(txStatus)) {
      return reply({ success: true, status: "successful", reference, amountNgn: Number(tx.amount), codes: safeCodes(secret?.delivered_codes) });
    }
    if (["failed", "refunded"].includes(txStatus)) {
      return reply({ success: false, status: "refunded", reference, amountNgn: Number(tx.amount), error: "The order charge has been returned to your Sparkle wallet." });
    }
    return reply({ success: false, status: "pending", reference, error: "Sparkle is still checking the supplier response. Do not submit this order again." }, 202);
  }

  let order: any;
  try { order = await getSupplierOrder(apiKey, orderNumber); } catch {
    return reply({ success: false, status: "pending", reference, error: "The supplier has not returned a final status yet. Your funds remain reserved." }, 202);
  }
  const supplierStatus = statusOf(order.status);
  const amount = Number(tx.amount);
  const service = str(tx.service);
  const meta = tx.metadata && typeof tx.metadata === "object" ? tx.metadata : {};
  const phone = str(meta.account_reference || meta.telegram_username || "");
  const codes = safeCodes(order.codes ?? order.keys ?? secret?.delivered_codes);
  await savePrivateOrder(admin, {
    reference, user_id: userId, order_type: str(secret?.order_type) || str(meta.digital_type) || "gift_card",
    supplier_order_number: orderNumber, supplier_status: supplierStatus,
    delivered_codes: codes
  });

  if (["completed", "complete", "success", "successful"].includes(supplierStatus)) {
    if (!["successful", "success", "completed"].includes(txStatus)) {
      const settled = await walletAction(admin, "success", userId, reference, amount, service, phone,
        { ...meta, stage: "supplier_delivery_confirmed" });
      if (!settled) return reply({ success: false, status: "pending", reference, error: "Delivery is confirmed; Sparkle is reconciling the wallet. Do not retry." }, 202);
    }
    return reply({ success: true, status: "successful", reference, amountNgn: amount, codes });
  }
  if (["refund", "refunded"].includes(supplierStatus)) {
    if (!["failed", "refunded"].includes(txStatus)) {
      const refunded = await walletAction(admin, "failure", userId, reference, amount, service, phone,
        { ...meta, stage: "supplier_refund_confirmed" });
      if (!refunded) return reply({ success: false, status: "pending", reference, error: "The supplier returned the charge; Sparkle is reconciling your wallet refund." }, 202);
    }
    return reply({ success: false, status: "refunded", reference, amountNgn: amount, error: "The supplier returned the order charge. Your Sparkle wallet has been refunded." });
  }
  const message = supplierStatus === "failed"
    ? "The supplier reports that delivery failed, but the return of its charge is not yet confirmed. Your funds remain reserved while Sparkle checks."
    : "Your order is processing. Your funds remain reserved until the supplier confirms delivery.";
  return reply({ success: false, status: "pending", reference, error: message }, 202);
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
    return reply({ success: false, status: "not_started", error: "Digital purchase service is not configured." }, 503);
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
  const action = str(body.action || "quote").toLowerCase();
  const referenceRaw = str(body.reference || body.request_id).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 100);

  if (action === "check") {
    const reference = referenceRaw.startsWith("SPK-RSC-") ? referenceRaw : "SPK-RSC-" + referenceRaw;
    if (!/^SPK-RSC-[A-Za-z0-9_-]{8,100}$/.test(reference)) return reply({ success: false, status: "not_started", error: "Invalid order reference." }, 400);
    return await checkOrder(admin, user.id, reference, apiKey);
  }

  const type = str(body.type).toLowerCase() as "gift_card" | "topup";
  if (type !== "gift_card" && type !== "topup") return reply({ success: false, status: "not_started", error: "Choose Gift Card or Game & App Top Up." }, 400);
  const categoryId = validId(body.category_id);
  const productId = validId(type === "gift_card" ? body.card_id : body.offer_id);
  const quantity = type === "gift_card" ? Number(body.quantity) : 1;
  if (!categoryId || !productId || !Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
    return reply({ success: false, status: "not_started", error: "The selected option is invalid. Refresh and choose again." }, 400);
  }

  let quote: any;
  try {
    quote = await getCurrentQuote(type, categoryId, productId, quantity, apiKey, url, serviceKey);
  } catch (error) {
    return reply({ success: false, status: "not_started", error: error instanceof Error ? error.message : "The live price is unavailable." }, 502);
  }

  if (action === "quote") {
    return reply({ success: true, action: "quote", quote: {
      type, quantity, label: quote.productName || (type === "gift_card" ? "Gift card" : "Game top-up"),
      amountNgn: quote.amountNgn
    } });
  }
  if (action !== "purchase") return reply({ success: false, status: "not_started", error: "Unsupported digital purchase action." }, 400);

  const expectedAmount = Number(body.expected_amount_ngn);
  if (!Number.isSafeInteger(expectedAmount) || expectedAmount !== quote.amountNgn) {
    return reply({ success: false, status: "not_started", refresh_required: true, amount_ngn: quote.amountNgn,
      error: "The supplier price has changed. Sparkle refreshed the final price; review it again before paying. No money was deducted." }, 409);
  }
  const requestId = referenceRaw.startsWith("SPK-RSC-") ? referenceRaw : "SPK-RSC-" + referenceRaw;
  if (!/^SPK-RSC-[A-Za-z0-9_-]{8,100}$/.test(requestId)) {
    return reply({ success: false, status: "not_started", error: "A valid purchase reference is required." }, 400);
  }

  const { data: existing, error: existingError } = await admin.from("wallet_transactions")
    .select("reference,status,amount").eq("user_id", user.id).eq("reference", requestId).maybeSingle();
  if (existingError) return reply({ success: false, status: "not_started", error: "Sparkle could not verify this purchase reference." }, 503);
  if (existing) {
    const existingStatus = statusOf(existing.status);
    return reply({ success: false, status: ["failed", "refunded"].includes(existingStatus) ? "refunded" : "pending",
      reference: requestId, amountNgn: Number(existing.amount),
      error: "This purchase reference has already been used. Check its order status instead of submitting it again." }, 409);
  }

  let fields: Record<string, string> = {};
  let phone = "";
  if (type === "topup") {
    try {
      fields = validateTopupFields(quote.fields, body.fields);
      phone = Object.values(fields)[0] || "";
    } catch (error) {
      return reply({ success: false, status: "not_started", error: error instanceof Error ? error.message : "Check the required game account details." }, 400);
    }
  }

  const pin = str(body.pin);
  if (!/^\d{4}$/.test(pin)) return reply({ success: false, status: "not_started", error: "Enter your 4-digit transaction PIN." }, 400);
  const pinResult = await verifyPin(url, anon, auth, pin);
  if (!pinResult.ok) return reply({ success: false, status: "not_started", error: pinResult.error }, 400);

  const service = type === "gift_card" ? "Gift Card" : "Game & App Top Up";
  const metadata = {
    digital_type: type, category_id: categoryId, product_id: productId, product_name: quote.productName,
    quantity, account_reference: phone, ...(type === "topup" ? { account_fields: fields } : {}),
    quoted_amount_ngn: quote.amountNgn, currency: "NGN", stage: "wallet_reserved"
  };
  const reserve = await admin.rpc("sparkle_digital_wallet_action", {
    p_user_id: user.id, p_action: "reserve", p_reference: requestId, p_amount: quote.amountNgn,
    p_service: service, p_phone: phone, p_metadata: metadata
  });
  let reservation = reserve.data;
  if (reserve.error || !reservation?.success) {
    // A response can be lost after Postgres commits. Verify the same reference
    // before telling the customer no funds were reserved or allowing a retry.
    const lookup = await admin.from("wallet_transactions")
      .select("reference,user_id,amount,status,service")
      .eq("user_id", user.id).eq("reference", requestId).maybeSingle();
    if (lookup.error) {
      return reply({ success: false, status: "pending", reference: requestId,
        error: "Sparkle is checking the wallet reservation. Do not submit this order again yet." }, 202);
    }
    const found = lookup.data;
    if (found && found.service === service && Number(found.amount) === quote.amountNgn &&
        statusOf(found.status) === "pending") {
      reservation = { success: true, recovered: true };
    } else if (!found) {
      const errorText = str(reservation?.error) || "Wallet reservation failed. No supplier order was sent.";
      return reply({ success: false, status: "not_started", error: errorText },
        /insufficient/i.test(errorText) ? 402 : 400);
    } else {
      return reply({ success: false, status: "pending", reference: requestId,
        error: "Sparkle found an existing wallet transaction for this reference. Check its status before retrying." }, 409);
    }
  }
  if (reservation?.duplicate) return reply({ success: false, status: "pending", reference: requestId,
    error: "This request was already reserved. Check its order status before retrying." }, 409);

  const endpoint = type === "gift_card" ? "/gift-cards/order" : "/top-ups/order";
  const supplierBody = type === "gift_card"
    ? { category_id: categoryId, card_id: productId, quantity }
    : { category_id: categoryId, offer_id: productId, fields };
  let supplierResult: { response: Response; data: any };
  try {
    supplierResult = await supplierRequest(endpoint, apiKey, "POST", supplierBody);
  } catch {
    await walletAction(admin, "pending", user.id, requestId, quote.amountNgn, service, phone,
      { ...metadata, stage: "supplier_request_uncertain" });
    await savePrivateOrder(admin, { reference: requestId, user_id: user.id, order_type: type,
      supplier_order_number: null, supplier_status: "uncertain", delivered_codes: [] });
    return reply({ success: false, status: "pending", reference: requestId,
      error: "The supplier response is uncertain. Your funds remain reserved while Sparkle checks. Do not place another order." }, 202);
  }

  const supplierOrder = rootObject(supplierResult.data);
  const orderNumber = str(supplierOrder.number || supplierOrder.order_number || supplierOrder.order_id || supplierOrder.id);
  const supplierStatus = statusOf(supplierOrder.status);
  const immediateCodes = safeCodes(supplierOrder.codes || supplierOrder.keys);
  if (orderNumber) {
    const saved = await savePrivateOrder(admin, { reference: requestId, user_id: user.id,
      order_type: type, supplier_order_number: orderNumber, supplier_status: supplierStatus,
      delivered_codes: immediateCodes });
    if (!saved) {
      await walletAction(admin, "pending", user.id, requestId, quote.amountNgn, service, phone,
        { ...metadata, stage: "supplier_order_submitted_private_record_retry_required" });
      console.error("Private digital supplier order record could not be saved", { reference: requestId, orderNumber });
      return reply({ success: false, status: "pending", reference: requestId,
        error: "Your order was sent securely and is being reconciled. Do not submit it again." }, 202);
    }
  }

  if (["refund", "refunded"].includes(supplierStatus)) {
    const refunded = await walletAction(admin, "failure", user.id, requestId, quote.amountNgn, service, phone,
      { ...metadata, stage: "supplier_refund_confirmed" });
    return refunded
      ? reply({ success: false, status: "refunded", reference: requestId, amountNgn: quote.amountNgn,
          error: "The supplier returned the order charge. Your Sparkle wallet has been refunded." })
      : reply({ success: false, status: "pending", reference: requestId,
          error: "The supplier returned the charge. Sparkle is reconciling your wallet refund." }, 202);
  }

  if (!supplierResult.response.ok && !orderNumber && supplierResult.response.status >= 400 && supplierResult.response.status < 500) {
    const released = await walletAction(admin, "failure", user.id, requestId, quote.amountNgn, service, phone,
      { ...metadata, stage: "supplier_rejected_before_order" });
    return released
      ? reply({ success: false, status: "refunded", reference: requestId,
          error: "The supplier rejected this order. No supplier order was created and your Sparkle wallet reservation was returned." })
      : reply({ success: false, status: "pending", reference: requestId,
          error: "The supplier rejected this order. Sparkle is reconciling the wallet release." }, 202);
  }

  if (!orderNumber) {
    await walletAction(admin, "pending", user.id, requestId, quote.amountNgn, service, phone,
      { ...metadata, stage: "supplier_order_number_missing" });
    await savePrivateOrder(admin, { reference: requestId, user_id: user.id, order_type: type,
      supplier_order_number: null, supplier_status: "order_number_missing", delivered_codes: immediateCodes });
    return reply({ success: false, status: "pending", reference: requestId,
      error: "The supplier has not returned an order reference yet. Your funds remain reserved while Sparkle reconciles this order. Do not submit again." }, 202);
  }

  if (["completed", "complete", "success", "successful"].includes(supplierStatus)) {
    const settled = await walletAction(admin, "success", user.id, requestId, quote.amountNgn, service, phone,
      { ...metadata, stage: "supplier_delivery_confirmed" });
    return settled
      ? reply({ success: true, status: "successful", reference: requestId, amountNgn: quote.amountNgn, codes: immediateCodes })
      : reply({ success: false, status: "pending", reference: requestId,
          error: "The supplier confirms delivery; Sparkle is reconciling your wallet. Do not retry." }, 202);
  }

  await walletAction(admin, "pending", user.id, requestId, quote.amountNgn, service, phone,
    { ...metadata, stage: "supplier_order_submitted" });
  return reply({ success: false, status: "pending", reference: requestId, amountNgn: quote.amountNgn,
    error: "Your order has been accepted and is processing. Your funds remain reserved until the supplier confirms delivery." }, 202);
});