import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};
function reply(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: cors });
}
function str(v: unknown) { return String(v ?? "").trim(); }
function int(v: unknown, fallback: number, min: number, max: number) {
  const n = Number(v);
  return Number.isSafeInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return reply({ success: false, error: "POST required" }, 405);

  const authorization = req.headers.get("Authorization");
  if (!authorization?.startsWith("Bearer ")) return reply({ success: false, error: "Sign in to Sparkle first." }, 401);
  const url = Deno.env.get("SUPABASE_URL");
  const anon = Deno.env.get("SUPABASE_ANON_KEY");
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
  if (!url || !anon || !service) return reply({ success: false, error: "Admin service is not configured." }, 503);

  const authClient = createClient(url, anon, {
    global: { headers: { Authorization: authorization } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: authData, error: authError } = await authClient.auth.getUser();
  const actor = authData?.user;
  if (authError || !actor) return reply({ success: false, error: "Your session has expired. Sign in again." }, 401);

  // Keep the owner identity scoped to sensitive administrator actions.
  // Other authenticated accounts with the admin role retain their existing tools.
  const OWNER_ADMIN_ID = "ca9af56e-567f-40b7-ab08-17503089a0d2";

  const admin = createClient(url, service, { auth: { persistSession: false, autoRefreshToken: false } });
  const { data: actorProfile, error: roleError } = await admin
    .from("profiles").select("id, email, username, role").eq("id", actor.id).maybeSingle();
  if (roleError || actorProfile?.role !== "admin") {
    return reply({ success: false, error: "Administrator access required." }, 403);
  }

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return reply({ success: false, error: "Invalid request body." }, 400); }
  const action = str(body.action);

  try {
    if (action === "dashboard") {
      const [users, walletRows, txRows, recentRows] = await Promise.all([
        admin.from("profiles").select("id", { count: "exact", head: true }),
        admin.from("wallets").select("balance"),
        admin.from("wallet_transactions").select("id", { count: "exact", head: true }),
        admin.from("wallet_transactions").select("id,user_id,type,amount,service,reference,status,created_at").order("created_at", { ascending: false }).limit(8),
      ]);
      if (users.error || walletRows.error || txRows.error || recentRows.error) throw new Error("Could not load all dashboard summaries.");
      const walletBalances = (walletRows.data || []).map((x: any) => Number(x.balance || 0));
      const totalWalletBalance = Math.round(walletBalances.reduce((sum: number, x: number) => sum + (Number.isFinite(x) ? x : 0), 0) * 100) / 100;
      return reply({ success: true, admin: { email: actor.email, username: actorProfile.username }, stats: {
        customers: users.count || 0, wallets: walletBalances.length, totalWalletBalance,
        transactionCount: txRows.count || 0
      }, recentTransactions: recentRows.data || [] });
    }


    if (action === "daily_profit") {
      if (actor.id !== OWNER_ADMIN_ID) {
        return reply({ success: false, error: "Daily profit reports are restricted to the Sparkle owner." }, 403);
      }
      const fromDate = str(body.from_date);
      const toDate = str(body.to_date);
      const validDate = (value: string) => {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
        const parsed = new Date(value + "T00:00:00.000Z");
        return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
      };
      if (!validDate(fromDate) || !validDate(toDate)) {
        return reply({ success: false, error: "Choose valid start and end dates." }, 400);
      }
      const fromMs = Date.parse(fromDate + "T00:00:00Z");
      const toMs = Date.parse(toDate + "T00:00:00Z");
      if (toMs < fromMs || (toMs - fromMs) / 86400000 > 365) {
        return reply({ success: false, error: "Choose a date range of up to 366 days." }, 400);
      }
      const { data, error } = await admin.rpc("sparkle_admin_daily_profit", {
        p_from_date: fromDate,
        p_to_date: toDate
      });
      if (error) {
        console.error("[sparkle-admin-daily-profit]", error);
        return reply({ success: false, error: "Daily profit could not be calculated. Please refresh and try again." }, 500);
      }
      return reply({ success: true, from_date: fromDate, to_date: toDate, days: data || [] });
    }

    if (action === "users") {
      const page = int(body.page, 1, 1, 100000);
      const limit = int(body.limit, 50, 1, 100);
      const search = str(body.search).slice(0, 100);
      let query = admin.from("profiles")
        .select("id,email,username,full_name,first_name,last_name,phone,role,created_at")
        .order("created_at", { ascending: false })
        .range((page - 1) * limit, (page * limit) - 1);
      if (search) query = query.ilike("email", "%" + search.replace(/[%_,]/g, "") + "%");
      const { data, error, count } = await query;
      if (error) throw new Error("Could not load customer list.");
      const ids = (data || []).map((p: any) => p.id);
      const wallets = ids.length
        ? await admin.from("wallets").select("user_id,balance,updated_at").in("user_id", ids)
        : { data: [], error: null };
      if (wallets.error) throw new Error("Could not load customer wallet balances.");
      const byId = new Map((wallets.data || []).map((w: any) => [w.user_id, w]));
      // Read email confirmation from Supabase Auth, not from editable profile data.
      const usersWithVerification = await Promise.all((data || []).map(async (p: any) => {
        let emailVerified: boolean | null = null;
        try {
          const { data: authRecord, error: authLookupError } = await admin.auth.admin.getUserById(p.id);
          if (!authLookupError && authRecord?.user) {
            emailVerified = Boolean(authRecord.user.email_confirmed_at || authRecord.user.confirmed_at);
          }
        } catch (_) {
          // Unknown is kept distinct from a confirmed-unverified account.
        }
        return { ...p, email_verified: emailVerified, wallet: byId.get(p.id) || null };
      }));
      return reply({ success: true, users: usersWithVerification, page, limit, total: count ?? null });
    }

    if (action === "delete_unverified_user") {
      const targetId = str(body.user_id);
      if (!/^[0-9a-f-]{36}$/i.test(targetId) || body.confirmation !== "DELETE") {
        return reply({ success: false, error: "Confirm deletion and choose a valid customer account." }, 400);
      }
      if (targetId === actor.id) {
        return reply({ success: false, error: "You cannot delete your own administrator account." }, 409);
      }

      const { data: targetProfile, error: profileError } = await admin
        .from("profiles").select("id,email,role,created_at").eq("id", targetId).maybeSingle();
      if (profileError) throw new Error("Could not verify the selected customer account.");
      if (!targetProfile) return reply({ success: false, error: "Customer account not found." }, 404);
      if (targetProfile.role !== "customer") {
        return reply({ success: false, error: "Only customer accounts can be deleted here." }, 409);
      }

      // Verification must come from Supabase Auth, never editable profile fields.
      const { data: authRecord, error: authLookupError } = await admin.auth.admin.getUserById(targetId);
      if (authLookupError || !authRecord?.user) {
        return reply({ success: false, error: "Could not verify this account's authentication record." }, 409);
      }
      const targetAuthUser = authRecord.user;
      if (!targetAuthUser.email) {
        return reply({ success: false, error: "This account has no email address to verify; it was not deleted." }, 409);
      }
      if (targetAuthUser.email_confirmed_at || targetAuthUser.confirmed_at) {
        return reply({ success: false, error: "This customer's email is verified. Verified accounts cannot be deleted from this action." }, 409);
      }

      const wallet = await admin.from("wallets").select("balance").eq("user_id", targetId).maybeSingle();
      if (wallet.error) throw new Error("Could not check the customer's wallet. No deletion was performed.");
      const walletBalance = Number(wallet.data?.balance || 0);
      if (!Number.isFinite(walletBalance) || Math.abs(walletBalance) > 0.000001) {
        return reply({ success: false, error: "This account has a non-zero wallet balance. It must be reviewed instead of deleted." }, 409);
      }

      // Preserve every financial, payment, purchase, virtual-number, and referral record.
      const activityChecks = await Promise.all([
        admin.from("wallet_transactions").select("user_id", { count: "exact", head: true }).eq("user_id", targetId),
        admin.from("wallet_transaction").select("user_id", { count: "exact", head: true }).eq("user_id", targetId),
        admin.from("sparkle_sms_otp_orders").select("user_id", { count: "exact", head: true }).eq("user_id", targetId),
        admin.from("sparkle_fleexa_smsotp_orders").select("user_id", { count: "exact", head: true }).eq("user_id", targetId),
        admin.from("sparkle_recharge_pin_orders").select("user_id", { count: "exact", head: true }).eq("user_id", targetId),
        admin.from("sparkle_referral_withdrawals").select("user_id", { count: "exact", head: true }).eq("user_id", targetId),
        admin.from("sparkle_referral_rewards").select("referrer_user_id", { count: "exact", head: true }).eq("referrer_user_id", targetId),
        admin.from("sparkle_referral_rewards").select("referred_user_id", { count: "exact", head: true }).eq("referred_user_id", targetId),
        admin.from("paystack_dedicated_accounts").select("user_id", { count: "exact", head: true }).eq("user_id", targetId),
      ]);
      if (activityChecks.some((check: any) => check.error)) {
        throw new Error("Could not verify all account activity. No deletion was performed.");
      }
      const activityLabels = [
        "wallet transactions", "legacy wallet transactions", "Virtual Number orders",
        "legacy Virtual Number orders", "recharge PIN orders", "referral withdrawals",
        "referral rewards earned", "referral reward history", "Paystack dedicated account"
      ];
      const activity = activityChecks
        .map((check: any, index: number) => ({ name: activityLabels[index], count: Number(check.count || 0) }))
        .filter((item: any) => item.count > 0);
      if (activity.length) {
        return reply({
          success: false,
          error: "This account has financial or service history and cannot be deleted. Its records have been kept.",
          blocked_by: activity
        }, 409);
      }

      // Delete the Auth identity first. If Supabase rejects it (for example, due to owned Storage files),
      // no local account data is removed.
      const { error: deleteAuthError } = await admin.auth.admin.deleteUser(targetId);
      if (deleteAuthError) {
        return reply({ success: false, error: deleteAuthError.message || "Supabase could not delete this account." }, 409);
      }

      // This project stores some account tables without Auth foreign keys, so clean only
      // zero-value wallet/profile and non-financial account data after the Auth deletion.
      const cleanup = await Promise.all([
        admin.from("sparkle_notifications").delete().eq("user_id", targetId),
        admin.from("sparkle_transaction_pins").delete().eq("user_id", targetId),
        admin.from("wallets").delete().eq("user_id", targetId),
        admin.from("profiles").delete().eq("id", targetId),
      ]);
      const cleanupComplete = cleanup.every((result: any) => !result.error);
      const { error: auditError } = await admin.from("sparkle_admin_audit_logs").insert({
        actor_user_id: actor.id,
        action: "delete_unverified_user",
        target_user_id: targetId,
        details: {
          target_email: targetAuthUser.email,
          account_created_at: targetAuthUser.created_at || targetProfile.created_at || null,
          deleted_auth_user: true,
          wallet_balance_at_deletion: walletBalance,
          cleanup_complete: cleanupComplete
        }
      });
      return reply({
        success: true,
        user_id: targetId,
        email: targetAuthUser.email,
        cleanup_complete: cleanupComplete,
        audit_logged: !auditError
      });
    }

    if (action === "data_manual_reviews") {
      const { data, error } = await admin.from("wallet_transactions")
        .select("id,user_id,amount,reference,status,metadata,created_at")
        .eq("service", "Data")
        .eq("status", "pending")
        .eq("metadata->>dataTrackingManualReview", "true")
        .order("created_at", { ascending: false })
        .limit(50);
      if (error) throw new Error("Could not load Data orders awaiting manual review.");
      const ids = [...new Set((data || []).map((x: any) => x.user_id))];
      const profiles = ids.length
        ? await admin.from("profiles").select("id,email").in("id", ids)
        : { data: [], error: null };
      if (profiles.error) throw new Error("Could not load customer details for pending Data reviews.");
      const byId = new Map((profiles.data || []).map((p: any) => [p.id, p]));
      return reply({
        success: true,
        orders: (data || []).map((x: any) => ({ ...x, customer: byId.get(x.user_id) || null }))
      });
    }

    if (action === "resume_data_tracking") {
      if (actor.id !== OWNER_ADMIN_ID) {
        return reply({ success: false, error: "Only the Sparkle owner can resume a Data order from manual review." }, 403);
      }
      const reference = str(body.reference);
      if (!/^SPK-DT-[A-Za-z0-9_-]{8,100}$/i.test(reference)) {
        return reply({ success: false, error: "Choose a valid Sparkle Data transaction reference." }, 400);
      }
      const { data: tx, error: txError } = await admin.from("wallet_transactions")
        .select("id,user_id,amount,reference,status,service,metadata")
        .eq("reference", reference)
        .eq("service", "Data")
        .maybeSingle();
      if (txError) throw new Error("Could not load the selected Data transaction.");
      if (!tx) return reply({ success: false, error: "Data transaction not found." }, 404);
      if (String(tx.status).toLowerCase() !== "pending") {
        return reply({ success: false, error: "Only pending Data transactions can be resumed. No wallet balance was changed." }, 409);
      }
      const current = tx.metadata && typeof tx.metadata === "object" ? tx.metadata : {};
      if (current.dataTrackingManualReview !== true) {
        return reply({ success: false, error: "This Data transaction is no longer marked for manual review." }, 409);
      }
      const now = new Date().toISOString();
      const previousAttempts = Math.max(0, Number(current.dataTrackingAttempts || 0));
      const metadata = {
        ...current,
        dataTrackingPreviousManualReview: {
          issue: str(current.dataTrackingIssue),
          attempts: previousAttempts,
          markedAt: current.dataTrackingManualReviewAt || null
        },
        dataTrackingManualReview: false,
        dataTrackingManualReviewResumedAt: now,
        dataTrackingManualReviewResumedBy: actor.id,
        dataTrackingManualReviewResumes: Math.max(0, Number(current.dataTrackingManualReviewResumes || 0)) + 1,
        dataTrackingAttempts: 0,
        dataTrackingState: "retrying",
        dataTrackingIssue: null,
        dataTrackingLeaseUntil: null,
        dataNextCheckAt: now
      };
      const { data: updated, error: updateError } = await admin.from("wallet_transactions")
        .update({ metadata })
        .eq("id", tx.id)
        .eq("user_id", tx.user_id)
        .eq("status", "pending")
        .eq("metadata->>dataTrackingManualReview", "true")
        .select("id")
        .maybeSingle();
      if (updateError) throw new Error("Could not resume supplier verification for this Data transaction.");
      if (!updated) return reply({ success: false, error: "This Data transaction changed before it could be resumed. Refresh and review it again." }, 409);
      const { error: auditError } = await admin.from("sparkle_admin_audit_logs").insert({
        actor_user_id: actor.id,
        action: "resume_data_tracking",
        target_user_id: tx.user_id,
        details: {
          reference,
          previous_attempts: previousAttempts,
          previous_issue: str(current.dataTrackingIssue),
          resumed_at: now
        }
      });
      return reply({ success: true, reference, resumed_at: now, audit_logged: !auditError });
    }

    if (action === "transactions") {
      const page = int(body.page, 1, 1, 100000);
      const limit = int(body.limit, 50, 1, 100);
      const userId = str(body.user_id);
      let query = admin.from("wallet_transactions")
        .select("id,user_id,type,amount,service,reference,status,metadata,created_at", { count: "exact" })
        .order("created_at", { ascending: false })
        .range((page - 1) * limit, (page * limit) - 1);
      if (userId) query = query.eq("user_id", userId);
      const { data, error, count } = await query;
      if (error) throw new Error("Could not load transaction history.");
      const ids = [...new Set((data || []).map((x: any) => x.user_id))];
      const profiles = ids.length
        ? await admin.from("profiles").select("id,email,username,full_name").in("id", ids)
        : { data: [], error: null };
      if (profiles.error) throw new Error("Could not load transaction account details.");
      const byId = new Map((profiles.data || []).map((p: any) => [p.id, p]));
      return reply({ success: true, transactions: (data || []).map((x: any) => ({ ...x, customer: byId.get(x.user_id) || null })), page, limit, total: count ?? null });
    }

    if (action === "user_detail") {
      const targetId = str(body.user_id);
      if (!/^[0-9a-f-]{36}$/i.test(targetId)) return reply({ success: false, error: "Choose a valid customer." }, 400);
      const [profile, wallet, transactions] = await Promise.all([
        admin.from("profiles").select("id,email,username,full_name,first_name,last_name,phone,role,created_at").eq("id", targetId).maybeSingle(),
        admin.from("wallets").select("user_id,balance,updated_at").eq("user_id", targetId).maybeSingle(),
        admin.from("wallet_transactions").select("id,type,amount,service,reference,status,metadata,created_at").eq("user_id", targetId).order("created_at", { ascending: false }).limit(50),
      ]);
      if (profile.error || wallet.error || transactions.error) throw new Error("Could not load this customer.");
      if (!profile.data) return reply({ success: false, error: "Customer not found." }, 404);
      let emailVerified: boolean | null = null;
      try {
        const { data: authRecord, error: authLookupError } = await admin.auth.admin.getUserById(targetId);
        if (!authLookupError && authRecord?.user) {
          emailVerified = Boolean(authRecord.user.email_confirmed_at || authRecord.user.confirmed_at);
        }
      } catch (_) {
        // Keep auth lookup failures visibly unknown rather than falsely unverified.
      }
      return reply({ success: true, profile: { ...profile.data, email_verified: emailVerified }, wallet: wallet.data, transactions: transactions.data || [] });
    }

    if (action === "set_role") {
      const targetId = str(body.user_id);
      const role = str(body.role);
      if (!/^[0-9a-f-]{36}$/i.test(targetId) || !["admin", "customer"].includes(role)) {
        return reply({ success: false, error: "Invalid account or role." }, 400);
      }
      // The Sparkle owner is the only account permitted to hold administrator role.
      if (role === "admin" && targetId !== OWNER_ADMIN_ID) {
        return reply({ success: false, error: "The Sparkle owner is the only permitted administrator." }, 403);
      }
      if (targetId === actor.id && role !== "admin") return reply({ success: false, error: "You cannot remove your own administrator access here." }, 409);
      const { data: target, error: targetError } = await admin.from("profiles").select("id,email,role").eq("id", targetId).maybeSingle();
      if (targetError || !target) return reply({ success: false, error: "Customer not found." }, 404);
      const { error } = await admin.from("profiles").update({ role }).eq("id", targetId);
      if (error) throw new Error("Could not update customer role.");
      await admin.from("sparkle_admin_audit_logs").insert({
        actor_user_id: actor.id, action: "set_role", target_user_id: targetId,
        details: { previous_role: target.role, new_role: role, target_email: target.email }
      });
      return reply({ success: true, user_id: targetId, role });
    }

    if (action === "wallet_adjust") {
      if (actor.id !== OWNER_ADMIN_ID) {
        return reply({ success: false, error: "Only the Sparkle owner can make manual wallet adjustments." }, 403);
      }
      // A valid owner session alone is not enough for money-changing actions.
      // Require a verified second factor (AAL2) before any manual wallet credit/debit.
      // getUser() above has already validated this exact bearer token with Supabase.
      // Read AAL from that validated JWT: getAuthenticatorAssuranceLevel() relies on
      // a locally stored session, which this server-side client intentionally does not keep.
      let tokenAal = "";
      try {
        const jwt = authorization.slice("Bearer ".length);
        const payloadPart = jwt.split(".")[1];
        if (!payloadPart) throw new Error("Missing JWT payload");
        const normalized = payloadPart.replace(/-/g, "+").replace(/_/g, "/");
        const decoded = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="));
        const claims = JSON.parse(decoded);
        tokenAal = String(claims.aal || "");
      } catch (_) {
        tokenAal = "";
      }
      if (tokenAal !== "aal2") {
        return reply({
          success: false,
          error: "Authenticator verification is required for this admin session. Complete the authenticator check in Admin, then try again."
        }, 403);
      }

      const targetId = str(body.user_id);
      const amount = Number(body.amount);
      const reason = str(body.reason);
      if (!/^[0-9a-f-]{36}$/i.test(targetId) || !Number.isFinite(amount) || Math.round(amount * 100) !== amount * 100 || amount === 0 || Math.abs(amount) > 10000000 || reason.length < 4 || reason.length > 240) {
        return reply({ success: false, error: "Enter a valid customer, amount, and reason. Maximum adjustment is ₦10,000,000." }, 400);
      }
      const { data, error } = await admin.rpc("sparkle_admin_adjust_wallet", {
        p_admin_id: actor.id, p_target_user_id: targetId, p_amount: amount, p_reason: reason
      });
      if (error) return reply({ success: false, error: error.message || "Wallet adjustment was not completed." }, 409);
      await admin.from("sparkle_admin_audit_logs").insert({
        actor_user_id: actor.id, action: "wallet_adjust", target_user_id: targetId,
        details: { amount, reason, result: data }
      });
      return reply({ success: true, adjustment: data });
    }

    if (action === "number_rate_overrides") {
      let query = admin.from("sparkle_number_delivery_rate_overrides")
        .select("id,service,country,operator,rate_percent,expires_at,note,created_by,created_at,updated_at")
        .order("updated_at", { ascending: false });
      const serviceFilter = str(body.service).toLowerCase();
      const countryFilter = str(body.country).toLowerCase();
      if (serviceFilter) query = query.eq("service", serviceFilter);
      if (countryFilter) {
        const canonical = countryFilter === "canada" ? "ca"
          : ["usa", "united-states"].includes(countryFilter) ? "us"
          : countryFilter === "germany" ? "de" : countryFilter;
        query = query.eq("country", canonical);
      }
      const { data, error } = await query;
      if (error) throw new Error("Could not load manual delivery-rate overrides.");
      return reply({ success: true, overrides: data || [] });
    }

    if (action === "number_rate_override_save") {
      const serviceCode = str(body.service).toLowerCase();
      const rawCountry = str(body.country).toLowerCase().replace(/[_\\s]+/g, "-");
      const countryCode = ["canada", "ca"].includes(rawCountry) ? "ca"
        : ["usa", "us", "united-states"].includes(rawCountry) ? "us"
        : ["germany", "de"].includes(rawCountry) ? "de" : rawCountry;
      const operatorCode = str(body.operator).toLowerCase();
      const rawRate = str(body.rate_percent);
      const rate = rawRate ? Number(rawRate) : NaN;
      const note = str(body.note).slice(0, 240);
      if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(serviceCode)
          || !/^[a-z0-9][a-z0-9-]{1,39}$/.test(countryCode)
          || !/^[a-z0-9._-]{1,80}$/.test(operatorCode)
          || !Number.isFinite(rate) || rate < 0 || rate > 100) {
        return reply({ success: false, error: "Enter a valid service, country, operator, and delivery rate from 0–100%." }, 400);
      }
      const savedAt = new Date();
      const expiry = new Date(savedAt.getTime() + 30 * 24 * 60 * 60 * 1000);
      const row = {
        service: serviceCode,
        country: countryCode,
        operator: operatorCode,
        rate_percent: Number(rate.toFixed(2)),
        expires_at: expiry.toISOString(),
        note: note || null,
        created_by: actor.id,
        updated_at: savedAt.toISOString(),
      };
      const { data, error } = await admin.from("sparkle_number_delivery_rate_overrides")
        .upsert(row, { onConflict: "service,country,operator" })
        .select("id,service,country,operator,rate_percent,expires_at,note,created_by,created_at,updated_at")
        .single();
      if (error) throw new Error("Could not save this manual delivery-rate override.");
      await admin.from("sparkle_admin_audit_logs").insert({
        actor_user_id: actor.id,
        action: "number_delivery_rate_override_saved",
        details: { service: serviceCode, country: countryCode, operator: operatorCode,
          rate_percent: row.rate_percent, expires_at: row.expires_at, validity_days: 30 }
      });
      return reply({ success: true, override: data });
    }

    if (action === "number_rate_override_delete") {
      const id = str(body.id);
      if (!/^[0-9a-f-]{36}$/i.test(id)) return reply({ success: false, error: "Choose a valid manual rate override." }, 400);
      const { data, error } = await admin.from("sparkle_number_delivery_rate_overrides")
        .delete().eq("id", id)
        .select("id,service,country,operator,rate_percent").maybeSingle();
      if (error) throw new Error("Could not delete this manual delivery-rate override.");
      if (!data) return reply({ success: false, error: "Manual delivery-rate override not found." }, 404);
      await admin.from("sparkle_admin_audit_logs").insert({
        actor_user_id: actor.id,
        action: "number_delivery_rate_override_deleted",
        details: data
      });
      return reply({ success: true });
    }

    if (action === "audit_logs") {
      const limit = int(body.limit, 50, 1, 100);
      const { data, error } = await admin.from("sparkle_admin_audit_logs")
        .select("id,actor_user_id,action,target_user_id,details,created_at")
        .order("created_at", { ascending: false }).limit(limit);
      if (error) throw new Error("Could not load admin audit log.");
      return reply({ success: true, logs: data || [] });
    }

    return reply({ success: false, error: "Unsupported admin action." }, 400);
  } catch (error) {
    return reply({ success: false, error: error instanceof Error ? error.message : "Admin request failed." }, 500);
  }
});