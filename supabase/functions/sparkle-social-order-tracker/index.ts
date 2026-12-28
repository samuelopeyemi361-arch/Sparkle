import { createClient } from "npm:@supabase/supabase-js@2";

const BASE = "https://api.gsubz.com";
const TRACKER_TOKEN_SHA256 = "8699435a56e90224958e5f675984f766adcd9e3036a8125de195dc6705def227";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "content-type, apikey, x-sparkle-social-tracker",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

function reply(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: cors });
}
function str(v: unknown) { return String(v ?? "").trim(); }
function money2(v: number) { return Math.ceil((v + Number.EPSILON) * 100) / 100; }
function statusOf(d: any) {
  return str(d?.status ?? d?.data?.status ?? d?.content?.status ?? d?.data?.content?.status ?? d?.transaction_status)
    .toLowerCase().replace(/[\s-]+/g, "_");
}
function isSuccess(s: string) { return ["successful", "success", "completed", "complete"].includes(s); }
function isFailure(s: string) { return ["failed", "failure", "error", "rejected", "cancelled", "canceled"].includes(s); }
function gsubzLookupNotFound(data: any, httpStatus?: number) {
  const code = str(data?.code ?? data?.data?.code ?? data?.content?.code ?? data?.data?.content?.code);
  const description = str(data?.description ?? data?.data?.description ?? data?.content?.description ?? data?.data?.content?.description).toUpperCase();
  return code === "404" || httpStatus === 404 || description.includes("CONTENT_NOT_FOUND");
}
function socialOrderOf(d: any) {
  return d?.order ?? d?.content?.order ?? d?.data?.order ?? d?.data?.content?.order ?? d?.result?.order ?? null;
}
function socialOrderStatus(order: any) {
  return str(order?.status).toLowerCase().replace(/[\s-]+/g, "_");
}
function socialOrderProgress(order: any, quantity = 0) {
  if (!order || typeof order !== "object") return null;
  const numeric = (value: unknown) => {
    if (value === null || value === undefined || String(value).trim() === "") return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  };
  return {
    status: str(order.status) || "Processing",
    start_count: numeric(order.start_count ?? order.startCount),
    remains: numeric(order.remains),
    quantity: Number.isSafeInteger(quantity) && quantity > 0 ? quantity : null,
  };
}
function socialPaymentSuccess(status: string) {
  return isSuccess(status) || ["transaction_successful", "transaction_success"].includes(status);
}
function socialPaymentFailure(status: string) {
  return isFailure(status) || ["transaction_failed", "transaction_failure", "transaction_refunded"].includes(status);
}
function socialOrderHasNoDelivery(order: any, quantity: number) {
  const status = socialOrderStatus(order);
  const terminalFailure = ["failed", "failure", "error", "rejected", "cancelled", "canceled", "refunded"].includes(status);
  const remains = Number(order?.remains);
  return terminalFailure && Number.isSafeInteger(quantity) && quantity > 0
    && Number.isFinite(remains) && remains >= quantity;
}
function socialOrderComplete(order: any, progress: any) {
  const status = socialOrderStatus(order);
  return ["completed", "complete", "successful", "success", "finished", "delivered"].includes(status)
    || progress?.remains === 0;
}
function retailFromSupplier(actualCost: number, quotedRetail: number, reservedAmount: number) {
  const safeActual = Number.isFinite(actualCost) && actualCost >= 0 ? actualCost : 0;
  const factor = 1.25;
  const calculated = money2((safeActual > 0 ? safeActual : quotedRetail / factor) * factor);
  return Math.min(reservedAmount, Math.max(0, calculated));
}
async function providerPost(key: string, requestId: string, transactionId = "") {
  const lookup = async (field: "requestID" | "transactionID", value: string) => {
    const form = new FormData();
    form.append("api", key);
    form.append(field, value);
    const response = await fetch(`${BASE}/api/verify/`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      body: form,
      signal: AbortSignal.timeout(55000),
    });
    const data = await response.json().catch(() => null);
    return { response, data };
  };
  let checked = await lookup("requestID", requestId);
  // The GSubz status endpoint accepts either our requestID or its returned
  // transactionID. Use the latter if the requestID lookup is not found.
  if (gsubzLookupNotFound(checked.data, checked.response.status) && transactionId) {
    checked = await lookup("transactionID", transactionId);
  }
  return checked;
}
async function validTrackerToken(req: Request) {
  const supplied = req.headers.get("x-sparkle-social-tracker") || "";
  if (supplied.length !== 64) return false;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(supplied)));
  const actual = Array.from(digest, b => b.toString(16).padStart(2, "0")).join("");
  let difference = 0;
  for (let i = 0; i < TRACKER_TOKEN_SHA256.length; i++) {
    difference |= actual.charCodeAt(i) ^ TRACKER_TOKEN_SHA256.charCodeAt(i);
  }
  return difference === 0;
}
function intervalForAge(ageMs: number) {
  if (ageMs < 60 * 60 * 1000) return 60 * 1000;
  if (ageMs < 24 * 60 * 60 * 1000) return 5 * 60 * 1000;
  return 15 * 60 * 1000;
}
async function saveTrackingState(admin: any, tx: any, meta: Record<string, any>, patch: Record<string, any>, terminal = false) {
  const current = await admin.from("wallet_transactions").select("metadata")
    .eq("reference", tx.reference).eq("user_id", tx.user_id).eq("service", "Social Media Market").maybeSingle();
  if (current.error) throw new Error(current.error.message);
  const base: Record<string, any> = current.data?.metadata && typeof current.data.metadata === "object"
    ? current.data.metadata : meta;
  const now = new Date();
  const attempts = Math.max(0, Number(base.socialTrackingAttempts || 0)) + 1;
  const ageMs = Math.max(0, now.getTime() - new Date(tx.created_at || now.toISOString()).getTime());
  const updated = {
    ...base,
    ...patch,
    socialAutoTrack: !terminal,
    socialTrackingTerminal: terminal,
    socialTrackingAttempts: attempts,
    socialTrackingLeaseUntil: null,
    lastSocialStatusCheckAt: now.toISOString(),
    socialNextCheckAt: terminal ? null : new Date(now.getTime() + intervalForAge(ageMs)).toISOString(),
  };
  const saved = await admin.from("wallet_transactions").update({ metadata: updated })
    .eq("reference", tx.reference)
    .eq("user_id", tx.user_id)
    .eq("service", "Social Media Market");
  if (saved.error) throw new Error(saved.error.message);
  return updated;
}
async function claimSocialOrder(admin: any, tx: any) {
  const meta: Record<string, any> = tx.metadata || {};
  const dueAt = str(meta.socialNextCheckAt);
  if (!dueAt || !Number.isFinite(Date.parse(dueAt)) || Date.parse(dueAt) > Date.now()) return false;
  const leaseUntil = new Date(Date.now() + 110 * 1000).toISOString();
  const claimedMetadata = {
    ...meta,
    socialTrackingLeaseUntil: leaseUntil,
    socialNextCheckAt: leaseUntil,
  };
  const claimed = await admin.from("wallet_transactions")
    .update({ metadata: claimedMetadata })
    .eq("reference", tx.reference)
    .eq("user_id", tx.user_id)
    .eq("service", "Social Media Market")
    .eq("metadata->>socialNextCheckAt", dueAt)
    .select("reference")
    .maybeSingle();
  if (claimed.error) throw new Error(claimed.error.message);
  return !!claimed.data;
}
async function processSocialOrder(admin: any, tx: any, gsubzKey: string) {
  const meta: Record<string, any> = tx.metadata || {};
  const reference = str(tx.reference);
  const requestId = str(meta.providerRequestID);
  const quantity = Number(meta.quantity || 0);
  if (!/^SPKDIG-[A-Za-z0-9_-]{8,100}$/.test(reference)
      || !/^SPKDIG-[A-Za-z0-9_-]{8,100}$/.test(requestId)
      || !Number.isSafeInteger(quantity) || quantity < 1) {
    await saveTrackingState(admin, tx, meta, {
      socialTrackingState: "needs_review",
      socialTrackingIssue: "Missing or invalid supplier tracking details",
    }, true);
    return "needs_review";
  }
  const ageMs = Math.max(0, Date.now() - new Date(tx.created_at || Date.now()).getTime());
  if (ageMs > 7 * 24 * 60 * 60 * 1000) {
    await saveTrackingState(admin, tx, meta, {
      socialTrackingState: "needs_review",
      socialTrackingIssue: "Automatic tracking window ended; manual review is required",
    }, true);
    return "needs_review";
  }

  let checked: any;
  try {
    const savedTransactionId = str(meta.provider_transaction_id ?? meta.providerTransactionID
      ?? meta.provider_response?.transactionID ?? meta.provider_response?.data?.transactionID);
    checked = await providerPost(gsubzKey, requestId, savedTransactionId);
  } catch (error) {
    await saveTrackingState(admin, tx, meta, {
      socialTrackingState: "retrying",
      socialTrackingLastError: error instanceof Error ? error.message.slice(0, 220) : "Supplier status request failed",
    });
    return "retrying";
  }

  const provider = checked.data;
  const paymentStatus = statusOf(provider);
  const providerSuccess = socialPaymentSuccess(paymentStatus);
  const providerFailure = socialPaymentFailure(paymentStatus);
  const order = socialOrderOf(provider);
  const orderStatus = socialOrderStatus(order);
  const progress = socialOrderProgress(order, quantity);
  const progressPatch = {
    ...(provider && typeof provider === "object" ? { provider_verification: provider } : {}),
    ...(progress ? { socialOrderProgress: progress } : {}),
    socialTrackingLastHttpStatus: Number(checked.response.status),
  };

  // GSubz may return HTTP 200 with code 404 / TRANSACTION_FAILED when its requestID lookup cannot find a record. This is inconclusive, not proof of failure. Never refund from this response.
  if (gsubzLookupNotFound(provider, checked.response.status)) {
    await saveTrackingState(admin, tx, meta, { ...progressPatch, socialTrackingState: "verification_not_found", socialTrackingIssue: "GSubz requestID verification returned not-found; this is inconclusive, not a failed payment. Automatic refund blocked." });
    return "retrying";
  }

  // Order-level refund requires a successful supplier verification and proof
  // that the complete requested quantity remains undelivered.
  if (checked.response.ok && order && socialOrderHasNoDelivery(order, quantity)) {
    const refund = await admin.rpc("sparkle_social_refund_order", {
      p_user_id: tx.user_id,
      p_reference: reference,
      p_provider_order: order,
      p_reason: "Scheduled supplier verification proved that the full social order was undelivered",
    });
    if (refund.error || refund.data?.success !== true) {
      await saveTrackingState(admin, tx, meta, {
        ...progressPatch,
        socialTrackingState: "needs_review",
        socialTrackingIssue: refund.data?.error || refund.error?.message || "Supplier refund proof could not be reconciled",
      });
      return "needs_review";
    }
    await saveTrackingState(admin, tx, meta, {
      ...progressPatch,
      socialTrackingState: "refunded",
      socialRefundReference: refund.data.reference || null,
      socialRefundAmount: Number(refund.data.amount || tx.amount),
    }, true);
    return "refunded";
  }

  const unresolvedOrderFailure = !!order && [
    "partial", "partially_completed", "partially_complete",
    "cancelled", "canceled", "failed", "failure", "error", "rejected", "refunded",
  ].includes(orderStatus);

  // An accepted transaction must settle its reservation even where delivery
  // is partial or needs review. It does not trigger a refund.
  if (checked.response.ok && providerSuccess && String(tx.status).toLowerCase() === "pending") {
    const rawActualCost = provider?.amountPaid ?? provider?.amount
      ?? provider?.data?.amountPaid ?? provider?.data?.amount
      ?? provider?.content?.amountPaid ?? provider?.content?.amount ?? null;
    const actualCost = rawActualCost === null || rawActualCost === undefined || String(rawActualCost).trim() === ""
      ? NaN : Number(String(rawActualCost).replace(/[,₦\\s]/g, ""));
    if (meta.quotedSupplierCostSource === "normal_price_ceiling") {
      const ceiling = Number(meta.quotedSupplierCost);
      if (!Number.isFinite(actualCost) || actualCost <= 0 || !Number.isFinite(ceiling) || ceiling <= 0 || actualCost > ceiling + 0.02) {
        await saveTrackingState(admin, tx, meta, {
          ...progressPatch,
          socialTrackingState: "needs_review",
          socialTrackingIssue: "GSubz did not return an exact API cost within the published-price ceiling; settlement is held to prevent an overcharge.",
        });
        return "needs_review";
      }
    }
    const reserved = Number(meta.reservedAmount || tx.amount);
    const finalAmount = retailFromSupplier(actualCost, Number(meta.quotedRetail || tx.amount), reserved);
    const settled = await admin.rpc("sparkle_digital_wallet_action", {
      p_user_id: tx.user_id,
      p_action: "success",
      p_reference: reference,
      p_amount: finalAmount,
      p_service: "Social Media Market",
      p_metadata: {
        status_checked: true,
        provider_verification: provider,
        actual_supplier_cost: Number.isFinite(actualCost) ? actualCost : null,
        final_customer_charge: finalAmount,
        ...(progress ? { socialOrderProgress: progress } : {}),
        socialTrackingState: unresolvedOrderFailure ? "needs_review" : "processing",
      },
    });
    if (settled.error || settled.data?.success !== true) {
      await saveTrackingState(admin, tx, meta, {
        ...progressPatch,
        socialTrackingState: "needs_review",
        socialTrackingIssue: settled.data?.error || settled.error?.message || "Confirmed payment could not be settled",
      });
      return "needs_review";
    }
  }

  // A verified failed supplier transaction with no order is transaction-level
  // proof; an HTTP error by itself is never sufficient evidence for a refund.
  if (checked.response.ok && providerFailure && !order) {
    const refund = await admin.rpc("sparkle_social_refund_order", {
      p_user_id: tx.user_id,
      p_reference: reference,
      p_provider_order: { status: "failed", source: "transaction", verificationStatus: paymentStatus },
      p_reason: "Scheduled supplier requestID verification confirmed transaction failure",
    });
    if (refund.error || refund.data?.success !== true) {
      await saveTrackingState(admin, tx, meta, {
        ...progressPatch,
        socialTrackingState: "needs_review",
        socialTrackingIssue: refund.data?.error || refund.error?.message || "Transaction failure refund needs reconciliation",
      });
      return "needs_review";
    }
    await saveTrackingState(admin, tx, meta, {
      ...progressPatch,
      socialTrackingState: "refunded",
      socialRefundReference: refund.data.reference || null,
      socialRefundAmount: Number(refund.data.amount || tx.amount),
    }, true);
    return "refunded";
  }

  if (checked.response.ok && providerSuccess && socialOrderComplete(order, progress)) {
    await saveTrackingState(admin, tx, meta, {
      ...progressPatch,
      socialTrackingState: "completed",
      socialTrackingIssue: null,
    }, true);
    return "completed";
  }

  if (unresolvedOrderFailure || (checked.response.ok && providerFailure)) {
    await saveTrackingState(admin, tx, meta, {
      ...progressPatch,
      socialTrackingState: "needs_review",
      socialTrackingIssue: "Supplier reports a partial or failed order without proof that the full quantity was undelivered",
    });
    return "needs_review";
  }

  await saveTrackingState(admin, tx, meta, {
    ...progressPatch,
    socialTrackingState: checked.response.ok && providerSuccess ? "processing" : "retrying",
    socialTrackingIssue: null,
  });
  return checked.response.ok && providerSuccess ? "processing" : "retrying";
}


