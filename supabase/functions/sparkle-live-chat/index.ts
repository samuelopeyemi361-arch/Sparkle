import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const OWNER_ID = "ca9af56e-567f-40b7-ab08-17503089a0d2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Content-Type": "application/json",
};

function reply(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: corsHeaders });
}

function cleanText(value: unknown, max = 4000): string {
  return String(value ?? "").replace(/\u0000/g, "").trim().slice(0, max);
}

async function requireUser(req: Request) {
  const auth = req.headers.get("Authorization") || "";
  if (!auth.toLowerCase().startsWith("bearer ")) throw new Error("Please sign in to use Sparkle Live Chat.");
  const userClient = createClient(SUPABASE_URL, ANON_KEY, {
    global: { headers: { Authorization: auth } },
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data, error } = await userClient.auth.getUser();
  if (error || !data?.user) throw new Error("Your Sparkle session has expired. Please sign in again.");
  return data.user;
}

async function requireAgent(db: any, userId: string) {
  const { data, error } = await db.from("sparkle_support_agents")
    .select("user_id,role,is_active").eq("user_id", userId).maybeSingle();
  if (error) throw new Error("Could not verify support access.");
  if (!data || !data.is_active) throw new Error("You are not authorized to access the support inbox.");
  return data;
}

async function ownedConversation(db: any, id: string, userId: string) {
  const { data, error } = await db.from("sparkle_support_conversations")
    .select("*").eq("id", id).eq("customer_id", userId).maybeSingle();
  if (error || !data) throw new Error("Support conversation was not found.");
  return data;
}

async function insertMessage(db: any, conversationId: string, senderType: string, content: string, senderId: string | null = null) {
  const { data, error } = await db.from("sparkle_support_messages")
    .insert({ conversation_id: conversationId, sender_type: senderType, sender_id: senderId, content })
    .select("id,conversation_id,sender_type,sender_id,content,created_at").single();
  if (error) throw new Error("Could not save the chat message.");
  return data;
}

async function handoff(db: any, conversationId: string, text: string) {
  await db.from("sparkle_support_conversations")
    .update({ status: "waiting", ai_enabled: false }).eq("id", conversationId);
  await insertMessage(db, conversationId, "system", text);
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return reply({ error: "Method not allowed." }, 405);
  if (!SUPABASE_URL || !ANON_KEY || !SERVICE_KEY) return reply({ error: "Support service is not configured." }, 503);

  try {
    const user = await requireUser(req);
    const db = createClient(SUPABASE_URL, SERVICE_KEY, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const body = await req.json().catch(() => ({}));
    const action = cleanText(body.action, 50);

    if (action === "customer_unread") {
      const { data: latest, error: latestError } = await db.from("sparkle_support_conversations")
        .select("id,status,last_agent_message_at,customer_last_read_at")
        .eq("customer_id", user.id).in("status", ["open", "waiting"])
        .order("updated_at", { ascending: false }).limit(1).maybeSingle();
      if (latestError) throw latestError;
      const hasUnread = !!latest?.last_agent_message_at &&
        (!latest.customer_last_read_at ||
          new Date(latest.last_agent_message_at).getTime() > new Date(latest.customer_last_read_at).getTime());
      return reply({ conversation_id: latest?.id || null, has_unread: hasUnread });
    }

    if (action === "customer_start") {
      const { data: existing, error: findError } = await db.from("sparkle_support_conversations")
        .select("*").eq("customer_id", user.id).in("status", ["open", "waiting"])
        .order("updated_at", { ascending: false }).limit(1).maybeSingle();
      if (findError) throw findError;
      let conversation = existing;
      if (!conversation) {
        const { data, error } = await db.from("sparkle_support_conversations")
          .insert({ customer_id: user.id, subject: cleanText(body.subject, 100) || "Customer support", status: "waiting", ai_enabled: false })
          .select("*").single();
        if (error) throw error;
        conversation = data;
        await insertMessage(db, conversation.id, "system",
          "Welcome to TheSparkle Support. Send us your message and a human support agent will reply here. Never send your password, transaction PIN, bank OTP or one-time code here.");
      } else if (conversation.ai_enabled) {
        const { data, error } = await db.from("sparkle_support_conversations")
          .update({ status: "waiting", ai_enabled: false }).eq("id", conversation.id).select("*").single();
        if (error) throw error;
        conversation = data;
      }
      const { data: readConversation, error: readError } = await db.from("sparkle_support_conversations")
        .update({ customer_last_read_at: new Date().toISOString() })
        .eq("id", conversation.id).eq("customer_id", user.id).select("*").single();
      if (readError) throw readError;
      conversation = readConversation;
      const { data: messages, error: messagesError } = await db.from("sparkle_support_messages")
        .select("id,conversation_id,sender_type,sender_id,content,created_at")
        .eq("conversation_id", conversation.id).order("created_at", { ascending: true }).limit(100);
      if (messagesError) throw messagesError;
      return reply({ conversation, messages: messages || [] });
    }

    if (action === "customer_send") {
      const conversationId = cleanText(body.conversation_id, 80);
      const content = cleanText(body.content, 4000);
      if (!conversationId || !content) return reply({ error: "Enter a message first." }, 400);
      const conversation = await ownedConversation(db, conversationId, user.id);
      if (["resolved", "closed"].includes(conversation.status)) return reply({ error: "This conversation is closed. Start a new chat to contact support." }, 409);

      const { count, error: rateError } = await db.from("sparkle_support_messages")
        .select("id", { count: "exact", head: true })
        .eq("conversation_id", conversationId).eq("sender_id", user.id)
        .gte("created_at", new Date(Date.now() - 10000).toISOString());
      if (rateError) throw rateError;
      if ((count || 0) >= 6) return reply({ error: "Please slow down and send one message at a time." }, 429);

      const customerMessage = await insertMessage(db, conversationId, "customer", content, user.id);
      const { error: updateError } = await db.from("sparkle_support_conversations")
        .update({ status: "waiting", ai_enabled: false }).eq("id", conversationId);
      if (updateError) throw updateError;
      return reply({ message: customerMessage, support_mode: "human" });
    }

    if (action === "customer_history") {
      const conversationId = cleanText(body.conversation_id, 80);
      if (!conversationId) return reply({ error: "Conversation ID is required." }, 400);
      let conversation = await ownedConversation(db, conversationId, user.id);
      const { data: readConversation, error: readError } = await db.from("sparkle_support_conversations")
        .update({ customer_last_read_at: new Date().toISOString() })
        .eq("id", conversation.id).eq("customer_id", user.id).select("*").single();
      if (readError) throw readError;
      conversation = readConversation;
      const { data, error } = await db.from("sparkle_support_messages")
        .select("id,conversation_id,sender_type,sender_id,content,created_at")
        .eq("conversation_id", conversation.id).order("created_at", { ascending: true }).limit(150);
      if (error) throw error;
      return reply({ conversation, messages: data || [] });
    }

    if (action.startsWith("agent_") || action === "owner_list_agents" || action === "owner_add_agent" || action === "owner_remove_agent") {
      const agent = await requireAgent(db, user.id);
      const isOwner = agent.role === "owner" && user.id === OWNER_ID;

      if (action === "agent_list") {
        const { data: conversations, error } = await db.from("sparkle_support_conversations")
          .select("id,customer_id,subject,status,assigned_agent_id,ai_enabled,last_message_at,last_customer_message_at,last_agent_message_at,customer_last_read_at,agent_last_read_at,created_at,updated_at")
          .order("updated_at", { ascending: false }).limit(100);
        if (error) throw error;
        const ids = Array.from(new Set((conversations || []).map((c: any) => c.customer_id)));
        const { data: profiles } = ids.length
          ? await db.from("profiles").select("id,full_name,email,phone").in("id", ids)
          : { data: [] };
        const profileMap = new Map((profiles || []).map((p: any) => [p.id, p]));
        return reply({ conversations: (conversations || []).map((c: any) => ({ ...c, customer: profileMap.get(c.customer_id) || null })) });
      }

      if (action === "agent_messages") {
        const id = cleanText(body.conversation_id, 80);
        const { data: conversation, error } = await db.from("sparkle_support_conversations")
          .select("id,customer_id,status,assigned_agent_id,ai_enabled,subject,last_customer_message_at,last_agent_message_at,customer_last_read_at,agent_last_read_at")
          .eq("id", id).maybeSingle();
        if (error || !conversation) return reply({ error: "Conversation not found." }, 404);
        const { data: readConversation, error: readError } = await db.from("sparkle_support_conversations")
          .update({ agent_last_read_at: new Date().toISOString() })
          .eq("id", id).select("id,customer_id,status,assigned_agent_id,ai_enabled,subject,last_customer_message_at,last_agent_message_at,customer_last_read_at,agent_last_read_at").single();
        if (readError) throw readError;
        const { data: messages, error: msgError } = await db.from("sparkle_support_messages")
          .select("id,conversation_id,sender_type,sender_id,content,created_at")
          .eq("conversation_id", id).order("created_at", { ascending: true }).limit(200);
        if (msgError) throw msgError;
        return reply({ conversation: readConversation, messages: messages || [] });
      }

      if (action === "agent_claim") {
        const id = cleanText(body.conversation_id, 80);
        const { data: convo, error } = await db.from("sparkle_support_conversations")
          .select("id,assigned_agent_id,status").eq("id", id).maybeSingle();
        if (error || !convo) return reply({ error: "Conversation not found." }, 404);
        if (convo.assigned_agent_id && convo.assigned_agent_id !== user.id && !isOwner) {
          return reply({ error: "This conversation is already assigned to another agent." }, 409);
        }
        const { error: updateError } = await db.from("sparkle_support_conversations")
          .update({ assigned_agent_id: user.id, status: "open", ai_enabled: false }).eq("id", id);
        if (updateError) throw updateError;
        return reply({ success: true });
      }

      if (action === "agent_reply") {
        const id = cleanText(body.conversation_id, 80);
        const content = cleanText(body.content, 4000);
        if (!id || !content) return reply({ error: "Enter a reply first." }, 400);
        const { data: convo, error } = await db.from("sparkle_support_conversations")
          .select("id,assigned_agent_id,status").eq("id", id).maybeSingle();
        if (error || !convo) return reply({ error: "Conversation not found." }, 404);
        if (convo.assigned_agent_id && convo.assigned_agent_id !== user.id && !isOwner) {
          return reply({ error: "This conversation belongs to another support agent." }, 403);
        }
        const { error: assignError } = await db.from("sparkle_support_conversations")
          .update({ assigned_agent_id: user.id, status: "open", ai_enabled: false }).eq("id", id);
        if (assignError) throw assignError;
        const message = await insertMessage(db, id, "agent", content, user.id);
        return reply({ message });
      }

      if (action === "agent_set_status") {
        const id = cleanText(body.conversation_id, 80);
        const status = cleanText(body.status, 20);
        if (!["open", "waiting", "resolved", "closed"].includes(status)) return reply({ error: "Invalid conversation status." }, 400);
        const { data: convo, error } = await db.from("sparkle_support_conversations")
          .select("assigned_agent_id").eq("id", id).maybeSingle();
        if (error || !convo) return reply({ error: "Conversation not found." }, 404);
        if (convo.assigned_agent_id && convo.assigned_agent_id !== user.id && !isOwner) return reply({ error: "This conversation belongs to another agent." }, 403);
        const patch: Record<string, unknown> = { status };
        if (status === "resolved" || status === "closed") patch.ai_enabled = false;
        const { error: updateError } = await db.from("sparkle_support_conversations").update(patch).eq("id", id);
        if (updateError) throw updateError;
        return reply({ success: true });
      }

      if (action === "owner_list_agents") {
        if (!isOwner) return reply({ error: "Only the Sparkle owner can manage support agents." }, 403);
        const { data, error } = await db.from("sparkle_support_agents")
          .select("user_id,role,is_active,created_at,added_by").order("created_at", { ascending: true });
        if (error) throw error;
        const ids = (data || []).map((a: any) => a.user_id);
        const { data: profiles } = ids.length
          ? await db.from("profiles").select("id,full_name,email,phone").in("id", ids)
          : { data: [] };
        const profileMap = new Map((profiles || []).map((p: any) => [p.id, p]));
        return reply({ agents: (data || []).map((a: any) => ({ ...a, profile: profileMap.get(a.user_id) || null })) });
      }

      if (action === "owner_add_agent") {
        if (!isOwner) return reply({ error: "Only the Sparkle owner can add support agents." }, 403);
        const email = cleanText(body.email, 180).toLowerCase();
        if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return reply({ error: "Enter a valid account email." }, 400);
        const { data: users, error: usersError } = await db.auth.admin.listUsers({ page: 1, perPage: 1000 });
        if (usersError) throw usersError;
        const target = (users?.users || []).find((u: any) => String(u.email || "").toLowerCase() === email);
        if (!target) return reply({ error: "No existing Sparkle account was found for that email. Ask the person to register first." }, 404);
        if (target.id === OWNER_ID) return reply({ error: "The owner account is already the owner of support." }, 409);
        const { error: insertError } = await db.from("sparkle_support_agents").upsert({
          user_id: target.id, role: "agent", is_active: true, added_by: user.id,
        }, { onConflict: "user_id" });
        if (insertError) throw insertError;
        return reply({ success: true, email });
      }

      if (action === "owner_remove_agent") {
        if (!isOwner) return reply({ error: "Only the Sparkle owner can remove support agents." }, 403);
        const targetId = cleanText(body.user_id, 80);
        if (!targetId || targetId === OWNER_ID) return reply({ error: "The owner account cannot be removed." }, 400);
        const { error } = await db.from("sparkle_support_agents").delete().eq("user_id", targetId).eq("role", "agent");
        if (error) throw error;
        return reply({ success: true });
      }
    }

    return reply({ error: "Unknown support action." }, 400);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Support request failed.";
    const status = /sign in|session has expired|not authorized|only the sparkle owner|not found/i.test(message) ? 401 : 500;
    return reply({ error: message }, status);
  }
});
