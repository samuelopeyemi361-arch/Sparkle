import { createClient } from "npm:@supabase/supabase-js@2";

const OWNER_ID = "ca9af56e-567f-40b7-ab08-17503089a0d2";
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Content-Type": "application/json",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: cors });
const clean = (value: unknown, max = 500) => String(value ?? "").replace(/[\r\n\t]+/g, " ").trim().slice(0, max);
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
}[char] || char));
const validEmail = (value: string) => value.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
const projectUrl = Deno.env.get("SUPABASE_URL") || "";
const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const resendKey = Deno.env.get("RESEND_API_KEY") || "";
const sender = Deno.env.get("BROADCAST_FROM_EMAIL") || Deno.env.get("SUPPLIER_ALERT_FROM_EMAIL") || "";
function getBrandedSender(value: string) {
  const match = value.match(/<([^<>]+)>/);
  const address = (match?.[1] || value).trim().replace(/^["']|["']$/g, "");
  return validEmail(address) ? `TheSparkle <${address}>` : "";
}
const fromHeader = getBrandedSender(sender);
const siteUrl = (Deno.env.get("PUBLIC_SITE_URL") || "https://thesparkle.com.ng").replace(/\/+$/, "");
const batchSize = 100;

function getAdminClient() {
  if (!projectUrl || !serviceKey) throw new Error("Broadcast service is not configured.");
  return createClient(projectUrl, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } });
}
function renderEmail(preview: string, bodyText: string, imageUrl: string | null = null, unsubscribeUrl: string | null = null, test = false) {
  const blocks = bodyText.replaceAll("\r\n", "\n").split("\n\n").map((part) => part.trim()).filter(Boolean);
  const imageHtml = imageUrl
    ? '<div style="margin:18px 0 22px;text-align:center"><img src="' + escapeHtml(imageUrl) + '" alt="TheSparkle announcement image" width="568" style="display:block;width:100%;max-width:568px;height:auto;margin:0 auto;border:0;outline:none;text-decoration:none;border-radius:8px"></div>'
    : "";
  let messageHtml = "";
  blocks.forEach((part, index) => {
    messageHtml += '<p style="margin:0 0 16px;line-height:1.7;white-space:pre-line">' + escapeHtml(part) + "</p>";
    if (index === 0 && imageHtml) messageHtml += imageHtml;
  });
  if (!blocks.length && imageHtml) messageHtml = imageHtml;
  const previewBlock = preview ? '<div style="display:none;max-height:0;overflow:hidden;opacity:0">' + escapeHtml(preview) + "</div>" : "";
  const testBanner = test ? '<p style="padding:10px 12px;background:#eff6ff;color:#1d4ed8;border-radius:8px">This is a test message sent only to the Sparkle administrator.</p>' : "";
  const footer = test
    ? '<div style="padding:18px 26px;border-top:1px solid #edf0f5;color:#778197;font-size:12px;line-height:1.6">This is a test email for the Sparkle administrator. Real customer broadcasts include a unique unsubscribe link for each recipient.</div>'
    : '<div style="padding:18px 26px;border-top:1px solid #edf0f5;color:#778197;font-size:12px;line-height:1.6">You are receiving this email because you have a TheSparkle account.<br><a href="' + escapeHtml(unsubscribeUrl || "") + '" style="color:#315fc1">Unsubscribe from broadcast emails</a></div>';
  return previewBlock + '<div style="margin:0;padding:28px 12px;background:#f4f7fc;font-family:Arial,Helvetica,sans-serif;color:#17233f"><div style="max-width:620px;margin:0 auto;background:#fff;border:1px solid #e5eaf3;border-radius:16px;overflow:hidden"><div style="padding:13px 26px;background:#142b63;color:#fff"><div style="font-size:15px;letter-spacing:1.4px;font-weight:800">TheSparkle</div></div><div style="padding:26px">' + testBanner + messageHtml + "</div>" + footer + "</div></div>";
}
function getBroadcastImageUrl(value: unknown): string | null {
  const raw = clean(value, 2048);
  if (!raw) return null;
  let parsed: URL;
  try { parsed = new URL(raw); } catch { throw new Error("The selected image URL is invalid. Upload the image again."); }
  const allowedPath = "/storage/v1/object/public/sparkle-broadcast-images/campaigns/" + OWNER_ID + "/";
  if (parsed.protocol !== "https:" || parsed.origin !== new URL(projectUrl).origin || !parsed.pathname.startsWith(allowedPath) || parsed.search || parsed.hash) {
    throw new Error("Only images uploaded through the Sparkle broadcast image uploader are allowed.");
  }
  return parsed.href;
}
async function digest(value: string) {
  const bytes = new TextEncoder().encode(value);
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, "0")).join("");
}
function htmlPage(title: string, message: string) {
  const html = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + escapeHtml(title) + '</title><body style="margin:0;padding:32px 16px;background:#f4f7fc;font:16px Arial;color:#17233f"><main style="max-width:520px;margin:8vh auto;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:28px"><h1 style="font-size:22px">' + escapeHtml(title) + '</h1><p style="line-height:1.7">' + escapeHtml(message) + '</p><a href="' + siteUrl + '" style="color:#315fc1">Return to TheSparkle</a></main></body></html>';
  return new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}
