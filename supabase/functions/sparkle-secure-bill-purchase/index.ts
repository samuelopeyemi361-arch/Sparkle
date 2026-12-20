import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};
const CABLE = new Set(["dstv", "gotv", "startimes"]);
const EDUCATION = new Set(["waec", "neco", "nabteb", "jamb"]);
const BASE = "https://api.gsubz.com";

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: cors });
}
function str(v: unknown) { return String(v ?? "").trim(); }
function statusOf(d: any) {
  return str(d?.status ?? d?.data?.status ?? d?.content?.status ?? d?.data?.content?.status ?? d?.data?.transaction_status ?? d?.transaction_status).toLowerCase().replace(/[\s-]+/g, "_");
}
function successStatus(s: string) { return ["successful", "success", "completed"].includes(s); }
function failureStatus(s: string) { return ["failed", "failure", "error", "rejected", "cancelled", "canceled", "refunded"].includes(s); }
function lookupNotFound(data: any, httpStatus?: number) {
  const code = str(data?.code ?? data?.data?.code ?? data?.content?.code ?? data?.data?.content?.code);
  const description = str(data?.description ?? data?.data?.description ?? data?.content?.description ?? data?.data?.content?.description).toUpperCase();
  return code === "404" || httpStatus === 404 || description.includes("CONTENT_NOT_FOUND");
}
function planCode(p: any) { return str(p?.value ?? p?.variation_code ?? p?.variationCode ?? p?.code ?? p?.id ?? p?.plan); }
function planPrice(p: any) { return Number(p?.api_price ?? p?.price ?? p?.amount ?? p?.selling_price ?? p?.sellingPrice); }
function planName(p: any) { return str(p?.displayName ?? p?.display_name ?? p?.name ?? p?.label ?? p?.title ?? p?.package_name ?? p?.packageName ?? p?.plan_name); }


