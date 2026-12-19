import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "";
const ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY") || "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const OPENAI_API_KEY = Deno.env.get("OPENAI_API_KEY") || "";
const AI_MODEL = Deno.env.get("SPARKLE_AI_MODEL") || "gpt-4o-mini";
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

const escalationPattern = /\b(refund|reversal|money back|debited|charged|deposit missing|wallet balance|pending transaction|transaction failed|not received|not delivered|supplier says successful|api says successful|incorrect balance|wallet adjustment|stolen|unauthorized)\b/i;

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

    if (action === "customer_start") {
      console.info("[sparkle-live-chat] AI configuration", { openaiConfigured: Boolean(OPENAI_API_KEY), model: AI_MODEL });
      const { data: existing, error: findError } = await db.from("sparkle_support_conversations")
        .select("*").eq("customer_id", user.id).in("status", ["open", "waiting"])
        .order("updated_at", { ascending: false }).limit(1).maybeSingle();
      if (findError) throw findError;
      let conversation = existing;
      if (!conversation) {
        const { data, error } = await db.from("sparkle_support_conversations")
          .insert({ customer_id: user.id, subject: cleanText(body.subject, 100) || "Customer support" })
          .select("*").single();
        if (error) throw error;
        conversation = data;
        await insertMessage(db, conversation.id, "system",
          "Welcome to TheSparkle Support. Send us your question here. The AI assistant can help with general questions when enabled, and a human support agent can take over whenever needed. Never send your password, transaction PIN, bank OTP or one-time code here.");
      }
      const { data: messages, error: messagesError } = await db.from("sparkle_support_messages")
        .select("id,conversation_id,sender_type,sender_id,content,created_at")
        .eq("conversation_id", conversation.id).order("created_at", { ascending: true }).limit(100);
      if (messagesError) throw messagesError;
      return reply({ conversation, messages: messages || [], ai_configured: Boolean(OPENAI_API_KEY) });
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
      if (conversation.ai_enabled && escalationPattern.test(content)) {
        await handoff(db, conversationId, "I've sent this conversation to our human support team because it involves a transaction or account issue that needs a verified check. An agent will reply here. Please don't share your PIN or OTP.");
        return reply({ message: customerMessage, ai_mode: "handoff" });
      }
      if (!conversation.ai_enabled) return reply({ message: customerMessage, ai_mode: "agent" });

      if (!OPENAI_API_KEY) {
        await handoff(db, conversationId, "Your message is saved. Our AI service is not connected yet, so I've placed this chat in the human support queue. A support agent will reply here.");
        return reply({ message: customerMessage, ai_mode: "agent" });
      }

      const { data: recent, error: historyError } = await db.from("sparkle_support_messages")
        .select("sender_type,content").eq("conversation_id", conversationId)
        .order("created_at", { ascending: false }).limit(14);
      if (historyError) throw historyError;
      const systemPrompt = "You are the customer support assistant for TheSparkle, a Nigerian VTU and digital-services platform. Answer only general how-to questions using this context: customers can buy airtime, mobile data, electricity, cable TV, recharge PINs, education PINs, bulk SMS, social media services, virtual numbers, gift cards, game/app top-ups and Telegram products where available. Customers check the prices shown inside Sparkle before confirming because prices and availability can change. Wallet deposits use the Paystack instructions shown in the customer's account. Do not invent prices, transaction status, supplier responses, delivery, account balances or refund outcomes. You do not have access to live transaction, wallet, supplier or account records. For any complaint about a pending/failed purchase, missing deposit, debit, refund, account access, disputed charge or delivery, reply briefly that a human support agent will investigate and start your message with [HANDOFF]. Never request or accept passwords, transaction PINs, bank OTPs, recovery codes or one-time passwords. Never claim to have performed a refund, wallet credit, purchase or status change. Never provide operational instructions that bypass Sparkle's payment controls. Be concise, polite and clear.";
      const ordered = (recent || []).reverse().map((m: any) => ({
        role: m.sender_type === "customer" ? "user" : "assistant",
        content: String(m.content || "").slice(0, 2000),
      }));
      let aiResponse: Response;
      try {
        aiResponse = await fetch("https://api.openai.com/v1/chat/completions", {
          method: "POST",
          headers: { "Authorization": "Bearer " + OPENAI_API_KEY, "Content-Type": "application/json" },
          body: JSON.stringify({
            model: AI_MODEL,
            temperature: 0.2,
            max_tokens: 450,
            messages: [{ role: "system", content: systemPrompt }, ...ordered],
          }),
        });
      } catch (error) {
        console.error("[sparkle-live-chat] OpenAI network request failed", { errorName: error instanceof Error ? error.name : "UnknownError", model: AI_MODEL });
        await handoff(db, conversationId, "I couldn't reach the AI assistant just now. Your message is saved and a human support agent will reply here.");
        return reply({ message: customerMessage, ai_mode: "agent" });
      }
      if (!aiResponse.ok) {
        const errorPayload = await aiResponse.clone().json().catch(() => ({}));
        const providerError = errorPayload?.error || {};
        console.error("[sparkle-live-chat] OpenAI rejected request", {
          status: aiResponse.status,
          errorType: cleanText(providerError.type, 80) || null,
          errorCode: cleanText(providerError.code, 80) || null,
          model: AI_MODEL,
        });
        await handoff(db, conversationId, "The AI assistant is temporarily unavailable. Your message is saved and a human support agent will reply here.");
        return reply({ message: customerMessage, ai_mode: "agent" });
      }
      const payload = await aiResponse.json().catch(() => ({}));
      const rawAnswer = cleanText(payload?.choices?.[0]?.message?.content, 3500);
      if (!rawAnswer) {
        await handoff(db, conversationId, "I couldn't prepare an answer. Your message is saved and a human support agent will reply here.");
        return reply({ message: customerMessage, ai_mode: "agent" });
      }
      const needsAgent = rawAnswer.startsWith("[HANDOFF]");
      const answer = rawAnswer.replace(/^\[HANDOFF\]\s*/i, "").trim();
      const aiMessage = await insertMessage(db, conversationId, "assistant", answer || "A support agent will take over this conversation.");
      if (needsAgent) {
        await db.from("sparkle_support_conversations").update({ status: "waiting", ai_enabled: false }).eq("id", conversationId);
      }
      return reply({ message: customerMessage, ai_message: aiMessage, ai_mode: needsAgent ? "handoff" : "active" });
    }

    if (action === "customer_history") {
      const conversationId = cleanText(body.conversation_id, 80);
      if (!conversationId) return reply({ error: "Conversation ID is required." }, 400);
      const conversation = await ownedConversation(db, conversationId, user.id);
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
          .select("id,customer_id,subject,status,assigned_agent_id,ai_enabled,last_message_at,created_at,updated_at")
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
          .select("id,customer_id,status,assigned_agent_id,ai_enabled,subject")
          .eq("id", id).maybeSingle();
        if (error || !conversation) return reply({ error: "Conversation not found." }, 404);
        const { data: messages, error: msgError } = await db.from("sparkle_support_messages")
          .select("id,conversation_id,sender_type,sender_id,content,created_at")
          .eq("conversation_id", id).order("created_at", { ascending: true }).limit(200);
        if (msgError) throw msgError;
        return reply({ conversation, messages: messages || [] });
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