function unsubscribeConfirmPage(token: string) {
  const actionUrl = projectUrl + "/functions/v1/sparkle-broadcast?action=unsubscribe&token=" + encodeURIComponent(token);
  const html = '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Unsubscribe · TheSparkle</title><body style="margin:0;padding:32px 16px;background:#f4f7fc;font:16px Arial;color:#17233f"><main style="max-width:520px;margin:8vh auto;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:28px"><div style="font-size:11px;letter-spacing:2px;font-weight:900;color:#496ac1">THESPARKLE</div><h1 style="font-size:22px">Unsubscribe from broadcast emails?</h1><p style="line-height:1.7;color:#52617d">Confirm below to stop promotional and announcement emails from TheSparkle. Important account, security and transaction emails will continue.</p><form method="post" action="' + escapeHtml(actionUrl) + '"><input type="hidden" name="List-Unsubscribe" value="One-Click"><button type="submit" style="border:0;border-radius:10px;background:#245ed5;color:#fff;font-weight:800;padding:13px 18px;cursor:pointer">Confirm unsubscribe</button></form><p style="font-size:12px;color:#71809e;margin-top:18px"><a href="' + siteUrl + '" style="color:#315fc1">Return to TheSparkle</a></p></main></body></html>';
  return new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

async function updateCampaignStats(admin: any, campaignId: string) {
  const countStatus = async (status: string) => {
    const { count, error } = await admin.from("sparkle_email_campaign_recipients").select("id", { count: "exact", head: true }).eq("campaign_id", campaignId).eq("status", status);
    if (error) throw error;
    return Number(count || 0);
  };
  const counts = await Promise.all(["pending", "sent", "failed", "skipped"].map(countStatus));
  const pending = counts[0], sent = counts[1], failed = counts[2], skipped = counts[3];
  const complete = pending === 0;
  const campaignStatus = complete ? (sent > 0 || skipped > 0 ? "sent" : "failed") : "sending";
  const { error } = await admin.from("sparkle_email_campaigns").update({
    sent_count: sent, failed_count: failed, skipped_count: skipped, status: campaignStatus,
    sent_at: complete ? new Date().toISOString() : null, updated_at: new Date().toISOString()
  }).eq("id", campaignId);
  if (error) throw error;
  return { pending, sent, failed, skipped, status: campaignStatus };
}

async function updateCampaignDeliveryStats(admin: any, campaignId: string) {
  const states = ["not_checked", "sent", "delivered", "delivery_delayed", "bounced", "complained", "suppressed", "failed"];
  const countStatus = async (status: string) => {
    const { count, error } = await admin.from("sparkle_email_campaign_recipients")
      .select("id", { count: "exact", head: true }).eq("campaign_id", campaignId)
      .eq("delivery_status", status).not("provider_email_id", "is", null);
    if (error) throw error;
    return Number(count || 0);
  };
  const counts = await Promise.all(states.map(countStatus));
  const [notChecked, pending, delivered, delayed, bounced, complained, suppressed, failed] = counts;
  const checkedAt = new Date().toISOString();
  const { error } = await admin.from("sparkle_email_campaigns").update({
    delivery_not_checked_count: notChecked,
    delivery_pending_count: pending,
    delivered_count: delivered,
    delivery_delayed_count: delayed,
    bounced_count: bounced,
    complained_count: complained,
    suppressed_count: suppressed,
    provider_failed_count: failed,
    delivery_checked_at: checkedAt,
    updated_at: checkedAt
  }).eq("id", campaignId);
  if (error) throw error;
  return { delivery: { not_checked: notChecked, pending, delivered, delayed, bounced, complained, suppressed, failed }, delivery_checked_at: checkedAt };
}

async function resendSingle(to: string, subject: string, html: string, text: string) {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST", headers: { Authorization: "Bearer " + resendKey, "Content-Type": "application/json" },
    body: JSON.stringify({ from: fromHeader, to: [to], subject, html, text }), signal: AbortSignal.timeout(18000)
  });
  const result = await response.json().catch(() => ({}));
  return { response, result };
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  let admin: any;
  try { admin = getAdminClient(); }
  catch (error) { return json({ success: false, error: error instanceof Error ? error.message : "Service unavailable." }, 503); }

  const requestUrl = new URL(req.url);
  if (requestUrl.searchParams.get("action") === "unsubscribe") {
    const token = requestUrl.searchParams.get("token") || "";
    if (!/^[0-9a-f-]{36}$/i.test(token)) {
      return htmlPage("Invalid unsubscribe link", "This unsubscribe link is invalid or incomplete.");
    }
    if (req.method === "GET") {
      // Do not unsubscribe on GET: email security scanners often prefetch links.
      const { data, error } = await admin.from("sparkle_email_preferences")
        .select("user_id").eq("unsubscribe_token", token).maybeSingle();
      if (error) return htmlPage("Unable to verify unsubscribe link", "Please contact Sparkle support to update your email preferences.");
      if (!data) return htmlPage("Link already used or expired", "No matching email preference was found. You may already be unsubscribed.");
      return unsubscribeConfirmPage(token);
    }
    if (req.method === "POST") {
      const formBody = await req.text();
      const form = new URLSearchParams(formBody);
      if (form.get("List-Unsubscribe") !== "One-Click") {
        return json({ success: false, error: "Invalid unsubscribe request." }, 400);
      }
      const { data, error } = await admin.from("sparkle_email_preferences")
        .update({ marketing_opt_out: true, unsubscribed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
        .eq("unsubscribe_token", token).select("user_id").maybeSingle();
      if (error) return htmlPage("Unable to update preferences", "Please contact Sparkle support to update your email preferences.");
      if (!data) return htmlPage("Link already used or expired", "No matching email preference was found. You may already be unsubscribed.");
      return htmlPage("You are unsubscribed", "You will no longer receive TheSparkle broadcast emails. Transactional account and payment emails are not affected.");
    }
  }

  if (req.method !== "POST") return json({ success: false, error: "POST required." }, 405);
  const authorization = req.headers.get("Authorization") || "";
  const token = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  if (!token || token === serviceKey) return json({ success: false, error: "Sign in as the Sparkle owner first." }, 401);
  const { data: authData, error: authError } = await admin.auth.getUser(token);
  const actor = authData?.user;
  if (authError || !actor) return json({ success: false, error: "Your admin session has expired. Sign in again." }, 401);
  if (actor.id !== OWNER_ID) return json({ success: false, error: "Broadcast access is restricted to the Sparkle owner." }, 403);
  const { data: profile, error: profileError } = await admin.from("profiles").select("id,email,role").eq("id", actor.id).maybeSingle();
  if (profileError || profile?.role !== "admin") return json({ success: false, error: "Administrator access required." }, 403);

  let body: Record<string, unknown>;
  try { body = await req.json(); } catch { return json({ success: false, error: "Invalid request body." }, 400); }
  const action = clean(body.action, 40);

  try {
    if (action === "status") {
      const { count, error } = await admin.from("profiles").select("id", { count: "exact", head: true }).eq("role", "customer").not("email", "is", null);
      if (error) throw error;
      const { count: optedOut, error: optError } = await admin.from("sparkle_email_preferences").select("user_id", { count: "exact", head: true }).eq("marketing_opt_out", true);
      if (optError) throw optError;
      return json({ success: true, configured: Boolean(resendKey && fromHeader), sender: fromHeader ? "TheSparkle" : null, customerCount: count || 0, optedOutCount: optedOut || 0 });
    }

    if (action === "list") {
      const { data, error } = await admin.from("sparkle_email_campaigns").select("id,name,subject,status,audience_total,sent_count,failed_count,skipped_count,last_error,created_at,sent_at,delivery_not_checked_count,delivery_pending_count,delivered_count,delivery_delayed_count,bounced_count,complained_count,suppressed_count,provider_failed_count,delivery_checked_at").order("created_at", { ascending: false }).limit(30);
      if (error) throw error;
      return json({ success: true, campaigns: data || [] });
    }


    if (action === "sync_delivery") {
      if (!resendKey) return json({ success: false, error: "Resend delivery lookup is not configured." }, 503);
      const campaignId = clean(body.campaign_id, 36);
      if (!/^[0-9a-f-]{36}$/i.test(campaignId)) return json({ success: false, error: "Choose a valid campaign." }, 400);
      const offsetValue = Number(body.offset || 0);
      const offset = Number.isFinite(offsetValue) ? Math.max(0, Math.min(100000, Math.floor(offsetValue))) : 0;
      const { data: campaign, error: campaignError } = await admin.from("sparkle_email_campaigns")
        .select("id").eq("id", campaignId).maybeSingle();
      if (campaignError || !campaign) return json({ success: false, error: "Campaign not found." }, 404);
      const { data: rows, count: total, error: rowsError } = await admin.from("sparkle_email_campaign_recipients")
        .select("id,provider_email_id,delivery_status", { count: "exact" })
        .eq("campaign_id", campaignId).not("provider_email_id", "is", null)
        .order("created_at", { ascending: true }).order("id", { ascending: true }).range(offset, offset + 39);
      if (rowsError) throw rowsError;
      const now = new Date().toISOString();
      const mapped: Record<string, string> = {
        sent: "sent", delivered: "delivered", delivery_delayed: "delivery_delayed",
        bounced: "bounced", complained: "complained", failed: "failed", suppressed: "suppressed",
        opened: "delivered", clicked: "delivered"
      };
      // Resend's per-second API limit applies to delivery lookups. Pace
      // requests across all workers so a single status refresh stays below
      // that limit instead of turning valid messages into unchecked rows.
      let nextLookupAt = Date.now();
      const waitForLookupSlot = async () => {
        const scheduledAt = Math.max(Date.now(), nextLookupAt);
        nextLookupAt = scheduledAt + 180;
        const delay = scheduledAt - Date.now();
        if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
      };
      let lookupErrors = 0;
      let cursor = 0;
      const work = async () => {
        while (cursor < (rows || []).length) {
          const row = rows[cursor++];
          try {
            let response: Response;
            let result: any = {};
            for (let attempt = 0; attempt < 4; attempt++) {
              await waitForLookupSlot();
              response = await fetch("https://api.resend.com/emails/" + encodeURIComponent(row.provider_email_id), {
                method: "GET",
                headers: { Authorization: "Bearer " + resendKey },
                signal: AbortSignal.timeout(12000)
              });
              result = await response.json().catch(() => ({}));
              if (response.status !== 429 || attempt === 3) break;

              const retryAfter = clean(response.headers.get("retry-after"), 80);
              let retryMs = retryAfter && /^\\d+(?:\\.\\d+)?$/.test(retryAfter)
                ? Number(retryAfter) * 1000
                : retryAfter ? Date.parse(retryAfter) - Date.now() : NaN;
              if (!Number.isFinite(retryMs) || retryMs <= 0) retryMs = [1000, 2000, 4000][attempt];
              retryMs = Math.min(15000, Math.max(1000, retryMs));
              await new Promise((resolve) => setTimeout(resolve, retryMs));
            }
            if (!response!.ok) {
              lookupErrors++;
              await admin.from("sparkle_email_campaign_recipients").update({
                delivery_error: clean(result?.message || result?.error || ("Resend lookup returned HTTP " + response.status), 400),
                delivery_checked_at: now
              }).eq("id", row.id).eq("campaign_id", campaignId);
              continue;
            }
            const event = clean(result?.last_event, 40).toLowerCase();
            const nextState = mapped[event];
            const update: Record<string, unknown> = {
              delivery_checked_at: now,
              delivery_error: nextState ? null : (event ? "Unrecognized Resend status: " + event : "Resend has not reported a delivery status yet.")
            };
            if (nextState) update.delivery_status = nextState;
            if (typeof result?.message_id === "string" && result.message_id.length <= 998) update.provider_message_id = result.message_id;
            const { error } = await admin.from("sparkle_email_campaign_recipients").update(update)
              .eq("id", row.id).eq("campaign_id", campaignId);
            if (error) throw error;
          } catch (error) {
            lookupErrors++;
            await admin.from("sparkle_email_campaign_recipients").update({
              delivery_error: clean(error instanceof Error ? error.message : "Provider status lookup failed.", 400),
              delivery_checked_at: now
            }).eq("id", row.id).eq("campaign_id", campaignId);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(4, (rows || []).length) }, () => work()));
      const stats = await updateCampaignDeliveryStats(admin, campaignId);
      const processed = (rows || []).length;
      const totalRows = Number(total || 0);
      return json({
        success: true, processed, total: totalRows, nextOffset: offset + processed,
        hasMore: offset + processed < totalRows, lookupErrors, ...stats
      });
    }

    if (action === "send_test") {
      if (!resendKey || !fromHeader) return json({ success: false, error: "Resend is not configured. Add RESEND_API_KEY and BROADCAST_FROM_EMAIL (or SUPPLIER_ALERT_FROM_EMAIL) to Supabase Edge Function secrets." }, 503);
      const campaignName = clean(body.name, 180), bodyText = String(body.body_text ?? "").trim(), preview = clean(body.preview_text, 180);
      if (!campaignName || !bodyText || bodyText.length > 12000) return json({ success: false, error: "Enter a campaign name and message before sending a test." }, 400);
      if (!actor.email || !validEmail(actor.email)) return json({ success: false, error: "Your administrator account has no valid email address for the test." }, 400);
      let imageUrl: string | null;
      try { imageUrl = getBroadcastImageUrl(body.image_url); }
      catch (error) { return json({ success: false, error: clean(error instanceof Error ? error.message : "Invalid image URL.", 300) }, 400); }
      const html = renderEmail(preview, bodyText, imageUrl, null, true);
      const testText = campaignName + "\\n\\n" + bodyText + "\\n\\nTEST ONLY — This copy is for the Sparkle administrator. Real customer broadcasts include a unique unsubscribe link for each recipient.";
      const { response, result } = await resendSingle(actor.email, "TEST — " + campaignName, html, testText);
      if (!response.ok) return json({ success: false, error: clean(result?.message || response.statusText, 400) }, 502);
      return json({ success: true, message: "Test email sent to " + actor.email + ".", providerId: result?.id || null });
    }

    if (action === "create") {
      if (!resendKey || !fromHeader) return json({ success: false, error: "Email sending is not configured. Add RESEND_API_KEY and BROADCAST_FROM_EMAIL (or SUPPLIER_ALERT_FROM_EMAIL) to Supabase Edge Function secrets." }, 503);
      const name = clean(body.name, 180);
      const subject = name, preview = clean(body.preview_text, 180), bodyText = String(body.body_text ?? "").trim();
      if (!name || !bodyText) return json({ success: false, error: "Campaign name and message are required." }, 400);
      let imageUrl: string | null;
      try { imageUrl = getBroadcastImageUrl(body.image_url); }
      catch (error) { return json({ success: false, error: clean(error instanceof Error ? error.message : "Invalid image URL.", 300) }, 400); }
      if (bodyText.length > 12000) return json({ success: false, error: "Message is too long. Keep it under 12,000 characters." }, 400);

      const authUsers: any[] = [];
      for (let page = 1; page <= 100; page++) {
        const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 1000 });
        if (error) throw error;
        const pageUsers = data?.users || [];
        authUsers.push(...pageUsers);
        if (pageUsers.length < 1000) break;
      }
      const eligible = authUsers.filter((u: any) => {
        const email = clean(u.email, 254).toLowerCase();
        return email && validEmail(email) && Boolean(u.email_confirmed_at || u.confirmed_at);
      });
      const authIds = eligible.map((u: any) => u.id), profiles: any[] = [];
      for (let offset = 0; offset < authIds.length; offset += 500) {
        const ids = authIds.slice(offset, offset + 500);
        if (!ids.length) continue;
        const { data, error } = await admin.from("profiles").select("id,role").in("id", ids).eq("role", "customer");
        if (error) throw error;
        profiles.push(...(data || []));
      }
      const allowedIds = new Set(profiles.map((p: any) => p.id));
      const unique = new Map<string, any>();
      for (const user of eligible) {
        if (!allowedIds.has(user.id)) continue;
        const email = clean(user.email, 254).toLowerCase();
        if (!unique.has(email)) unique.set(email, { user_id: user.id, email_address: email });
      }
      const targets = Array.from(unique.values());
      if (!targets.length) return json({ success: false, error: "There are no eligible, verified customer email addresses to receive this campaign." }, 409);

      const ids = targets.map((x) => x.user_id), existingPrefs: any[] = [];
      for (let offset = 0; offset < ids.length; offset += 500) {
        const { data, error } = await admin.from("sparkle_email_preferences").select("user_id,marketing_opt_out,unsubscribe_token").in("user_id", ids.slice(offset, offset + 500));
        if (error) throw error;
        existingPrefs.push(...(data || []));
      }
      const prefMap = new Map(existingPrefs.map((p: any) => [p.user_id, p]));
      const missing = targets.filter((t) => !prefMap.has(t.user_id)).map((t) => ({ user_id: t.user_id, email_address: t.email_address }));
      for (let offset = 0; offset < missing.length; offset += 500) {
        const { error } = await admin.from("sparkle_email_preferences").upsert(missing.slice(offset, offset + 500), { onConflict: "user_id", ignoreDuplicates: true });
        if (error) throw error;
      }
      const included = targets.filter((t) => !prefMap.get(t.user_id)?.marketing_opt_out);
      if (!included.length) return json({ success: false, error: "All eligible customers have opted out of broadcast emails." }, 409);

      const { data: campaign, error: campaignError } = await admin.from("sparkle_email_campaigns").insert({
        name, subject, preview_text: preview, body_text: bodyText, image_url: imageUrl, created_by: actor.id, audience_total: included.length
      }).select("id,name,subject,status,audience_total,created_at").single();
      if (campaignError || !campaign) throw campaignError || new Error("Could not create campaign.");
      const rows = included.map((t) => ({ campaign_id: campaign.id, user_id: t.user_id, email_address: t.email_address }));
      for (let offset = 0; offset < rows.length; offset += 500) {
        const { error } = await admin.from("sparkle_email_campaign_recipients").insert(rows.slice(offset, offset + 500));
        if (error) {
          await admin.from("sparkle_email_campaigns").delete().eq("id", campaign.id);
          throw error;
        }
      }
      return json({ success: true, campaign, includedCount: included.length, optedOutCount: targets.length - included.length });
    }

    if (action === "send_batch") {
      if (!resendKey || !fromHeader) return json({ success: false, error: "Resend is not configured. Add RESEND_API_KEY and BROADCAST_FROM_EMAIL (or SUPPLIER_ALERT_FROM_EMAIL) to Supabase Edge Function secrets." }, 503);
      const campaignId = clean(body.campaign_id, 36);
      if (!/^[0-9a-f-]{36}$/i.test(campaignId)) return json({ success: false, error: "Choose a valid campaign." }, 400);
      const { data: campaign, error: campaignError } = await admin.from("sparkle_email_campaigns").select("id,name,subject,preview_text,body_text,image_url,status").eq("id", campaignId).maybeSingle();
      if (campaignError || !campaign) return json({ success: false, error: "Campaign not found." }, 404);
      if (campaign.status === "sent") return json({ success: false, error: "This campaign is already complete." }, 409);
      await admin.from("sparkle_email_campaigns").update({ status: "sending", last_error: null, updated_at: new Date().toISOString() }).eq("id", campaignId);

      const { data: pendingRows, error: pendingError } = await admin.from("sparkle_email_campaign_recipients").select("id,user_id,email_address,attempt_count").eq("campaign_id", campaignId).eq("status", "pending").order("created_at", { ascending: true }).limit(batchSize);
      if (pendingError) throw pendingError;
      if (!pendingRows?.length) {
        const stats = await updateCampaignStats(admin, campaignId);
        return json({ success: true, processed: 0, ...stats });
      }
      const userIds = pendingRows.map((r: any) => r.user_id).filter(Boolean);
      const prefsResult = userIds.length ? await admin.from("sparkle_email_preferences").select("user_id,marketing_opt_out,unsubscribe_token").in("user_id", userIds) : { data: [], error: null };
      if (prefsResult.error) throw prefsResult.error;
      const prefMap = new Map((prefsResult.data || []).map((p: any) => [p.user_id, p]));
      const skipRows = pendingRows.filter((r: any) => !prefMap.get(r.user_id) || prefMap.get(r.user_id).marketing_opt_out);
      if (skipRows.length) {
        const { error } = await admin.from("sparkle_email_campaign_recipients").upsert(skipRows.map((r: any) => ({
          id: r.id, campaign_id: campaignId, user_id: r.user_id, email_address: r.email_address,
          status: "skipped", attempt_count: r.attempt_count || 0, last_error: "Customer unsubscribed or preference is unavailable."
        })), { onConflict: "id" });
        if (error) throw error;
      }
      const sendRows = pendingRows.filter((r: any) => prefMap.get(r.user_id) && !prefMap.get(r.user_id).marketing_opt_out);
      if (!sendRows.length) {
        const stats = await updateCampaignStats(admin, campaignId);
        return json({ success: true, processed: skipRows.length, ...stats });
      }
      const messages = sendRows.map((r: any) => {
        const pref = prefMap.get(r.user_id);
        const unsubscribeUrl = projectUrl + "/functions/v1/sparkle-broadcast?action=unsubscribe&token=" + pref.unsubscribe_token;
        return {
          from: fromHeader, to: [r.email_address], subject: campaign.subject,
          html: renderEmail(campaign.preview_text || "", campaign.body_text, campaign.image_url || null, unsubscribeUrl),
          text: (campaign.name || campaign.subject) + "\n\n" + campaign.body_text + "\n\nYou are receiving this email because you have a TheSparkle account.\nUnsubscribe: " + unsubscribeUrl,
          headers: { "List-Unsubscribe": "<" + unsubscribeUrl + ">", "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" }
        };
      });
      const ids = sendRows.map((r: any) => r.id).sort(), keyHash = await digest(ids.join("|"));
      const idempotencyKey = "sparkle-broadcast-" + campaignId + "-" + keyHash;
      let response: Response, result: any;
      try {
        response = await fetch("https://api.resend.com/emails/batch", {
          method: "POST",
          headers: { Authorization: "Bearer " + resendKey, "Content-Type": "application/json", "Idempotency-Key": idempotencyKey },
          body: JSON.stringify(messages), signal: AbortSignal.timeout(25000)
        });
        result = await response.json().catch(() => ({}));
      } catch (error) {
        const message = clean(error instanceof Error ? error.message : "Email delivery request failed.", 400);
        await admin.from("sparkle_email_campaigns").update({ last_error: message, updated_at: new Date().toISOString() }).eq("id", campaignId);
        return json({ success: false, retryable: true, error: message }, 502);
      }
      if (!response.ok) {
        const message = clean(result?.message || result?.error || response.statusText, 400);
        const failedRows = sendRows.map((r: any) => ({
          id: r.id, campaign_id: campaignId, user_id: r.user_id, email_address: r.email_address,
          status: "failed", attempt_count: Number(r.attempt_count || 0) + 1, last_error: message
        }));
        const { error } = await admin.from("sparkle_email_campaign_recipients").upsert(failedRows, { onConflict: "id" });
        if (error) throw error;
        const stats = await updateCampaignStats(admin, campaignId);
        await admin.from("sparkle_email_campaigns").update({ last_error: message }).eq("id", campaignId);
        return json({ success: false, error: message, processed: sendRows.length, ...stats }, 502);
      }
      const providerRows = Array.isArray(result?.data) ? result.data : [];
      const sentAt = new Date().toISOString();
      const sentRows = sendRows.map((r: any, index: number) => ({
        id: r.id, campaign_id: campaignId, user_id: r.user_id, email_address: r.email_address,
        status: "sent", attempt_count: Number(r.attempt_count || 0) + 1,
        provider_email_id: providerRows[index]?.id || null, provider_message_id: providerRows[index]?.message_id || null,
        delivery_status: "not_checked", delivery_error: null, delivery_checked_at: null,
        last_error: null, sent_at: sentAt
      }));
      const { error: sentError } = await admin.from("sparkle_email_campaign_recipients").upsert(sentRows, { onConflict: "id" });
      if (sentError) throw sentError;
      const stats = await updateCampaignStats(admin, campaignId);
      return json({ success: true, processed: sendRows.length + skipRows.length, ...stats });
    }

    if (action === "retry_failed") {
      const campaignId = clean(body.campaign_id, 36);
      if (!/^[0-9a-f-]{36}$/i.test(campaignId)) return json({ success: false, error: "Choose a valid campaign." }, 400);
      const { data: campaign, error: campaignError } = await admin.from("sparkle_email_campaigns").select("id,status").eq("id", campaignId).maybeSingle();
      if (campaignError || !campaign) return json({ success: false, error: "Campaign not found." }, 404);
      const { error } = await admin.from("sparkle_email_campaign_recipients").update({ status: "pending", last_error: null }).eq("campaign_id", campaignId).eq("status", "failed");
      if (error) throw error;
      await admin.from("sparkle_email_campaigns").update({ status: "sending", last_error: null, sent_at: null }).eq("id", campaignId);
      const stats = await updateCampaignStats(admin, campaignId);
      return json({ success: true, ...stats });
    }

    return json({ success: false, error: "Unknown broadcast action." }, 400);
  } catch (error) {
    console.error("[sparkle-broadcast]", error);
    return json({ success: false, error: clean(error instanceof Error ? error.message : "Broadcast request failed.", 400) }, 500);
  }
});