function numericProviderValue(...values: unknown[]): number {
  for (const value of values) {
    if (value === null || value === undefined || String(value).trim() === "") continue;
    const number = Number(String(value).replace(/[,₦\s]/g, ""));
    if (Number.isFinite(number)) return number;
  }
  return NaN;
}
function providerShowsDataCharge(data: any): boolean {
  const status = statusOf(data);
  if (isSuccess(status)) return true;
  const paid = numericProviderValue(
    data?.amountPaid, data?.amount_paid, data?.paid_amount,
    data?.data?.amountPaid, data?.data?.amount_paid,
    data?.content?.amountPaid, data?.data?.content?.amountPaid
  );
  if (Number.isFinite(paid) && paid > 0) return true;
  const before = numericProviderValue(
    data?.initialBalance, data?.initial_balance,
    data?.data?.initialBalance, data?.content?.initialBalance,
    data?.data?.content?.initialBalance
  );
  const after = numericProviderValue(
    data?.finalBalance, data?.final_balance,
    data?.data?.finalBalance, data?.content?.finalBalance,
    data?.data?.content?.finalBalance
  );
  return Number.isFinite(before) && Number.isFinite(after) && before > after;
}
function isDefinitiveDataFailure(status: string): boolean {
  return [
    "failed", "failure", "rejected", "cancelled", "canceled",
    "transaction_failed", "transaction_failure",
  ].includes(status);
}
function pendingDataRetryDelay(attempt: number) {
  if (attempt <= 1) return 60_000;
  if (attempt <= 3) return 2 * 60_000;
  if (attempt <= 8) return 5 * 60_000;
  if (attempt <= 20) return 10 * 60_000;
  return 15 * 60_000;
}

