
import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

const DATA_SERVICES = [
  "airtel_gifting",
  "airtel_sme",
  "etisalat_data",
  "glo_data",
  "glo_sme",
  "mtn_awoof",
  "mtn_gifting",
  "mtn_sme",
  "airtel_cg",
];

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
  return String(raw ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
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

  const authorization = req.headers.get("Authorization");

  if (!authorization?.startsWith("Bearer ")) {
    return reply({
      success: false,
      error: "Please sign in first.",
    }, 401);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const gsubzKey = Deno.env.get("GSUBZ_API_KEY");

  if (!supabaseUrl || !anonKey || !serviceKey || !gsubzKey) {
    return reply({
      success: false,
      error: "Data purchase service is not configured.",
    }, 500);
  }

  const userClient = createClient(supabaseUrl, anonKey, {
    global: {
      headers: { Authorization: authorization },
    },
    auth: { persistSession: false },
  });

  const {
    data: { user },
    error: authError,
  } = await userClient.auth.getUser();

  if (authError || !user) {
    return reply({
      success: false,
      error: "Your session has expired. Sign in again.",
    }, 401);
  }

  let body: Record<string, unknown>;

  try {
    body = await req.json();
  } catch {
    return reply({
      success: false,
      error: "Invalid request.",
    }, 400);
  }

  // Build the privileged client only after authenticating the caller.
  const admin = createClient(supabaseUrl, serviceKey, {
    auth: { persistSession: false },
  });
  const action = String(body.action || "purchase").trim().toLowerCase();

  // Status checks need only the customer's signed-in session and original reference.
  // They must not require the original plan payload or transaction PIN.
  // Reconcile an existing data order without PIN verification or another purchase.
  if (action === "check") {
    const reference = String(body.reference || "").trim();
    if (!/^SPK-DT-[A-Za-z0-9_-]{8,100}$/i.test(reference)) {
      return reply({ success: false, status: "not_started", error: "Invalid data transaction reference." }, 400);
    }
    const { data: tx, error: txError } = await admin.from("wallet_transactions")
      .select("user_id,amount,service,status,metadata,reference")
      .eq("reference", reference).maybeSingle();
    if (txError || !tx || tx.user_id !== user.id || tx.service !== "Data") {
      return reply({ success: false, status: "not_found", error: "Data transaction not found." }, 404);
    }
    if (tx.status === "successful") return reply({ success: true, status: "successful", reference, amount: Number(tx.amount) });
    if (["refunded", "failed"].includes(String(tx.status).toLowerCase())) return reply({ success: false, status: "refunded", reference, error: "This data order has already been refunded." });
    try {
      const form = new FormData();
      form.append("api", gsubzKey);
      form.append("requestID", reference);
      const response = await fetch("https://api.gsubz.com/api/verify/", {
        method: "POST",
        headers: { Authorization: `Bearer ${gsubzKey}`, Accept: "application/json" },
        body: form,
        signal: AbortSignal.timeout(20000),
      });
      const raw = await response.text();
      let providerData: any;
      try { providerData = JSON.parse(raw); } catch { providerData = { raw: raw.slice(0, 500) }; }
      let verificationResponse = response;
      let providerStatus = String(providerData?.status ?? providerData?.data?.status ?? providerData?.data?.transaction_status ?? providerData?.transaction_status ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
      const verificationDescription = String(providerData?.description ?? providerData?.data?.description ?? providerData?.content?.description ?? providerData?.data?.content?.description ?? "").trim().toUpperCase();
      if (["TRANSACTION_SUCCESSFUL", "TRANSACTION_COMPLETED"].includes(verificationDescription)) providerStatus = "successful";
      if (["TRANSACTION_FAILED", "TRANSACTION_FAILURE"].includes(verificationDescription)) providerStatus = "transaction_failed";
      let description = String(providerData?.description ?? providerData?.data?.description ?? providerData?.content?.description ?? providerData?.data?.content?.description ?? "").trim().toUpperCase();
      let notFound = Number(providerData?.code ?? providerData?.data?.code ?? providerData?.content?.code ?? providerData?.data?.content?.code) === 404 || description.includes("NOT_FOUND") || description.includes("CONTENT_NOT_FOUND");
      let verificationReference = reference;
      const savedTransactionID = String(tx.metadata?.provider_response?.transactionID ?? tx.metadata?.provider_response?.transaction_id ?? tx.metadata?.provider_response?.data?.transactionID ?? tx.metadata?.provider_response?.data?.transaction_id ?? tx.metadata?.provider_check?.transactionID ?? tx.metadata?.provider_check?.transaction_id ?? tx.metadata?.provider_transaction_id ?? "").trim();

      // Older Sparkle references exceed the 36-character value echoed by GSubz.
      // Retry the provider-visible prefix before falling back to a saved transactionID.
      if (notFound && reference.length > 36) {
        verificationReference = reference.slice(0, 36);
        const shortForm = new FormData();
        shortForm.append("api", gsubzKey);
        shortForm.append("requestID", verificationReference);
        verificationResponse = await fetch("https://api.gsubz.com/api/verify/", {
          method: "POST",
          headers: { Authorization: `Bearer ${gsubzKey}`, Accept: "application/json" },
          body: shortForm,
          signal: AbortSignal.timeout(20000),
        });
        const shortRaw = await verificationResponse.text();
        try { providerData = JSON.parse(shortRaw); } catch { providerData = { raw: shortRaw.slice(0, 500) }; }
        providerStatus = String(providerData?.status ?? providerData?.data?.status ?? providerData?.data?.transaction_status ?? providerData?.transaction_status ?? "").trim().toLowerCase().replace(/[\\s-]+/g, "_");
        description = String(providerData?.description ?? providerData?.data?.description ?? providerData?.content?.description ?? providerData?.data?.content?.description ?? "").trim().toUpperCase();
        if (["TRANSACTION_SUCCESSFUL", "TRANSACTION_COMPLETED"].includes(description)) providerStatus = "successful";
        if (["TRANSACTION_FAILED", "TRANSACTION_FAILURE"].includes(description)) providerStatus = "transaction_failed";
        notFound = Number(providerData?.code ?? providerData?.data?.code ?? providerData?.content?.code ?? providerData?.data?.content?.code) === 404 || description.includes("NOT_FOUND") || description.includes("CONTENT_NOT_FOUND");
      }

      // GSubz callback IDs may be shortened to 32 characters. A 36-character
      // Sparkle reference can therefore return CONTENT_NOT_FOUND when verified
      // at full length. Try the provider-visible 32-character prefix before
      // falling back to a saved transactionID. A 404 remains inconclusive.
      if (notFound && reference.length > 32) {
        verificationReference = reference.slice(0, 32);
        const prefixForm = new FormData();
        prefixForm.append("api", gsubzKey);
        prefixForm.append("requestID", verificationReference);
        verificationResponse = await fetch("https://api.gsubz.com/api/verify/", {
          method: "POST",
          headers: { Authorization: `Bearer ${gsubzKey}`, Accept: "application/json" },
          body: prefixForm,
          signal: AbortSignal.timeout(20000),
        });
        const prefixRaw = await verificationResponse.text();
        try { providerData = JSON.parse(prefixRaw); } catch { providerData = { raw: prefixRaw.slice(0, 500) }; }
        providerStatus = String(providerData?.status ?? providerData?.data?.status ?? providerData?.data?.transaction_status ?? providerData?.transaction_status ?? "").trim().toLowerCase().replace(/[\\s-]+/g, "_");
        description = String(providerData?.description ?? providerData?.data?.description ?? providerData?.content?.description ?? providerData?.data?.content?.description ?? "").trim().toUpperCase();
        if (["TRANSACTION_SUCCESSFUL", "TRANSACTION_COMPLETED"].includes(description)) providerStatus = "successful";
        if (["TRANSACTION_FAILED", "TRANSACTION_FAILURE"].includes(description)) providerStatus = "transaction_failed";
        notFound = Number(providerData?.code ?? providerData?.data?.code ?? providerData?.content?.code ?? providerData?.data?.content?.code) === 404 || description.includes("NOT_FOUND") || description.includes("CONTENT_NOT_FOUND");
      }

      // GSubz verification accepts either requestID or transactionID. If both requestID
      // lookups miss, retry using the supplier's saved transactionID.
      if (notFound && savedTransactionID) {
        const transactionForm = new FormData();
        transactionForm.append("api", gsubzKey);
        transactionForm.append("transactionID", savedTransactionID);
        verificationResponse = await fetch("https://api.gsubz.com/api/verify/", {
          method: "POST",
          headers: { Authorization: `Bearer ${gsubzKey}`, Accept: "application/json" },
          body: transactionForm,
          signal: AbortSignal.timeout(20000),
        });
        const transactionRaw = await verificationResponse.text();
        try { providerData = JSON.parse(transactionRaw); } catch { providerData = { raw: transactionRaw.slice(0, 500) }; }
        providerStatus = String(providerData?.status ?? providerData?.data?.status ?? providerData?.data?.transaction_status ?? providerData?.transaction_status ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");
        description = String(providerData?.description ?? providerData?.data?.description ?? providerData?.content?.description ?? providerData?.data?.content?.description ?? "").trim().toUpperCase();
        if (["TRANSACTION_SUCCESSFUL", "TRANSACTION_COMPLETED"].includes(description)) providerStatus = "successful";
        if (["TRANSACTION_FAILED", "TRANSACTION_FAILURE"].includes(description)) providerStatus = "transaction_failed";
        notFound = Number(providerData?.code ?? providerData?.data?.code ?? providerData?.content?.code ?? providerData?.data?.content?.code) === 404 || description.includes("NOT_FOUND") || description.includes("CONTENT_NOT_FOUND");
      }
      const succeeded = verificationResponse.ok && ["successful", "success", "completed", "complete", "transaction_successful", "transaction_completed"].includes(providerStatus);
      const failed = !notFound && verificationResponse.ok && ["failed", "failure", "error", "rejected", "cancelled", "canceled", "transaction_failed", "transaction_failure"].includes(providerStatus);
      const result = await admin.rpc("sparkle_airtime_wallet_action", {
        p_user_id: user.id, p_action: succeeded ? "success" : failed ? "failure" : "pending",
        p_reference: reference, p_amount: Number(tx.amount), p_service: "Data",
        p_phone: String(tx.metadata?.phone || ""),
        p_metadata: { ...(tx.metadata || {}), provider_check: providerData, provider_check_reference: verificationReference, reconciliation: true, verification_lookup_inconclusive: notFound },
      });
      if (result.error || result.data?.success !== true) return reply({ success: false, status: "pending", reference, error: "Sparkle could not reconcile this data order yet. Do not retry." }, 202);
      if (succeeded) return reply({ success: true, status: "successful", reference, amount: Number(tx.amount) });
      if (failed) return reply({ success: false, status: "refunded", reference, error: "The data order failed. Your wallet has been refunded." });
      return reply({ success: false, status: "pending", reference, error: "The order status is not confirmed yet. Funds remain reserved; do not retry." }, 202);
    } catch {
      return reply({ success: false, status: "pending", reference, error: "Provider verification is unavailable. Funds remain reserved; do not retry." }, 202);
    }
  }
  if (action !== "purchase") return reply({ success: false, error: "Unsupported action." }, 400);

  const serviceID = String(
    body.serviceID || body.service || "",
  ).trim().toLowerCase();

  const phone = String(
    body.phone || body.phoneNumber || "",
  ).trim();

  const plan = String(
    body.plan ||
    body.planValue ||
    body.value ||
    body.variation_code ||
    "",
  ).trim();

  // Receipt-only display labels; these do not affect service, plan code, or price.
  const displayPlanName = String(body.planName ?? body.plan_name ?? "").trim().slice(0, 160);
  const displayNetwork = String(body.network ?? "").trim().slice(0, 40);
  const displayServiceLabel = String(body.serviceLabel ?? body.service_label ?? "").trim().slice(0, 80);
  const displayValidity = String(body.validity ?? "").trim().slice(0, 80);
  const receiptMetadata = {
    provider: "GSubz",
    provider_service: serviceID,
    plan,
    ...(displayPlanName ? { plan_name: displayPlanName } : {}),
    ...(displayNetwork ? { network: displayNetwork } : {}),
    ...(displayServiceLabel ? { service_label: displayServiceLabel } : {}),
    ...(displayValidity ? { validity: displayValidity } : {}),
  };

  const amount = Number(body.amount ?? body.price);

  if (!DATA_SERVICES.includes(serviceID)) {
    return reply({
      success: false,
      status: "not_started",
      error: "Please select a valid data plan.",
    }, 400);
  }

  if (!/^0\d{10}$/.test(phone)) {
    return reply({
      success: false,
      status: "not_started",
      error: "Enter a valid 11-digit phone number.",
    }, 400);
  }

  if (!plan || plan.length > 200) {
    return reply({
      success: false,
      status: "not_started",
      error: "Please select a data plan.",
    }, 400);
  }

  if (
    !Number.isSafeInteger(amount) ||
    amount < 1 ||
    amount > 1000000
  ) {
    return reply({
      success: false,
      status: "not_started",
      error: "The data plan price is invalid.",
    }, 400);
  }

  // Check supplier availability before PIN verification or wallet reservation.
  // This protects against a stale plan card when GSubz has disabled a service.
  let serviceStatus: any;
  try {
    const availabilityResponse = await fetch(
      supabaseUrl + "/functions/v1/gsubz?action=service_status&service=" + encodeURIComponent(serviceID),
      { method: "GET", headers: { apikey: anonKey, Authorization: authorization, Accept: "application/json" }, signal: AbortSignal.timeout(15000) },
    );
    serviceStatus = await availabilityResponse.json();
    if (!availabilityResponse.ok || serviceStatus?.success !== true || typeof serviceStatus?.available !== "boolean") {
      return reply({ success: false, status: "not_started", error: "We could not confirm this service is available. No payment was taken; please try again shortly." }, 502);
    }
    if (!serviceStatus.available) {
      return reply({ success: false, status: "not_started", error: "This data service is temporarily unavailable. Please choose another service or check back shortly. No payment was taken." }, 409);
    }
  } catch {
    return reply({ success: false, status: "not_started", error: "We could not confirm this service is available. No payment was taken; please try again shortly." }, 502);
  }

  // Fetch the authoritative, server-calculated customer price. Data catalogue
  // responses expose only this price, never supplier cost or Sparkle's margin.
  let catalogue: any;
  try {
    const response = await fetch(
      `${supabaseUrl}/functions/v1/gsubz?action=plans&service=${encodeURIComponent(serviceID)}`,
      { method: "GET", headers: { apikey: anonKey, Authorization: authorization, Accept: "application/json" }, signal: AbortSignal.timeout(15000) },
    );
    catalogue = await response.json();
    if (!response.ok || catalogue?.success !== true || !Array.isArray(catalogue?.plans)) {
      return reply({ success: false, status: "not_started", error: "Data plan pricing is temporarily unavailable. No payment was taken." }, 502);
    }
  } catch {
    return reply({ success: false, status: "not_started", error: "We could not verify this data plan's price. No payment was taken; please try again shortly." }, 502);
  }
  const selectedPlan = catalogue.plans.find((item: any) =>
    String(item?.value ?? item?.variation_code ?? "").trim() === plan
  );
  const expectedSellingPrice = Number(selectedPlan?.sparkle_price ?? selectedPlan?.price);
  if (!selectedPlan || !Number.isSafeInteger(expectedSellingPrice) || expectedSellingPrice <= 0 || amount !== expectedSellingPrice) {
    return reply({ success: false, status: "not_started", error: "The displayed price for this plan is outdated or invalid. Refresh plans and try again. No payment was taken." }, 400);
  }

  // Verify the user's transaction PIN before touching the wallet.
  const pin = typeof body.pin === "string" ? body.pin.trim() : "";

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
      `${supabaseUrl}/functions/v1/sparkle-transaction-pin`,
      {
        method: "POST",
        headers: {
          Authorization: authorization,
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
      error: "PIN verification is unavailable. No purchase was sent.",
    }, 502);
  }

  let pinResult: any;

  try {
    pinResult = await pinResponse.json();
  } catch {
    return reply({
      success: false,
      status: "not_started",
      error: "PIN verification failed. No purchase was sent.",
    }, 502);
  }

  if (!pinResponse.ok || pinResult?.success !== true) {
    return reply({
      success: false,
      status: "not_started",
      error:
        pinResult?.error ||
        pinResult?.message ||
        "Transaction PIN verification failed.",
    }, 400);
  }

  // Reuse a supplied request ID on retries to help prevent duplicate orders.
  const suppliedID = String(
    body.requestID || body.requestId || body.reference || "",
  ).trim();

  const safeID = suppliedID
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 29);

  // GSubz callbacks expose requestIDs at a 36-character boundary.
  // Keep the Sparkle prefix plus unique suffix within that provider-safe size.
  const reference = safeID
    ? `SPK-DT-${safeID}`
    : `SPK-DT-${crypto.randomUUID().replace(/-/g, "").slice(0, 29)}`;

  // Reserve/deduct the wallet amount before calling GSubz.
  const reserve = await admin.rpc(
    "sparkle_airtime_wallet_action",
    {
      p_user_id: user.id,
      p_action: "reserve",
      p_reference: reference,
      p_amount: amount,
      p_service: "Data",
      p_phone: phone,
      p_metadata: receiptMetadata,
    },
  );

  if (reserve.error) {
    return reply({
      success: false,
      status: "not_started",
      error:
        "Wallet reservation failed. No data order was sent.",
    }, 500);
  }

  if (!reserve.data?.success) {
    return reply({
      success: false,
      status: "not_started",
      error: reserve.data?.error || "Wallet reservation failed.",
    }, 400);
  }

  if (reserve.data?.duplicate) {
    return reply({
      success: false,
      status: reserve.data.status || "pending",
      reference,
      error:
        "This request was already processed. Check your transaction history before trying again.",
    }, 409);
  }

  const form = new FormData();
  form.append("serviceID", serviceID);
  form.append("plan", plan);
  form.append("api", gsubzKey);
  form.append("amount", "");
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
        signal: AbortSignal.timeout(60000),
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
      p_service: "Data",
      p_phone: phone,
      p_metadata: {
        ...receiptMetadata,
        reason: "provider_timeout_or_connection_error",
      },
    });

    return reply({
      success: false,
      status: "pending",
      reference,
      error:
        "The supplier has not returned a definite result. Your funds remain reserved while the order is checked. Do not retry yet.",
    }, 202);
  }

  const providerStatus = normalizedGsubzPurchaseStatus(providerData);

  if (supplierBalanceInsufficient(providerData)) {
    await notifySupplierBalanceLow("GSubz", "Data", reference, supplierBalanceReason(providerData));
    const released = await admin.rpc("sparkle_airtime_wallet_action", {
      p_user_id: user.id, p_action: "failure", p_reference: reference,
      p_amount: amount, p_service: "Data", p_phone: phone,
      p_metadata: { ...receiptMetadata, provider_response: providerData, supplier_balance_low: true, stage: "supplier_unavailable_refunded" },
    });
    if (released.error || released.data?.success !== true) {
      return reply({ success: false, status: "pending", reference, error: "Service unavailable. Sparkle is confirming your wallet reversal. Do not retry yet." }, 202);
    }
    return reply({ success: false, status: "service_unavailable", reference, error: "Service unavailable. Please try again later. Your Sparkle wallet has not been charged." }, 200);
  }

  const succeeded = httpOk && isGsubzPurchaseSuccess(providerStatus);
  const failed = isGsubzPurchaseFailure(providerStatus);

  if (succeeded) {
    const finalize = await admin.rpc(
      "sparkle_airtime_wallet_action",
      {
        p_user_id: user.id,
        p_action: "success",
        p_reference: reference,
        p_amount: amount,
        p_service: "Data",
        p_phone: phone,
        p_metadata: {
          ...receiptMetadata,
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
          "The order was reported successful, but Sparkle could not finalize the wallet transaction. Contact support before retrying.",
      }, 202);
    }

    return reply({
      success: true,
      status: "successful",
      type: "data",
      reference,
      serviceID,
      phone,
      plan,
      amount,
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
        p_service: "Data",
        p_phone: phone,
        p_metadata: {
          ...receiptMetadata,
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
          "The data order failed, but the refund needs reconciliation. Do not retry yet.",
      }, 202);
    }

    return reply({
      success: false,
      status: "refunded",
      reference,
      error: "The data order failed. Your wallet has been refunded.",
    });
  }

  // Unknown response: keep funds reserved instead of risking a duplicate.
  await admin.rpc("sparkle_airtime_wallet_action", {
    p_user_id: user.id,
    p_action: "pending",
    p_reference: reference,
    p_amount: amount,
    p_service: "Data",
    p_phone: phone,
    p_metadata: {
      ...receiptMetadata,
      provider_response: providerData,
      http_ok: httpOk,
    },
  });

  return reply({
    success: false,
    status: "pending",
    reference,
    error:
      "The order result has not been confirmed. Your funds remain reserved while Sparkle checks it.",
  }, 202);
});