function supplierBalanceInsufficient(data: any): boolean {
  const code = String(data?.code ?? data?.statusCode ?? data?.data?.code ?? data?.data?.statusCode
    ?? data?.content?.code ?? data?.data?.content?.code ?? "").trim().toUpperCase();
  const status = String(data?.status ?? data?.data?.status ?? data?.content?.status
    ?? data?.data?.content?.status ?? "").trim().toUpperCase().replace(/[\s-]+/g, "_");
  const details = [
    data?.description, data?.message, data?.api_response, data?.error, data?.detail, data?.raw,
    data?.data?.description, data?.data?.message, data?.data?.api_response, data?.data?.raw,
    data?.content?.description, data?.content?.message, data?.data?.content?.description
  ].map(x => String(x ?? "")).join(" ").toUpperCase();
  const codes = ["INSUFFICIENT_BALANCE", "INSUFFICIENT_FUNDS", "INSUFFICIENT_WALLET_BALANCE",
    "SUPPLIER_BALANCE_LOW", "LOW_BALANCE", "LOW_FUNDS"];
  return codes.includes(code) || codes.includes(status)
    || /INSUFFICIENT(?:[_\s-]*(?:SUPPLIER|WALLET))?[_\s-]*(?:BALANCE|FUNDS)|(?:BALANCE|FUNDS)[_\s-]*(?:IS[_\s-]*)?(?:INSUFFICIENT|TOO[_\s-]*LOW)|NOT[_\s-]*ENOUGH[_\s-]*(?:BALANCE|FUNDS)|LOW[_\s-]*(?:BALANCE|FUNDS)/.test(details)
    || (code === "402" && /(BALANCE|FUNDS)/.test(details));
}
async function notifySupplierBalanceLow(supplier: string, service: string, reference: string, reason: string) {
  const url = Deno.env.get("SUPABASE_URL") || "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
  if (!url || !serviceKey) {
    console.error("[sparkle-supplier-alert] missing internal credentials", { supplier, service, reference });
    return false;
  }
  try {
    const response = await fetch(url + "/functions/v1/sparkle-supplier-alert", {
      method: "POST",
      headers: { Authorization: "Bearer " + serviceKey, apikey: serviceKey, "Content-Type": "application/json" },
      body: JSON.stringify({ supplier, service, reference, reason }),
      signal: AbortSignal.timeout(10000),
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || result?.emailSent !== true) {
      console.error("[sparkle-supplier-alert] dispatch not confirmed", { supplier, service, reference, status: response.status, reason: String(result?.reason || result?.error || "email_not_confirmed").slice(0, 180) });
      return false;
    }
    return true;
  } catch (error) {
    console.error("[sparkle-supplier-alert] dispatch failed", { supplier, service, reference, error: error instanceof Error ? error.message.slice(0, 180) : "unknown" });
    return false;
  }
}
function supplierBalanceReason(data: any): string {
  return String(data?.description ?? data?.message ?? data?.api_response ?? data?.error ?? data?.raw
    ?? data?.data?.description ?? data?.data?.message ?? data?.data?.raw ?? "Supplier account has insufficient balance.")
    .replace(/[\r\n\t]+/g, " ").trim().slice(0, 450);
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ success: false, status: "not_started", error: "POST required" }, 405);

  const auth = req.headers.get("Authorization");
  if (!auth?.startsWith("Bearer ")) return reply({ success: false, status: "not_started", error: "Sign in required" }, 401);

  const url = Deno.env.get("SUPABASE_URL");
  const anon = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const gsubzKey = Deno.env.get("GSUBZ_API_KEY");
  if (!url || !anon || !serviceKey || !gsubzKey) return reply({ success: false, status: "not_started", error: "Secure purchase service is not configured." }, 503);

  const userClient = createClient(url, anon, { global: { headers: { Authorization: auth } }, auth: { persistSession: false } });
  const { data: { user }, error: authError } = await userClient.auth.getUser();
  if (authError || !user) return reply({ success: false, status: "not_started", error: "Session expired. Sign in again." }, 401);

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return reply({ success: false, status: "not_started", error: "Invalid request." }, 400); }

  const admin = createClient(url, serviceKey, { auth: { persistSession: false } });
  const action = str(body.action ?? "purchase").toLowerCase();

  // Pending Cable TV / Education orders can be reconciled without asking for
  // the PIN again or initiating a second supplier purchase.
  if (action === "check" || action === "check_order") {
    const suppliedReference = str(body.reference ?? body.requestID ?? body.requestId).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 100);
    const reference = suppliedReference.startsWith("SPK-BILL-") ? suppliedReference : `SPK-BILL-${suppliedReference}`;
    if (!/^SPK-BILL-[A-Za-z0-9_-]{8,100}$/.test(reference)) {
      return reply({ success: false, status: "not_started", error: "Invalid bill transaction reference." }, 400);
    }
    const { data: tx, error: txError } = await admin.from("wallet_transactions")
      .select("reference,user_id,amount,status,service,metadata")
      .eq("user_id", user.id).eq("reference", reference).maybeSingle();
    if (txError) return reply({ success: false, status: "pending", reference, error: "Sparkle could not read this transaction yet. No new charge was made." }, 503);
    if (!tx) return reply({ success: false, status: "not_started", reference, error: "Bill transaction not found." }, 404);
    if (tx.status === "successful") return reply({ success: true, status: "successful", reference, amount: Number(tx.amount) });
    if (tx.status === "refunded" || tx.status === "failed") return reply({ success: false, status: "refunded", reference, amount: Number(tx.amount), error: "This bill transaction is already closed. Check your wallet history for its final status." });

    const savedTransactionId = str(tx.metadata?.provider_response?.transactionID
      ?? tx.metadata?.provider_response?.data?.transactionID
      ?? tx.metadata?.provider_transaction_id);
    let checked: { response: Response; data: any } | null = null;
    try {
      const lookup = async (field: "requestID" | "transactionID", value: string) => {
        const form = new FormData();
        form.append("api", gsubzKey);
        form.append(field, value);
        const response = await fetch(`${BASE}/api/verify/`, {
          method: "POST",
          headers: { Authorization: `Bearer ${gsubzKey}`, Accept: "application/json" },
          body: form,
          signal: AbortSignal.timeout(45000),
        });
        const data = await response.json().catch(() => null);
        return { response, data };
      };
      checked = await lookup("requestID", reference);
      if (lookupNotFound(checked.data, checked.response.status) && savedTransactionId) {
        checked = await lookup("transactionID", savedTransactionId);
      }
    } catch {
      await admin.rpc("sparkle_airtime_wallet_action", {
        p_user_id: user.id, p_action: "pending", p_reference: reference,
        p_amount: Number(tx.amount), p_service: tx.service,
        p_metadata: { bill_verification_unavailable: true, stage: "provider_pending" },
      });
      return reply({ success: false, status: "pending", reference, error: "GSubz could not be reached. Your funds remain reserved; do not submit the bill again." }, 202);
    }

    const provider = checked?.data ?? {};
    const providerStatus = statusOf(provider);
    if (lookupNotFound(provider, checked?.response.status)) {
      await admin.rpc("sparkle_airtime_wallet_action", {
        p_user_id: user.id, p_action: "pending", p_reference: reference,
        p_amount: Number(tx.amount), p_service: tx.service,
        p_metadata: { provider_check: provider, verification_lookup_inconclusive: true, stage: "provider_pending" },
      });
      return reply({ success: false, status: "pending", reference, error: "GSubz could not find this requestID in its verification lookup. This is not proof of failure. Your funds remain reserved; do not retry." }, 202);
    }
    if (checked?.response.ok && successStatus(providerStatus)) {
      const settled = await admin.rpc("sparkle_airtime_wallet_action", {
        p_user_id: user.id, p_action: "success", p_reference: reference,
        p_amount: Number(tx.amount), p_service: tx.service,
        p_metadata: { bill_status_checked: true, provider_check: provider },
      });
      if (settled.error || settled.data?.success !== true) {
        return reply({ success: false, status: "pending", reference, error: "GSubz confirmed success, but Sparkle is still reconciling the wallet record. Do not retry." }, 202);
      }
      return reply({ success: true, status: "successful", reference, amount: Number(tx.amount), provider });
    }
    if (checked?.response.ok && failureStatus(providerStatus)) {
      const refunded = await admin.rpc("sparkle_airtime_wallet_action", {
        p_user_id: user.id, p_action: "failure", p_reference: reference,
        p_amount: Number(tx.amount), p_service: tx.service,
        p_metadata: { bill_status_checked: true, provider_check: provider, stage: "refunded" },
      });
      if (refunded.error || refunded.data?.success !== true) {
        return reply({ success: false, status: "pending", reference, error: "GSubz reports failure, but Sparkle is still reconciling the refund. Do not retry." }, 202);
      }
      return reply({ success: false, status: "refunded", reference, amount: Number(tx.amount), error: "GSubz confirmed the bill purchase failed. Your Sparkle wallet has been refunded." });
    }
    await admin.rpc("sparkle_airtime_wallet_action", {
      p_user_id: user.id, p_action: "pending", p_reference: reference,
      p_amount: Number(tx.amount), p_service: tx.service,
      p_metadata: { bill_status_checked: true, provider_check: provider, stage: "provider_pending" },
    });
    return reply({ success: false, status: "pending", reference, error: "GSubz has not confirmed success or failure. Your funds remain reserved; do not submit another bill payment." }, 202);
  }

  if (action !== "purchase") return reply({ success: false, status: "not_started", error: "Unsupported bill action." }, 400);

  const serviceID = str(body.serviceID ?? body.service).toLowerCase();
  const isCable = CABLE.has(serviceID);
  const isEducation = EDUCATION.has(serviceID);
  const isJamb = serviceID === "jamb";
  let phone = str(body.phone ?? body.phoneNumber);
  const biller = str(body.customerID ?? body.billersCode ?? body.smartcard ?? body.iuc ?? (CABLE.has(serviceID) ? phone : ""));
  const profileCode = isJamb ? str(body.profileCode ?? body.customerID).toUpperCase() : "";
  const selectedPlan = str(body.plan ?? body.variation_code ?? body.planValue);

  // Exam PIN delivery uses the phone number saved to the authenticated user's
  // Sparkle profile. Never trust a recipient phone supplied by the browser.
  if (isEducation) {
    const profileResult = await admin.from("profiles").select("phone").eq("id", user.id).maybeSingle();
    if (profileResult.error) return reply({ success: false, status: "not_started", error: "Could not verify your saved Sparkle phone number. No order was sent." }, 503);
    let savedPhone = str(profileResult.data?.phone).replace(/\D/g, "");
    if (savedPhone.startsWith("234") && savedPhone.length === 13) savedPhone = "0" + savedPhone.slice(3);
    phone = /^0\d{10}$/.test(savedPhone) ? savedPhone : "";
  }
  const requestId = str(body.requestID ?? body.requestId ?? body.reference).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
  const pin = str(body.pin);

  if (!isCable && !isEducation) return reply({ success: false, status: "not_started", error: "Unsupported cable or education service." }, 400);
  if (!requestId || requestId.length < 8) return reply({ success: false, status: "not_started", error: "A valid purchase reference is required." }, 400);
  if (isEducation && !/^0\d{10}$/.test(phone)) return reply({ success: false, status: "not_started", error: "A valid phone number is required for exam PIN delivery. Update your Sparkle profile and try again." }, 400);
  if (isJamb && !/^[A-Z0-9]{10}$/.test(profileCode)) return reply({ success: false, status: "not_started", error: "Enter the 10-character JAMB profile code." }, 400);
  if (!selectedPlan || selectedPlan.length > 200) return reply({ success: false, status: "not_started", error: "Select a valid plan." }, 400);
  if (isCable && (!biller || biller.length < 5 || biller.length > 40)) return reply({ success: false, status: "not_started", error: "Enter a valid smartcard/IUC number." }, 400);
  if (!/^\d{4}$/.test(pin)) return reply({ success: false, status: "not_started", error: "Enter your 4-digit transaction PIN." }, 400);

  // Verify the PIN server-side before any wallet or supplier action.
  let pinResponse: Response;
  try {
    pinResponse = await fetch(`${url}/functions/v1/sparkle-transaction-pin`, {
      method: "POST",
      headers: { Authorization: auth, apikey: anon, "Content-Type": "application/json" },
      body: JSON.stringify({ action: "verify", pin }),
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    return reply({ success: false, status: "not_started", error: "PIN verification is unavailable. No order was sent." }, 502);
  }
  const pinResult: any = await pinResponse.json().catch(() => null);
  if (!pinResponse.ok || pinResult?.success !== true) {
    return reply({ success: false, status: "not_started", error: pinResult?.error || pinResult?.message || "PIN verification failed. No order was sent." }, 400);
  }

  const reference = `SPK-BILL-${requestId}`;

  // Server-side catalogue check: never trust a price sent by the browser.
  let catalogue: any;
  try {
    const r = await fetch(`${BASE}/api/plans/?service=${encodeURIComponent(serviceID)}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(20000),
    });
    catalogue = await r.json();
    if (!r.ok) return reply({ success: false, status: "not_started", error: "Could not verify the current plan price. No money was deducted." }, 502);
  } catch {
    return reply({ success: false, status: "not_started", error: "Plan price verification is unavailable. No money was deducted." }, 502);
  }

  const candidates = [catalogue?.plans, catalogue?.data?.plans, catalogue?.data?.data?.plans, catalogue?.result?.plans, catalogue?.results?.plans, Array.isArray(catalogue?.data) ? catalogue.data : null, Array.isArray(catalogue?.result) ? catalogue.result : null, Array.isArray(catalogue?.results) ? catalogue.results : null, Array.isArray(catalogue) ? catalogue : null];
  const plans = candidates.find((x) => Array.isArray(x)) ?? [];
  const chosen = plans.find((p: any) => planCode(p) === selectedPlan || planName(p).toLowerCase() === selectedPlan.toLowerCase());
  const amount = chosen ? Math.round((planPrice(chosen) + Number.EPSILON) * 100) / 100 : NaN;
  const reviewedAmount = Number(body.amount);
  if (!Number.isFinite(reviewedAmount) || Math.round((reviewedAmount + Number.EPSILON) * 100) / 100 !== amount) {
    return reply({ success: false, status: "not_started", error: "The selected plan price does not match the live provider price. Refresh plans and review again. No money was deducted." }, 409);
  }
  if (!chosen || !Number.isFinite(amount) || amount < 1 || amount > 1000000 || !planName(chosen)) {
    return reply({ success: false, status: "not_started", error: "The selected plan or its current price could not be verified. No money was deducted." }, 409);
  }

  // Verify cable subscriber against provider before reserving money.
  if (isCable) {
    try {
      const verifyForm = new FormData();
      verifyForm.append("api", gsubzKey);
      verifyForm.append("serviceID", serviceID);
      verifyForm.append("billersCode", biller);
      const vr = await fetch(`${BASE}/api/verify-customer/`, {
        method: "POST",
        headers: { Authorization: `Bearer ${gsubzKey}`, Accept: "application/json" },
        body: verifyForm,
        signal: AbortSignal.timeout(20000),
      });
      const vd: any = await vr.json().catch(() => null);
      const vs = statusOf(vd);
      const content = vd?.content ?? vd?.data?.content ?? vd?.data ?? vd;
      const customerName = str(content?.customerName ?? content?.customer_name ?? content?.Customer_Name ?? content?.name);
      if (!vr.ok || !successStatus(vs) || !customerName) {
        return reply({ success: false, status: "not_started", error: str(vd?.api_response ?? vd?.description ?? vd?.message) || "Subscriber verification failed. No money was deducted." }, 422);
      }
    } catch {
      return reply({ success: false, status: "not_started", error: "Subscriber verification is unavailable. No money was deducted." }, 502);
    }
  }

  const reserve = await admin.rpc("sparkle_airtime_wallet_action", {
    p_user_id: user.id,
    p_action: "reserve",
    p_reference: reference,
    p_amount: amount,
    p_service: isCable ? "Cable TV" : "Education Pin",
    p_phone: phone,
    p_metadata: { provider: "GSubz", provider_service: serviceID, plan_code: selectedPlan, plan_name: planName(chosen), biller: isCable ? biller : null, currency: "NGN" },
  });
  if (reserve.error) return reply({ success: false, status: "not_started", error: "Wallet reservation failed. No provider order was sent." }, 500);
  if (!reserve.data?.success) return reply({ success: false, status: "not_started", error: reserve.data?.error || "Wallet reservation failed." }, /insufficient/i.test(str(reserve.data?.error)) ? 402 : 400);
  if (reserve.data?.duplicate) return reply({ success: false, status: reserve.data.status || "pending", reference, error: "This reference was already processed. Check transaction history before retrying." }, 409);

  const form = new FormData();
  form.append("serviceID", serviceID);
  if (isCable) {
    form.append("variation_code", selectedPlan);
    form.append("customerID", biller);
    form.append("billersCode", biller);
    form.append("phone", phone);
  } else {
    form.append("plan", selectedPlan);
    form.append("phone", phone);
    if (isJamb) {
      // GSubz's JAMB e-PIN order needs the profile code linked to this phone.
      form.append("customerID", profileCode);
      form.append("profileCode", profileCode);
    }
  }
  form.append("amount", "");
  form.append("api", gsubzKey);
  form.append("requestID", reference);

  let provider: any;
  let httpOK = false;
  try {
    const pr = await fetch(`${BASE}/api/pay/`, {
      method: "POST",
      headers: { Authorization: `Bearer ${gsubzKey}`, Accept: "application/json" },
      body: form,
      signal: AbortSignal.timeout(45000),
    });
    httpOK = pr.ok;
    provider = await pr.json().catch(async () => ({ raw: (await pr.text()).slice(0, 1000) }));
  } catch {
    await admin.rpc("sparkle_airtime_wallet_action", {
      p_user_id: user.id, p_action: "pending", p_reference: reference, p_amount: amount,
      p_service: isCable ? "Cable TV" : "Education Pin", p_phone: phone,
      p_metadata: { provider: "GSubz", provider_service: serviceID, plan_code: selectedPlan, provider_timeout: true },
    });
    return reply({ success: false, status: "pending", reference, amount, error: "Provider response is uncertain. Funds remain reserved while Sparkle checks the order. Do not retry yet." }, 202);
  }

  const providerStatus = statusOf(provider);
  if (supplierBalanceInsufficient(provider)) {
    await notifySupplierBalanceLow("GSubz", isCable ? "Cable TV" : "Education PIN", reference, supplierBalanceReason(provider));
    const released = await admin.rpc("sparkle_airtime_wallet_action", {
      p_user_id: user.id, p_action: "failure", p_reference: reference,
      p_amount: amount, p_service: isCable ? "Cable TV" : "Education Pin", p_phone: phone,
      p_metadata: { provider: "GSubz", provider_service: serviceID, plan_code: selectedPlan,
        provider_response: provider, supplier_balance_low: true, stage: "supplier_unavailable_refunded" },
    });
    if (released.error || released.data?.success !== true) {
      return reply({ success: false, status: "pending", reference, error: "Service unavailable. Sparkle is confirming your wallet reversal. Do not retry yet." }, 202);
    }
    return reply({ success: false, status: "service_unavailable", reference,
      error: "Service unavailable. Please try again later. Your Sparkle wallet has not been charged." }, 200);
  }
  if (httpOK && successStatus(providerStatus)) {
    const final = await admin.rpc("sparkle_airtime_wallet_action", {
      p_user_id: user.id, p_action: "success", p_reference: reference, p_amount: amount,
      p_service: isCable ? "Cable TV" : "Education Pin", p_phone: phone,
      p_metadata: { provider: "GSubz", provider_service: serviceID, plan_code: selectedPlan, plan_name: planName(chosen), provider_response: provider },
    });
    if (final.error || !final.data?.success) return reply({ success: false, status: "pending", reference, amount, error: "Provider reported success, but Sparkle needs to reconcile the transaction. Do not retry." }, 202);
    return reply({ success: true, status: "successful", reference, service: isCable ? "Cable TV" : "Education Pin", serviceID, plan: planName(chosen), phone, amount, provider });
  }

  if (failureStatus(providerStatus)) {
    const refund = await admin.rpc("sparkle_airtime_wallet_action", {
      p_user_id: user.id, p_action: "failure", p_reference: reference, p_amount: amount,
      p_service: isCable ? "Cable TV" : "Education Pin", p_phone: phone,
      p_metadata: { provider: "GSubz", provider_service: serviceID, plan_code: selectedPlan, provider_response: provider, stage: "refunded" },
    });
    if (refund.error || !refund.data?.success) return reply({ success: false, status: "pending", reference, amount, error: "Provider rejected the order, but the refund needs reconciliation. Do not retry." }, 202);
    return reply({ success: false, status: "refunded", reference, amount, error: "Purchase failed. Your Sparkle wallet has been refunded.", provider });
  }

  await admin.rpc("sparkle_airtime_wallet_action", {
    p_user_id: user.id, p_action: "pending", p_reference: reference, p_amount: amount,
    p_service: isCable ? "Cable TV" : "Education Pin", p_phone: phone,
    p_metadata: { provider: "GSubz", provider_service: serviceID, plan_code: selectedPlan, provider_response: provider, provider_http_ok: httpOK },
  });
  return reply({ success: false, status: "pending", reference, amount, error: "The provider has not confirmed this order. Funds remain reserved while Sparkle checks it. Do not retry yet.", provider }, 202);
});