async function saveDataTrackingState(admin: any, tx: any, provider: any, state: string, issue = "", delayMs = 30_000, httpStatus = 0) {
  const latest = await admin.from("wallet_transactions")
    .select("metadata,status")
    .eq("id", tx.id)
    .eq("status", "pending")
    .maybeSingle();
  if (latest.error) throw new Error(latest.error.message);
  if (!latest.data) return false;
  const base = latest.data.metadata && typeof latest.data.metadata === "object" ? latest.data.metadata : {};
  const now = new Date();
  const attempts = Math.max(0, Number(base.dataTrackingAttempts || 0)) + 1;
  const next = new Date(now.getTime() + Math.max(30_000, delayMs)).toISOString();
  const metadata = {
    ...base,
    ...(provider && typeof provider === "object" ? { provider_check: provider } : {}),
    dataTrackingState: state,
    dataTrackingIssue: issue || null,
    dataTrackingAttempts: attempts,
    dataTrackingLastCheckedAt: now.toISOString(),
    dataTrackingLastHttpStatus: httpStatus || null,
    dataTrackingLeaseUntil: null,
    dataNextCheckAt: next,
  };
  const saved = await admin.from("wallet_transactions")
    .update({ metadata })
    .eq("id", tx.id)
    .eq("status", "pending");
  if (saved.error) throw new Error(saved.error.message);
  return true;
}
async function flagDataManualReview(
  admin: any,
  tx: any,
  provider: any,
  issue: string,
  httpStatus = 0,
  countAttempt = false,
) {
  const latest = await admin.from("wallet_transactions")
    .select("metadata,status")
    .eq("id", tx.id)
    .eq("status", "pending")
    .maybeSingle();
  if (latest.error) throw new Error(latest.error.message);
  if (!latest.data) return false;
  const base = latest.data.metadata && typeof latest.data.metadata === "object"
    ? latest.data.metadata : {};
  const now = new Date();
  const currentAttempts = Math.max(0, Number(base.dataTrackingAttempts || 0));
  const metadata = {
    ...base,
    ...(provider && typeof provider === "object" ? { provider_check: provider } : {}),
    dataTrackingState: "needs_review",
    dataTrackingIssue: issue,
    dataTrackingManualReview: true,
    dataTrackingManualReviewAt: base.dataTrackingManualReviewAt || now.toISOString(),
    dataTrackingAttempts: currentAttempts + (countAttempt ? 1 : 0),
    dataTrackingLastCheckedAt: now.toISOString(),
    dataTrackingLastHttpStatus: httpStatus || null,
    dataTrackingLeaseUntil: null,
    // This is a safety backstop. The sticky manual-review flag below prevents
    // further supplier checks until an administrator explicitly resumes them.
    dataNextCheckAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString(),
  };
  const saved = await admin.from("wallet_transactions")
    .update({ metadata })
    .eq("id", tx.id)
    .eq("status", "pending");
  if (saved.error) throw new Error(saved.error.message);
  return true;
}

