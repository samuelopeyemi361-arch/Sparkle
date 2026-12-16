import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: corsHeaders,
  });
}


function normalizedGsubzPurchaseStatus(data: any): string {
  const candidates = [
    data?.status,
    data?.data?.status,
    data?.content?.status,
    data?.data?.content?.status,
    data?.transaction_status,
    data?.data?.transaction_status,
  ];
  const raw = candidates.find((value) => value !== null && value !== undefined && String(value).trim() !== "");
  return String(raw ?? "").trim().toLowerCase().replace(/[\\s-]+/g, "_");
}

function isGsubzPurchaseSuccess(status: string): boolean {
  return [
    "successful", "success", "completed", "complete",
    "transaction_successful", "transaction_success",
  ].includes(status);
}

function isGsubzPurchaseFailure(status: string): boolean {
  return [
    "failed", "failure", "error", "rejected", "cancelled", "canceled",
    "transaction_failed", "transaction_failure", "transaction_refunded", "refunded",
  ].includes(status);
}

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
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return reply({ success: false, error: "POST required" }, 405);
  }

  const auth = req.headers.get("Authorization");

  if (!auth?.startsWith("Bearer ")) {
    return reply({
      success: false,
      error: "Sign in required",
    }, 401);
  }

  const url = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const gsubzKey = Deno.env.get("GSUBZ_API_KEY");

  if (!url || !anonKey || !serviceKey || !gsubzKey) {
    return reply({
      success: false,
      error: "Secure airtime service is not configured.",
    }, 500);
  }

  const userClient = createClient(url, anonKey, {
    global: { headers: { Authorization: auth } },
    auth: { persistSession: false },
  });

  const {
    data: { user },
    error: authError,
  } = await userClient.auth.getUser();

  if (authError || !user) {
    return reply({
      success: false,
      error: "Invalid session. Sign in again.",
    }, 401);
  }

  let body: Record<string, unknown>;

  try {
    body = await req.json();
  } catch {
    return reply({
      success: false,
      error: "Invalid JSON.",
    }, 400);
  }

  const admin = createClient(url, serviceKey, { auth: { persistSession: false } });
  const action = String(body.action || "purchase").trim().toLowerCase();

  if (action === "check") {
    const reference = String(body.reference || "").trim();
    if (!/^SPK-AT-[a-f0-9-]{20,}$/i.test(reference)) return reply({ success: false, status: "not_started", error: "Invalid airtime reference." }, 400);
    const { data: tx, error: txError } = await admin.from("wallet_transactions")
      .select("user_id,amount,service,status,metadata,reference").eq("reference", reference).maybeSingle();
    if (txError || !tx || tx.user_id !== user.id || tx.service !== "Airtime") return reply({ success: false, status: "not_found", error: "Airtime transaction not found." }, 404);
    if (tx.status === "successful") return reply({ success: true, status: "successful", reference, amount: Number(tx.amount) });
    if (["refunded", "failed"].includes(String(tx.status).toLowerCase())) return reply({ success: false, status: "refunded", reference, error: "This airtime order has already been refunded." });
    try {
      const form = new FormData(); form.append("api", gsubzKey); form.append("requestID", reference);
      let response = await fetch("https://api.gsubz.com/api/verify/", { method: "POST", headers: { Authorization: `Bearer ${gsubzKey}`, Accept: "application/json" }, body: form, signal: AbortSignal.timeout(20000) });
      let raw = await response.text(); let providerData: any;
      try { providerData = JSON.parse(raw); } catch { providerData = { raw: raw.slice(0, 500) }; }
      const firstCode = String(providerData?.code ?? providerData?.data?.code ?? providerData?.content?.code ?? providerData?.data?.content?.code ?? response.status);
      const firstDescription = String(providerData?.description ?? providerData?.data?.description ?? providerData?.content?.description ?? providerData?.data?.content?.description ?? "").toUpperCase();
      const firstLookupNotFound = firstCode === "404" || firstDescription.includes("CONTENT_NOT_FOUND");
      const savedTransactionID = String(tx.metadata?.provider_response?.transactionID ?? tx.metadata?.provider_response?.data?.transactionID ?? tx.metadata?.provider_transaction_id ?? "").trim();
      // If requestID is not indexed by GSubz, retry with its returned transactionID.
      if (firstLookupNotFound && savedTransactionID) {
        const transactionForm = new FormData();
        transactionForm.append("api", gsubzKey);
        transactionForm.append("transactionID", savedTransactionID);
        response = await fetch("https://api.gsubz.com/api/verify/", {
          method: "POST",
          headers: { Authorization: `Bearer ${gsubzKey}`, Accept: "application/json" },
          body: transactionForm,
          signal: AbortSignal.timeout(20000),
        });
        raw = await response.text();
        try { providerData = JSON.parse(raw); } catch { providerData = { raw: raw.slice(0, 500) }; }
      }
      const statusValue = String(
        providerData?.status
          ?? providerData?.data?.status
          ?? providerData?.content?.status
          ?? providerData?.data?.content?.status
          ?? providerData?.transaction_status
          ?? ""
      ).trim().toLowerCase().replace(/[\s-]+/g, "_");
      const providerCode = String(
        providerData?.code ?? providerData?.data?.code ?? providerData?.content?.code
          ?? providerData?.data?.content?.code ?? response.status
      ).trim();
      const providerDescription = String(
        providerData?.description
          ?? providerData?.data?.description
          ?? providerData?.content?.description
          ?? providerData?.data?.content?.description
          ?? ""
      ).trim().toUpperCase();
      // A failed requestID lookup is not proof that the original purchase failed.
      // GSubz may return HTTP 200 with code 404 / TRANSACTION_FAILED when it
      // cannot find the reference. Keep the debit reserved for reconciliation.
      const verificationLookupNotFound = providerCode === "404"
        || providerDescription.includes("CONTENT_NOT_FOUND");

      const succeeded = response.ok && [
        "successful", "success", "completed", "complete",
        "transaction_successful", "transaction_success"
      ].includes(statusValue);

      const explicitFailure = [
        "failed", "failure", "error", "rejected", "cancelled", "canceled",
        "transaction_failed", "transaction_failure", "transaction_refunded"
      ].includes(statusValue);

      // A not-found verification result is inconclusive, never a refund signal.
      const failed = !verificationLookupNotFound && response.ok && explicitFailure;
      const result = await admin.rpc("sparkle_airtime_wallet_action", {
        p_user_id: user.id, p_action: succeeded ? "success" : failed ? "failure" : "pending",
        p_reference: reference, p_amount: Number(tx.amount), p_service: "Airtime",
        p_phone: String(tx.metadata?.phone || ""),
        p_metadata: { ...(tx.metadata || {}), provider_check: providerData, reconciliation: true,
          ...(verificationLookupNotFound ? { verification_lookup_inconclusive: true } : {}) },
      });
      if (result.error || result.data?.success !== true) return reply({ success: false, status: "pending", reference, error: "Sparkle could not reconcile this transaction yet. Do not retry; contact support." }, 202);
      if (succeeded) return reply({ success: true, status: "successful", reference, amount: Number(tx.amount) });
      if (verificationLookupNotFound) return reply({ success: false, status: "pending", reference, error: "GSubz could not find this requestID in its verification lookup. This is not proof of failure. Your funds remain reserved; do not retry." }, 202);
      if (failed) return reply({ success: false, status: "refunded", reference, error: "The provider confirmed failure. Your Sparkle wallet has been refunded." });
      return reply({ success: false, status: "pending", reference, error: "The provider has not confirmed success or failure. Funds remain reserved; do not retry." }, 202);
    } catch {
      return reply({ success: false, status: "pending", reference, error: "The provider could not be checked. Funds remain reserved; do not retry." }, 202);
    }
  }
  if (action !== "purchase") return reply({ success: false, error: "Unsupported action." }, 400);

  const networkInput = String(
    body.network || body.provider || "",
  ).trim().toLowerCase();

  const networkMap: Record<string, string> = {
    mtn: "mtn",
    airtel: "airtel",
    glo: "glo",
    "9mobile": "etisalat",
    etisalat: "etisalat",
    t2: "etisalat",
  };

  const serviceID = networkMap[networkInput];
  const phone = String(
    body.phone || body.phoneNumber || "",
  ).trim();
  const amount = Number(body.amount);

  if (
    !serviceID ||
    !/^0\d{10}$/.test(phone) ||
    !Number.isSafeInteger(amount) ||
    amount < 100 ||
    amount > 1000000
  ) {
    return reply({
      success: false,
      status: "not_started",
      error:
        "Check the network, 11-digit phone number, and airtime amount (₦100 minimum).",
    }, 400);
  }

  // Verify the shared 4-digit transaction PIN first.
  const pin = typeof body.pin === "string" ? body.pin : "";

  if (!/^\d{4}$/.test(pin)) {
    return reply({
      success: false,
      status: "not_started",
      error: "Enter your 4-digit transaction PIN.",
    }, 400);
  }

  let pinResponse: Response;

  try {
    pinResponse = await fetch(
      `${url}/functions/v1/sparkle-transaction-pin`,
      {
        method: "POST",
        headers: {
          Authorization: auth,
          apikey: anonKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          action: "verify",
          pin,
        }),
        signal: AbortSignal.timeout(15000),
      },
    );
  } catch {
    return reply({
      success: false,
      status: "not_started",
      error:
        "PIN verification is unavailable. No purchase was sent.",
    }, 502);
  }

  let pinResult: any;

  try {
    pinResult = await pinResponse.json();
  } catch {
    return reply({
      success: false,
      status: "not_started",
      error:
        "PIN verification failed. No purchase was sent.",
    }, 502);
  }

  if (!pinResponse.ok || pinResult?.success !== true) {
    return reply({
      success: false,
      status: "not_started",
      error:
        pinResult?.error ||
        pinResult?.message ||
        "Transaction PIN verification failed. No purchase was sent.",
    }, 400);
  }

  // Reserve funds after PIN verification. Bulk rows supply a stable UUID for safe status checks.
  const suppliedRequestID = String(body.requestID ?? body.requestId ?? "").trim().toLowerCase();
  const stableRequestID = /^[a-f0-9-]{20,80}$/.test(suppliedRequestID) ? suppliedRequestID : crypto.randomUUID();
  const reference = "SPK-AT-" + stableRequestID;

  const reserve = await admin.rpc(
    "sparkle_airtime_wallet_action",
    {
      p_user_id: user.id,
      p_action: "reserve",
      p_reference: reference,
      p_amount: amount,
      p_service: "Airtime",
      p_phone: phone,
      p_metadata: {
        network: networkInput,
        provider_service: serviceID,
      },
    },
  );

  if (reserve.error) {
    return reply({
      success: false,
      status: "not_started",
      error:
        "Wallet reservation failed; no purchase was sent to the provider.",
    });
  }

  if (!reserve.data?.success) {
    return reply({
      success: false,
      status: "not_started",
      error: reserve.data?.error || "Wallet reservation failed.",
    });
  }

  if (reserve.data?.duplicate) {
    return reply({
      success: false,
      status: reserve.data.status,
      reference,
      error:
        "This request was already processed. Check transaction history before retrying.",
    }, 409);
  }

  const form = new FormData();
  form.append("serviceID", serviceID);
  form.append("api", gsubzKey);
  form.append("amount", String(amount));
  form.append("phone", phone);
  form.append("requestID", reference);

  let providerData: any;
  let httpOk = false;

  try {
    const response = await fetch(
      "https://api.gsubz.com/api/pay/",
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${gsubzKey}`,
          Accept: "application/json",
        },
        body: form,
        signal: AbortSignal.timeout(45000),
      },
    );

    httpOk = response.ok;
    const raw = await response.text();

    try {
      providerData = JSON.parse(raw);
    } catch {
      providerData = { raw: raw.slice(0, 1000) };
    }
  } catch {
    await admin.rpc("sparkle_airtime_wallet_action", {
      p_user_id: user.id,
      p_action: "pending",
      p_reference: reference,
      p_amount: amount,
      p_service: "Airtime",
      p_phone: phone,
      p_metadata: {
        reason: "provider_timeout_or_connection_error",
        network: networkInput,
      },
    });

    return reply({
      success: false,
      status: "pending",
      reference,
      error:
        "The provider response is uncertain. Funds remain reserved while the order is checked. Do not retry yet.",
    }, 202);
  }

  const statusValue = normalizedGsubzPurchaseStatus(providerData);

  if (supplierBalanceInsufficient(providerData)) {
    await notifySupplierBalanceLow("GSubz", "Airtime", reference, supplierBalanceReason(providerData));
    const released = await admin.rpc("sparkle_airtime_wallet_action", {
      p_user_id: user.id, p_action: "failure", p_reference: reference,
      p_amount: amount, p_service: "Airtime", p_phone: phone,
      p_metadata: { network: networkInput, provider_response: providerData, supplier_balance_low: true, stage: "supplier_unavailable_refunded" },
    });
    if (released.error || released.data?.success !== true) {
      return reply({ success: false, status: "pending", reference, error: "Service unavailable. Sparkle is confirming your wallet reversal. Do not retry yet." }, 202);
    }
    return reply({ success: false, status: "service_unavailable", reference, error: "Service unavailable. Please try again later. Your Sparkle wallet has not been charged." }, 200);
  }

  const success = httpOk && isGsubzPurchaseSuccess(statusValue);
  const failed = isGsubzPurchaseFailure(statusValue);

  if (success) {
    const finalize = await admin.rpc(
      "sparkle_airtime_wallet_action",
      {
        p_user_id: user.id,
        p_action: "success",
        p_reference: reference,
        p_amount: amount,
        p_service: "Airtime",
        p_phone: phone,
        p_metadata: {
          network: networkInput,
          provider_response: providerData,
        },
      },
    );

    if (finalize.error || !finalize.data?.success) {
      return reply({
        success: false,
        status: "pending",
        reference,
        error:
          "The provider reported success, but Sparkle could not finalize the transaction. Contact support before retrying.",
      }, 202);
    }

    return reply({
      success: true,
      status: "successful",
      reference,
      network: networkInput,
      phone,
      amount,
      provider: providerData,
    });
  }

  if (failed) {
    const refund = await admin.rpc(
      "sparkle_airtime_wallet_action",
      {
        p_user_id: user.id,
        p_action: "failure",
        p_reference: reference,
        p_amount: amount,
        p_service: "Airtime",
        p_phone: phone,
        p_metadata: {
          network: networkInput,
          provider_response: providerData,
        },
      },
    );

    if (refund.error || !refund.data?.success) {
      return reply({
        success: false,
        status: "pending",
        reference,
        error:
          "The provider rejected the order, but the refund needs reconciliation. Do not retry yet.",
      }, 202);
    }

    return reply({
      success: false,
      status: "refunded",
      reference,
      error:
        "GSubz did not complete the airtime order. Your wallet has been refunded.",
      provider: providerData,
    });
  }

  await admin.rpc("sparkle_airtime_wallet_action", {
    p_user_id: user.id,
    p_action: "pending",
    p_reference: reference,
    p_amount: amount,
    p_service: "Airtime",
    p_phone: phone,
    p_metadata: {
      network: networkInput,
      provider_response: providerData,
      http_ok: httpOk,
    },
  });

  return reply({
    success: false,
    status: "pending",
    reference,
    error:
      "GSubz has not confirmed the order. Funds remain reserved until the result can be checked.",
    provider: providerData,
  }, 202);
});
