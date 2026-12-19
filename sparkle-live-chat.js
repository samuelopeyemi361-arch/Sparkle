(function () {
  "use strict";
  const client = typeof supabaseClient !== "undefined" ? supabaseClient : window.supabaseClient;
  const root = document.getElementById("sparkle-support-widget");
  const toggle = document.getElementById("sparkle-support-toggle");
  const unreadBadge = document.getElementById("sparkle-support-unread-badge");
  const liveChatBadge = document.getElementById("sparkle-support-live-chat-badge");
  const panel = document.getElementById("sparkle-support-panel");
  const closeHome = document.getElementById("sparkle-support-close");
  const homeView = document.getElementById("sparkle-support-home-view");
  const chatView = document.getElementById("sparkle-ai-chat-view");
  const messagesBox = document.getElementById("sparkle-ai-messages");
  const input = document.getElementById("sparkle-ai-input");
  const form = document.getElementById("sparkle-ai-form");
  const sendButton = form && form.querySelector('button[type="submit"]');
  const loginLink = document.getElementById("sparkle-live-chat-login");
  const homeSubtitle = root && root.querySelector(".sparkle-support-subtitle");
  if (!client || !root || !toggle || !panel || !closeHome || !homeView || !chatView || !form || !input || !messagesBox) return;

  const WHATSAPP_CHAT = "https://wa.me/2348089206869?text=Hi%20Sparkle%20Support%2C%20I%20have%20a%20question";
  const WHATSAPP_CHANNEL = "https://whatsapp.com/channel/0029Vb91d9lFSAt5b5Uq1l1V";
  const SUPPORT_EMAIL = "support@sparkle.com";
  let conversation = null;
  let channel = null;
  let sending = false;
  let loadedIds = new Set();
  let unreadConversationId = null;

  function setUnread(hasUnread) {
    const unread = !!hasUnread;
    if (unreadBadge) unreadBadge.hidden = !unread;
    if (liveChatBadge) liveChatBadge.hidden = !unread;
    if (toggle) toggle.setAttribute("aria-label", unread ? "Open customer support — unread reply" : "Open customer support");
  }

  function setStatus(text, tone) {
    const node = document.getElementById("sparkle-live-chat-status");
    if (node) {
      node.textContent = text;
      node.dataset.tone = tone || "normal";
    }
  }

  function showLine(text, kind) {
    const node = document.createElement("div");
    node.className = "sparkle-ai-message " + (kind === "user" ? "is-user" : kind === "system" ? "is-system" : "is-assistant");
    node.textContent = String(text || "");
    messagesBox.appendChild(node);
    messagesBox.scrollTop = messagesBox.scrollHeight;
  }

  function renderMessage(message) {
    if (!message || !message.id || loadedIds.has(message.id)) return;
    loadedIds.add(message.id);
    let kind = "assistant";
    if (message.sender_type === "customer") kind = "user";
    if (message.sender_type === "system") kind = "system";
    if (message.sender_type === "assistant") return;
    if (message.sender_type === "system" && /\bAI\b|assistant/i.test(String(message.content || ""))) return;
    const label = message.sender_type === "agent" ? "Support agent: " : "";
    showLine(label + String(message.content || ""), kind);
  }

  function cleanMessages(items) {
    loadedIds = new Set();
    messagesBox.replaceChildren();
    (items || []).forEach(renderMessage);
  }

  async function invoke(action, payload) {
    const result = await client.functions.invoke("sparkle-live-chat", {
      body: Object.assign({ action: action }, payload || {})
    });
    if (result.error) {
      let message = result.error.message || "The support service could not be reached.";
      try {
        const body = await result.error.context.json();
        if (body && body.error) message = body.error;
      } catch (_) {}
      throw new Error(message);
    }
    if (result.data && result.data.error) throw new Error(result.data.error);
    return result.data || {};
  }

  async function refreshHistoryAndMarkRead() {
    if (!conversation) return;
    const data = await invoke("customer_history", { conversation_id: conversation.id });
    conversation = data.conversation || conversation;
    cleanMessages(data.messages || []);
    setUnread(false);
  }

  async function initializeUnreadNotifications() {
    try {
      const auth = await client.auth.getUser();
      if (auth.error || !auth.data || !auth.data.user) return;
      const data = await invoke("customer_unread", {});
      unreadConversationId = data.conversation_id || null;
      setUnread(!!data.has_unread);
      if (unreadConversationId) await attachRealtime(unreadConversationId);
    } catch (error) {
      console.warn("[Sparkle Live Chat] Could not load unread status:", error && error.message);
    }
  }

  async function attachRealtime(id) {
    if (channel) {
      await client.removeChannel(channel);
      channel = null;
    }
    channel = client.channel("sparkle-support-customer-" + id)
      .on("postgres_changes", {
        event: "INSERT",
        schema: "public",
        table: "sparkle_support_messages",
        filter: "conversation_id=eq." + id
      }, function (payload) {
        const message = payload.new || {};
        renderMessage(message);
        if (message.sender_type === "agent") {
          if (panel.classList.contains("is-open") && !chatView.hidden) {
            refreshHistoryAndMarkRead().catch(function () { setUnread(true); });
          } else {
            setUnread(true);
          }
        }
      })
      .on("postgres_changes", {
        event: "UPDATE",
        schema: "public",
        table: "sparkle_support_conversations",
        filter: "id=eq." + id
      }, function (payload) {
        conversation = payload.new || conversation;
        if (conversation && ["resolved", "closed"].includes(conversation.status)) {
          setStatus("This conversation is closed. Send a new message after reopening Live Chat to start a new conversation.", "normal");
          input.disabled = true;
          if (sendButton) sendButton.disabled = true;
        }
      })
      .subscribe(function (status) {
        if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
          setStatus("Live updates are reconnecting. Your messages are still saved.", "warning");
        }
      });
  }

  async function startChat() {
    setStatus("Connecting to support…");
    if (loginLink) loginLink.style.display = "none";
    input.disabled = true;
    if (sendButton) sendButton.disabled = true;
    try {
      const auth = await client.auth.getUser();
      if (auth.error || !auth.data || !auth.data.user) {
        conversation = null;
        cleanMessages([]);
        showLine("Please sign in to start a private, saved support conversation. Use the Login option on Sparkle, then reopen Live Chat. You can also contact support through WhatsApp or email.", "system");
        setStatus("Sign in is required for secure live chat.", "warning");
        if (loginLink) loginLink.style.display = "inline-flex";
        return;
      }
      const data = await invoke("customer_start", {});
      conversation = data.conversation;
      cleanMessages(data.messages || []);
      unreadConversationId = conversation.id;
      await attachRealtime(conversation.id);
      setUnread(false);
      input.disabled = false;
      if (sendButton) sendButton.disabled = false;
      setStatus("Your message will be handled by our human support team.", "normal");
    } catch (error) {
      setStatus(error.message || "Could not open support chat. Please try again.", "warning");
      showLine(error.message || "Could not open support chat. Please try again.", "system");
    }
  }

  function showHome() {
    homeView.hidden = false;
    chatView.hidden = true;
  }

  async function openLiveChat() {
    homeView.hidden = true;
    chatView.hidden = false;
    if (input) input.focus();
    await startChat();
  }

  function setOpen(open) {
    panel.classList.toggle("is-open", open);
    panel.setAttribute("aria-hidden", String(!open));
    toggle.setAttribute("aria-expanded", String(open));
    toggle.setAttribute("aria-label", open ? "Close customer support" : "Open customer support");
    if (!open) {
      panel.classList.remove("is-open");
    } else if (conversation) {
      chatView.hidden = false;
      homeView.hidden = true;
      refreshHistoryAndMarkRead().catch(function () {});
      input.focus();
    } else {
      showHome();
    }
  }

  toggle.addEventListener("click", function () {
    setOpen(!panel.classList.contains("is-open"));
  });
  closeHome.addEventListener("click", function () { setOpen(false); });
  document.getElementById("sparkle-ai-close")?.addEventListener("click", function () { setOpen(false); });
  document.getElementById("sparkle-support-ai")?.addEventListener("click", openLiveChat);
  document.getElementById("sparkle-ai-back")?.addEventListener("click", showHome);
  document.getElementById("sparkle-live-chat-login")?.addEventListener("click", function () {
    window.location.href = "/login";
  });

  document.getElementById("sparkle-support-chat")?.addEventListener("click", function () {
    window.open(WHATSAPP_CHAT, "_blank", "noopener,noreferrer");
  });
  document.getElementById("sparkle-support-channel")?.addEventListener("click", function () {
    window.open(WHATSAPP_CHANNEL, "_blank", "noopener,noreferrer");
  });
  document.getElementById("sparkle-support-email")?.addEventListener("click", function () {
    window.location.href = "mailto:" + SUPPORT_EMAIL;
  });

  document.addEventListener("keydown", function (event) {
    if (event.key === "Escape" && panel.classList.contains("is-open")) setOpen(false);
  });
  document.addEventListener("click", function (event) {
    if (panel.classList.contains("is-open") && !root.contains(event.target)) setOpen(false);
  });

  form.addEventListener("submit", async function (event) {
    event.preventDefault();
    const content = String(input.value || "").trim();
    if (!content || sending) return;
    if (!conversation) {
      await startChat();
      if (!conversation) return;
    }
    sending = true;
    input.disabled = true;
    if (sendButton) sendButton.disabled = true;
    try {
      await invoke("customer_send", {
        conversation_id: conversation.id,
        content: content
      });
      input.value = "";
      const data = await invoke("customer_history", { conversation_id: conversation.id });
      conversation = data.conversation || conversation;
      cleanMessages(data.messages || []);
      setUnread(false);
      setStatus("Your message is with the support team. A human agent will reply here.", "normal");
    } catch (error) {
      showLine(error.message || "Message could not be sent. Please try again.", "system");
      if (/conversation is closed/i.test(error.message || "")) {
        conversation = null;
        setStatus("This conversation has closed. Reopen Live Chat to start a new one.", "warning");
      }
    } finally {
      sending = false;
      input.disabled = !conversation;
      if (sendButton) sendButton.disabled = !conversation;
      input.focus();
    }
  });

  chatView.querySelectorAll("[data-sparkle-prompt]").forEach(function (button) {
    button.addEventListener("click", function () {
      input.value = button.getAttribute("data-sparkle-prompt") || "";
      input.focus();
    });
  });

  if (loginLink) loginLink.style.display = "none";
  if (homeSubtitle) homeSubtitle.textContent = "Choose Live Chat for a saved support conversation, or contact us through WhatsApp or email.";
  initializeUnreadNotifications();
})();