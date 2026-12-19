(function () {
  "use strict";
  const client = typeof supabaseClient !== "undefined" ? supabaseClient : window.supabaseClient;
  const root = document.getElementById("sparkle-support-widget");
  const form = document.getElementById("sparkle-ai-form");
  const input = document.getElementById("sparkle-ai-input");
  const messagesBox = document.getElementById("sparkle-ai-messages");
  const chatView = document.getElementById("sparkle-ai-chat-view");
  const homeView = document.getElementById("sparkle-support-home-view");
  const sendButton = form && form.querySelector('button[type="submit"]');
  if (!client || !root || !form || !input || !messagesBox || !chatView) return;

  let conversation = null;
  let channel = null;
  let sending = false;
  let loadedIds = new Set();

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
    const label = message.sender_type === "agent" ? "Support agent: " :
      message.sender_type === "assistant" ? "Sparkle assistant: " :
      message.sender_type === "system" ? "" : "";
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
        renderMessage(payload.new);
      })
      .on("postgres_changes", {
        event: "UPDATE",
        schema: "public",
        table: "sparkle_support_conversations",
        filter: "id=eq." + id
      }, function (payload) {
        conversation = payload.new || conversation;
        if (conversation && ["resolved", "closed"].includes(conversation.status)) {
          setStatus("This conversation is closed. Start a new chat to contact support.", "normal");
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
    try {
      const auth = await client.auth.getUser();
      if (auth.error || !auth.data || !auth.data.user) {
        showHome();
        setStatus("Sign in to start a private support conversation. Guest support is available by WhatsApp or email.", "warning");
        return;
      }
      const data = await invoke("customer_start", {});
      conversation = data.conversation;
      cleanMessages(data.messages || []);
      await attachRealtime(conversation.id);
      if (data.ai_configured) {
        setStatus("AI assistant is available. A human agent can take over whenever needed.", "normal");
      } else {
        setStatus("Human support is available here. AI assistant setup is still pending.", "warning");
      }
    } catch (error) {
      setStatus(error.message || "Could not open support chat. Please try again.", "warning");
    }
  }

  function showHome() {
    if (homeView) homeView.hidden = false;
    chatView.hidden = true;
  }

  async function openLiveChat() {
    if (homeView) homeView.hidden = true;
    chatView.hidden = false;
    if (input) input.focus();
    await startChat();
  }

  document.getElementById("sparkle-support-ai")?.addEventListener("click", openLiveChat);
  document.getElementById("sparkle-ai-back")?.addEventListener("click", showHome);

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
      if (conversation.status === "waiting" || !conversation.ai_enabled) {
        setStatus("Your message is with the support team. An agent will reply here.", "normal");
      }
    } catch (error) {
      showLine(error.message || "Message could not be sent. Please try again.", "system");
    } finally {
      sending = false;
      input.disabled = false;
      if (sendButton) sendButton.disabled = false;
      input.focus();
    }
  });

  chatView.querySelectorAll("[data-sparkle-prompt]").forEach(function (button) {
    button.addEventListener("click", function () {
      const prompt = button.getAttribute("data-sparkle-prompt") || "";
      input.value = prompt;
      input.focus();
    });
  });

  document.getElementById("sparkle-ai-close")?.addEventListener("click", async function () {
    if (channel) {
      await client.removeChannel(channel);
      channel = null;
    }
    conversation = null;
    setStatus("Your conversation is saved. Reopen Live Chat to continue.", "normal");
  });
})();