async function processPendingDataOrder(admin: any, tx: any, gsubzKey: string) {
  const meta: Record<string, any> = tx.metadata || {};
  const reference = str(tx.reference);

  // Once a Data order reaches manual review, do not keep querying GSubz every
  // minute or every 15 minutes. Only an administrator should resume tracking.
  if (meta.dataTrackingManualReview === true) {
    await flagDataManualReview(
      admin, tx, null,
      str(meta.dataTrackingIssue) || "This Data order is paused for manual reconciliation.",
    );
    return "needs_review";
  }
  if (!/^SPK-DT-[A-Za-z0-9_-]{8,100}$/i.test(reference)
      || lowerText(meta.provider || "gsubz") !== "gsubz") {
    await saveDataTrackingState(admin, tx, null, "needs_review", "Missing or invalid GSubz data-order reference", 5 * 60_000);
    return "needs_review";
  }

  let response: Response;
  let provider: any = null;
  let verificationReference = reference;
  try {
    const form = new FormData();
    form.append("api", gsubzKey);
    form.append("requestID", reference);
    response = await fetch("https://api.gsubz.com/api/verify/", {
      method: "POST",
      headers: { Authorization: "Bearer " + gsubzKey, Accept: "application/json" },
      body: form,
      signal: AbortSignal.timeout(15_000),
    });
    const raw = await response.text();
    try { provider = JSON.parse(raw); } catch { provider = { raw: raw.slice(0, 400) }; }

    // GSubz callback/status records can expose only the first 36 characters
    // of older Sparkle requestIDs. Try that exact prefix before transactionID.
    if (gsubzLookupNotFound(provider, response.status) && reference.length > 36) {
      verificationReference = reference.slice(0, 36);
      const shortForm = new FormData();
      shortForm.append("api", gsubzKey);
      shortForm.append("requestID", verificationReference);
      response = await fetch("https://api.gsubz.com/api/verify/", {
        method: "POST",
        headers: { Authorization: "Bearer " + gsubzKey, Accept: "application/json" },
        body: shortForm,
        signal: AbortSignal.timeout(15_000),
      });
      const shortRaw = await response.text();
      try { provider = JSON.parse(shortRaw); } catch { provider = { raw: shortRaw.slice(0, 400) }; }
    }

    // Match the manual Data checker: GSubz may index a shortened 32-character
    // request ID. This is another lookup only; a not-found response stays
    // inconclusive and must never trigger a refund.
    if (gsubzLookupNotFound(provider, response.status) && reference.length > 32) {
      verificationReference = reference.slice(0, 32);
      const prefixForm = new FormData();
      prefixForm.append("api", gsubzKey);
      prefixForm.append("requestID", verificationReference);
      response = await fetch("https://api.gsubz.com/api/verify/", {
        method: "POST",
        headers: { Authorization: "Bearer " + gsubzKey, Accept: "application/json" },
        body: prefixForm,
        signal: AbortSignal.timeout(15_000),
      });
      const prefixRaw = await response.text();
      try { provider = JSON.parse(prefixRaw); } catch { provider = { raw: prefixRaw.slice(0, 400) }; }
    }

    const savedTransactionId = str(meta.provider_transaction_id
      ?? meta.providerTransactionID
      ?? meta.provider_response?.transactionID
      ?? meta.provider_response?.data?.transactionID);
    if (gsubzLookupNotFound(provider, response.status) && savedTransactionId) {
      const byId = new FormData();
      byId.append("api", gsubzKey);
      byId.append("transactionID", savedTransactionId);
      response = await fetch("https://api.gsubz.com/api/verify/", {
        method: "POST",
        headers: { Authorization: "Bearer " + gsubzKey, Accept: "application/json" },
        body: byId,
        signal: AbortSignal.timeout(15_000),
      });
      const retryRaw = await response.text();
      try { provider = JSON.parse(retryRaw); } catch { provider = { raw: retryRaw.slice(0, 400) }; }
    }
  } catch (error) {
    const nextAttempt = Math.max(0, Number(meta.dataTrackingAttempts || 0)) + 1;
    const reason = error instanceof Error
      ? error.message.slice(0, 180)
      : "GSubz status request timed out";
    if (nextAttempt >= 20) {
      await flagDataManualReview(
        admin, tx, provider,
        "GSubz could not return a final status after 20 checks. " + reason,
        0, true,
      );
      return "needs_review";
    }
    await saveDataTrackingState(
      admin, tx, provider, "retrying",
      reason,
      pendingDataRetryDelay(nextAttempt)
    );
    return "retrying";
  }

  const status = statusOf(provider);
  const notFound = gsubzLookupNotFound(provider, response.status);
  const success = response.ok && !notFound && isSuccess(status);
  const failed = response.ok && !notFound && isDefinitiveDataFailure(status);

  // A failure label is not sufficient if the supplier also reports a charge.
  // Keep the reservation and flag it for another check instead of double-paying.
  if (failed && providerShowsDataCharge(provider)) {
    await saveDataTrackingState(
      admin, tx, provider, "needs_review",
      "GSubz returned a failure status but also reported supplier cost or a balance decrease; refund blocked pending reconciliation.",
      (5 * 60_000) - 30_000, response.status
    );
    return "needs_review";
  }

  if (!success && !failed) {
    const reason = notFound
      ? "GSubz requestID lookup returned not-found. This is inconclusive and is not a refund instruction."
      : !response.ok
        ? "GSubz verification returned HTTP " + response.status + "."
        : "GSubz has not returned a definitive final status (" + (status || "unknown") + ").";
    const checkedProvider = {
      ...(provider && typeof provider === "object" ? provider : {}),
      provider_check_reference: verificationReference,
    };
    const nextAttempt = Math.max(0, Number(meta.dataTrackingAttempts || 0)) + 1;
    if (nextAttempt >= 20) {
      await flagDataManualReview(
        admin, tx, checkedProvider,
        "GSubz did not provide a verifiable final Data status after 20 checks. " + reason,
        response.status, true,
      );
      return "needs_review";
    }
    await saveDataTrackingState(
      admin, tx, checkedProvider, "retrying", reason,
      pendingDataRetryDelay(nextAttempt), response.status
    );
    return "retrying";
  }

  const settled = await admin.rpc("sparkle_airtime_wallet_action", {
    p_user_id: tx.user_id,
    p_action: success ? "success" : "failure",
    p_reference: reference,
    p_amount: Number(tx.amount),
    p_service: "Data",
    p_phone: str(meta.phone),
    p_metadata: {
      ...meta,
      provider_check: provider,
      provider_check_reference: verificationReference,
      dataTrackingState: success ? "completed" : "refunded",
      dataTrackingLastCheckedAt: new Date().toISOString(),
      dataTrackingLastHttpStatus: response.status,
      reconciliation: true,
      reconciliationSource: "scheduled_pending_order_worker",
    },
  });

  if (settled.error || settled.data?.success !== true) {
    await saveDataTrackingState(
      admin, tx, provider, "needs_review",
      settled.data?.error || settled.error?.message || "Supplier status was final but wallet settlement was not confirmed.",
      (5 * 60_000) - 30_000, response.status
    );
    return "needs_review";
  }
  return success ? "completed" : "refunded";
}
function lowerText(value: unknown) { return str(value).toLowerCase(); }


Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ success: false, error: "POST required." }, 405);
  if (!(await validTrackerToken(req))) return reply({ success: false, error: "Not authorised." }, 401);

  let body: any;
  try { body = await req.json(); } catch { return reply({ success: false, error: "Invalid request body." }, 400); }
  if (str(body?.action) !== "social_tracking_worker") return reply({ success: false, error: "Unsupported worker action." }, 400);

  const url = Deno.env.get("SUPABASE_URL");
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  const gsubzKey = Deno.env.get("GSUBZ_API_KEY");
  if (!url || !serviceKey || !gsubzKey) return reply({ success: false, error: "The Social Market tracker is not configured." }, 503);

  const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
  const now = new Date().toISOString();
  const { data: orders, error } = await admin.from("wallet_transactions")
    .select("user_id,reference,amount,service,status,metadata,created_at")
    .eq("service", "Social Media Market")
    .in("status", ["pending", "successful"])
    .eq("metadata->>digitalKind", "social")
    .eq("metadata->>socialAutoTrack", "true")
    .eq("metadata->>socialTrackingTerminal", "false")
    .lte("metadata->>socialNextCheckAt", now)
    .order("created_at", { ascending: true })
    .limit(12);
  if (error) return reply({ success: false, error: "Could not load active Social Market orders." }, 500);

  const results = await Promise.all((orders || []).map(async (tx: any) => {
    try {
      // Compare-and-set the due timestamp to claim this order for one worker run.
      // A concurrent cron invocation will see the new lease and skip this record.
      const claimed = await claimSocialOrder(admin, tx);
      if (!claimed) return { state: "skipped" };
      const state = await processSocialOrder(admin, tx, gsubzKey);
      return { state };
    } catch (e) {
      return { state: "error", error: e instanceof Error ? e.message.slice(0, 180) : "Unexpected tracking error" };
    }
  }));
  const counts: Record<string, number> = {};
  for (const item of results) counts[item.state] = (counts[item.state] || 0) + 1;

  // Reconcile provider-timeout Data reservations every minute as well.
  const claimedData = await admin.rpc("sparkle_claim_pending_data_orders", {
    p_limit: 5,
    p_lease_seconds: 90,
  });
  if (claimedData.error) {
    return reply({ success: false, error: "Could not claim pending Data orders.", socialChecked: results.length, counts }, 500);
  }
  const dataResults = await Promise.all((claimedData.data || []).map(async (tx: any) => {
    try {
      const state = await processPendingDataOrder(admin, tx, gsubzKey);
      return { state };
    } catch (e) {
      return { state: "error", error: e instanceof Error ? e.message.slice(0, 180) : "Unexpected Data reconciliation error" };
    }
  }));
  const dataCounts: Record<string, number> = {};
  for (const item of dataResults) dataCounts[item.state] = (dataCounts[item.state] || 0) + 1;
  return reply({
    success: true,
    socialChecked: results.length,
    socialCounts: counts,
    dataChecked: dataResults.length,
    dataCounts,
    checkedAt: now,
  });
});
