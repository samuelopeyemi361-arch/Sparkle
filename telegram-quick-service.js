(function () {
  "use strict";

  var catalogue = {
    stars: null,
    premium: [],
    rate: null,
    loadedAt: 0,
    loading: null
  };
  var selectedProduct = null;
  var starsQuantity = 50;
  var premiumMonths = 3;
  var serverQuote = null, serverQuoteKey = "", serverQuoteLoadedAt = 0;
  var quoteLoading = false, quoteError = "", quoteRequestSequence = 0;
  var purchaseInProgress = false, pendingReference = "", pendingPollSequence = 0;
  var canRetrySameReference = false;
  try { pendingReference = window.sessionStorage.getItem("thesparkle:telegram:pending") || ""; } catch (_) {}

  function byId(id) {
    return document.getElementById(id);
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch];
    });
  }

  function telegramShareUrl() {
    var url = new URL("/telegram", "https://thesparkle.com.ng");
    if (selectedProduct) {
      url.searchParams.set("product", selectedProduct);
      if (selectedProduct === "stars") url.searchParams.set("quantity", String(starsQuantity));
      if (selectedProduct === "premium") url.searchParams.set("months", String(premiumMonths));
    }
    return url.href;
  }
  function updateTelegramShareRoute() {
    try {
      var url = new URL(window.location.href);
      url.pathname = "/telegram"; url.search = "";
      if (selectedProduct) {
        url.searchParams.set("product", selectedProduct);
        if (selectedProduct === "stars") url.searchParams.set("quantity", String(starsQuantity));
        if (selectedProduct === "premium") url.searchParams.set("months", String(premiumMonths));
      }
      window.history.replaceState(Object.assign({}, window.history.state || {}, { sparkleRoute: true }), "",
        url.pathname + url.search + url.hash);
    } catch (_) {}
  }
  function copyTelegramLinkFallback(link) {
    try {
      var field = document.createElement("textarea");
      field.value = link; field.setAttribute("readonly", "readonly");
      field.style.position = "fixed"; field.style.opacity = "0";
      document.body.appendChild(field); field.select();
      var copied = document.execCommand("copy"); field.remove();
      if (copied) setStatus("Telegram share link copied. You can send it to your customer.", "success");
      return copied;
    } catch (_) { return false; }
  }
  function shareTelegramLink() {
    var link = telegramShareUrl();
    var title = selectedProduct === "stars" ? "Telegram Stars on TheSparkle" :
      (selectedProduct === "premium" ? "Telegram Premium on TheSparkle" : "Telegram Top Up on TheSparkle");
    if (typeof navigator !== "undefined" && typeof navigator.share === "function") {
      navigator.share({ title: title, url: link }).catch(function (error) {
        if (!error || error.name !== "AbortError") setStatus("Could not open sharing. Copy this link: " + link, "warning");
      });
      return;
    }
    try {
      if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        navigator.clipboard.writeText(link).then(function () {
          setStatus("Telegram share link copied. You can send it to your customer.", "success");
        }).catch(function () {
          if (!copyTelegramLinkFallback(link)) window.prompt("Copy this Sparkle Telegram link", link);
        });
        return;
      }
    } catch (_) {}
    if (!copyTelegramLinkFallback(link)) window.prompt("Copy this Sparkle Telegram link", link);
  }
  function restoreTelegramSharedSelection() {
    var params = new URLSearchParams(window.location.search || "");
    var type = String(params.get("product") || "").toLowerCase();
    if (type !== "stars" && type !== "premium") return;
    function applySelection() {
      if (type === "stars") {
        var minimum = catalogue.stars && catalogue.stars.min || 50;
        var maximum = catalogue.stars && catalogue.stars.max || 10000;
        var requested = Number(params.get("quantity"));
        if (!Number.isFinite(requested) || requested < minimum) requested = minimum;
        starsQuantity = Math.min(maximum, Math.floor(requested));
      } else {
        var requestedMonths = Number(params.get("months"));
        var allowedMonths = (catalogue.premium || []).map(function (plan) { return Number(plan.months); });
        premiumMonths = allowedMonths.indexOf(requestedMonths) !== -1 ? requestedMonths : (allowedMonths[0] || 3);
      }
      selectedProduct = type;
      renderTelegramDetails();
    }
    if (catalogue.loadedAt) applySelection();
    else loadCatalogue(false).then(applySelection).catch(function () {});
  }

  function formatNaira(value) {
    var amount = Number(value);
    if (!Number.isFinite(amount) || amount < 0) return "Price unavailable";
    return "₦" + Math.ceil(amount).toLocaleString("en-NG");
  }

  function numberValue(value) {
    var num = Number(value);
    return Number.isFinite(num) && num > 0 ? num : null;
  }

  function rootObject(payload) {
    if (!payload || typeof payload !== "object") return {};
    if (!Array.isArray(payload.data) && payload.data && typeof payload.data === "object") return payload.data;
    return payload;
  }

  function unwrapList(payload) {
    if (Array.isArray(payload)) return payload;
    if (!payload || typeof payload !== "object") return [];
    var candidates = [payload.data, payload.offers, payload.plans, payload.packages, payload.items, payload.prices, payload.tiers];
    for (var i = 0; i < candidates.length; i++) {
      if (Array.isArray(candidates[i])) return candidates[i];
      if (candidates[i] && typeof candidates[i] === "object") {
        var nested = candidates[i].data || candidates[i].offers || candidates[i].plans || candidates[i].items;
        if (Array.isArray(nested)) return nested;
      }
    }
    return [];
  }

  async function supplierCall(action) {
    if (typeof supabaseClient === "undefined" || !supabaseClient.functions) {
      throw new Error("Secure catalogue connection is not ready. Please refresh the page.");
    }
    var result = await supabaseClient.functions.invoke("resellcodes-catalog", {
      body: { action: action }
    });
    if (result.error) throw new Error("Telegram prices are temporarily unavailable. Please try again.");
    if (!result.data || result.data.success !== true) {
      throw new Error(result.data && result.data.error || "Telegram catalogue is temporarily unavailable.");
    }
    return result.data.data;
  }

  function parseStars(payload) {
    var root = rootObject(payload);
    var rows = unwrapList(payload);
    var candidate = root;
    if (!numberValue(candidate.price_per_star_usd || candidate.price_per_star || candidate.unit_price_usd) && rows.length) {
      candidate = rows.find(function (item) {
        return numberValue(item && (item.price_per_star_usd || item.price_per_star || item.unit_price_usd));
      }) || root;
    }

    var unitPrice = numberValue(candidate.price_per_star_usd || candidate.price_per_star || candidate.unit_price_usd);
    var min = Number(candidate.min_amount || candidate.min_quantity || candidate.minimum_quantity || 50);
    var max = Number(candidate.max_amount || candidate.max_quantity || candidate.maximum_quantity || 10000);
    if (!Number.isFinite(min) || min < 50) min = 50;
    if (!Number.isFinite(max) || max > 10000) max = 10000;
    min = Math.ceil(min);
    max = Math.floor(max);

    if (unitPrice && min <= max) {
      return { unitPriceUsd: unitPrice, min: min, max: max };
    }

    // Some supplier responses may expose fixed quantity tiers instead of a unit rate.
    var tiers = rows.map(function (item) {
      var quantity = Number(item && (item.quantity || item.stars || item.amount));
      var price = numberValue(item && (item.price_usd || item.price || item.amount_usd));
      if (!Number.isInteger(quantity) || quantity < 50 || quantity > 10000 || !price) return null;
      return { quantity: quantity, priceUsd: price };
    }).filter(Boolean);
    if (tiers.length) return { tiers: tiers, min: min, max: max };
    throw new Error("The supplier has not returned a valid Telegram Stars price.");
  }

  function parsePremium(payload) {
    var root = rootObject(payload);
    var rows = unwrapList(payload);
    if (!rows.length && root && typeof root === "object") {
      rows = [3, 6, 12].map(function (months) {
        var item = root[String(months)] || root[months + "_months"] || root["months_" + months] ||
          root["premium_" + months];
        if (item && typeof item === "object") return Object.assign({ months: months }, item);
        return item != null ? { months: months, price_usd: item } : null;
      }).filter(Boolean);
    }

    var plans = rows.map(function (item) {
      var months = Number(item && (item.months || item.duration_months || item.period_months || item.term));
      if (![3, 6, 12].includes(months)) {
        var match = String(item && (item.name || item.title || item.label || item.id) || "").match(/\b(3|6|12)\s*(?:months?|mo)\b/i);
        if (match) months = Number(match[1]);
      }
      var price = numberValue(item && (item.price_usd || item.price || item.amount_usd));
      if (![3, 6, 12].includes(months) || !price) return null;
      return { months: months, priceUsd: price, name: String(item.name || (months + " Months Telegram Premium")) };
    }).filter(Boolean);

    var seen = Object.create(null);
    plans = plans.filter(function (plan) {
      if (seen[plan.months]) return false;
      seen[plan.months] = true;
      return true;
    });
    plans.sort(function (a, b) { return a.months - b.months; });
    if (!plans.length) throw new Error("The supplier has not returned valid Telegram Premium plans.");
    return plans;
  }

  async function loadCatalogue(force) {
    if (catalogue.loading) return catalogue.loading;
    if (!force && catalogue.loadedAt && Date.now() - catalogue.loadedAt < 60000 &&
        catalogue.stars && catalogue.premium.length) return catalogue;

    setStatus("Checking Telegram Stars and Premium prices…", "info");
    catalogue.loading = Promise.all([
      supplierCall("telegram_stars"),
      supplierCall("telegram_premium"),
      supplierCall("p2p_rate").catch(function () { return null; })
    ]).then(function (results) {
      catalogue.stars = parseStars(results[0]);
      catalogue.premium = parsePremium(results[1]);
      var rate = results[2] && Number(results[2].rate_ngn);
      catalogue.rate = Number.isFinite(rate) && rate > 0 ? rate : null;
      catalogue.loadedAt = Date.now();
      renderProducts();
      setStatus(catalogue.rate ? "Live Telegram prices are ready." : "Telegram options loaded, but the live P2P rate is unavailable. Prices are hidden until it returns.", catalogue.rate ? "success" : "warning");
      return catalogue;
    }).catch(function (error) {
      setStatus(error && error.message ? error.message : "Telegram catalogue is temporarily unavailable.", "error");
      throw error;
    }).finally(function () {
      catalogue.loading = null;
    });
    return catalogue.loading;
  }

  function setStatus(message, kind) {
    var status = byId("telegramStatus");
    if (!status) return;
    status.className = "tqs-status" + (kind ? " is-" + kind : "");
    status.textContent = message || "";
  }

  function renderProducts() {
    var list = byId("telegramProducts");
    if (!list) return;
    var starsTitle = "Telegram Stars";
    var premiumTitle = "Telegram Premium";
    var starsDescription = "Send Stars to a public Telegram username. 50–10,000 Stars.";
    var premiumDescription = "Gift a 3, 6 or 12-month Premium subscription to a username.";
    list.innerHTML =
      '<div class="tqs-product-grid">' +
        '<button type="button" class="tqs-product-card" data-telegram-product="stars">' +
          '<span class="tqs-product-art tqs-stars-art"><img src="https://kupistars.ru/storage/278/conversions/6maOkCDFEO6RkUsaT3PnlR3rwtd8JH-metaNTU1NS5wbmc%3D--full.jpg" alt="Telegram Stars" loading="eager"></span>' +
          '<span class="tqs-product-name">' + starsTitle + '</span>' +
          '<span class="tqs-product-description">' + starsDescription + '</span>' +
          '<span class="tqs-product-action">Choose Stars <b>›</b></span>' +
        '</button>' +
        '<button type="button" class="tqs-product-card" data-telegram-product="premium">' +
          '<span class="tqs-product-art tqs-premium-art"><img src="https://telegram.org/file/464001305/110b0/-bpC5P3HJp4.6317/a2b79589744c739331" alt="Telegram Premium" loading="eager"></span>' +
          '<span class="tqs-product-name">' + premiumTitle + '</span>' +
          '<span class="tqs-product-description">' + premiumDescription + '</span>' +
          '<span class="tqs-product-action">Choose Premium <b>›</b></span>' +
        '</button>' +
      '</div>';
  }

  function getWalletBalance() {
    var node = byId("walletBalance");
    if (!node) return null;
    var raw = String(node.textContent || "").replace(/[^\d.,]/g, "").replace(/,/g, "");
    var amount = Number(raw);
    return Number.isFinite(amount) ? amount : null;
  }

  function currentTelegramUsername() {
    var input = byId("telegramUsername");
    return input ? input.value.trim().replace(/^@+/, "") : "";
  }

  function validTelegramUsername(value) {
    return /^[A-Za-z0-9_]{5,32}$/.test(String(value || "").replace(/^@+/, ""));
  }

  function currentSelectionKey() {
    if (!selectedProduct) return "";
    return selectedProduct === "stars" ? "stars:" + String(starsQuantity) : "premium:" + String(premiumMonths);
  }

  function currentProductPrice() {
    if (!serverQuote || serverQuoteKey !== currentSelectionKey()) return null;
    var amount = Number(serverQuote.amountNgn);
    return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
  }

  function catalogueEstimatedPrice() {
    if (!selectedProduct || !catalogue.rate || !(Number(catalogue.rate) > 0)) return null;
    var priceUsd = null;
    if (selectedProduct === "stars") {
      var stars = catalogue.stars || {};
      if (Array.isArray(stars.tiers) && stars.tiers.length) {
        var tier = stars.tiers.find(function (item) { return Number(item.quantity) === Number(starsQuantity); });
        priceUsd = tier ? Number(tier.priceUsd) : null;
      } else {
        var unit = Number(stars.unitPriceUsd);
        priceUsd = Number.isFinite(unit) && unit > 0 ? unit * Number(starsQuantity) : null;
      }
    } else {
      var plan = catalogue.premium.find(function (item) { return Number(item.months) === Number(premiumMonths); });
      priceUsd = plan ? Number(plan.priceUsd) : null;
    }
    if (!Number.isFinite(priceUsd) || priceUsd <= 0) return null;
    var amount = Math.ceil(priceUsd * Number(catalogue.rate));
    return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
  }

  // Display estimates from live catalogue data, but keep payment locked until
  // the server has independently refreshed and verified the quote.
  function displayedProductPrice() {
    var verified = currentProductPrice();
    return verified != null ? verified : catalogueEstimatedPrice();
  }

  async function refreshServerQuote() {
    if (!selectedProduct || typeof supabaseClient === "undefined" || !supabaseClient.functions) return;
    var sequence = ++quoteRequestSequence;
    var key = currentSelectionKey();
    serverQuote = null;
    serverQuoteKey = "";
    serverQuoteLoadedAt = 0;
    quoteLoading = true;
    quoteError = "";
    updateOrderSummary();
    try {
      var body = { action: "quote", type: selectedProduct,
        quantity: selectedProduct === "stars" ? starsQuantity : undefined,
        months: selectedProduct === "premium" ? premiumMonths : undefined };
      var result = await supabaseClient.functions.invoke("sparkle-telegram-purchase", { body: body });
      if (sequence !== quoteRequestSequence) return;
      if (result.error) throw new Error(result.data && result.data.error || result.error.message || "Could not verify the live Telegram price.");
      if (!result.data || result.data.success !== true || !result.data.quote) {
        throw new Error(result.data && result.data.error || "The live Telegram price is unavailable.");
      }
      if (key !== currentSelectionKey()) return;
      serverQuote = result.data.quote;
      serverQuoteKey = key;
      serverQuoteLoadedAt = Date.now();
    } catch (error) {
      if (sequence === quoteRequestSequence) quoteError = error && error.message ? error.message : "The live Telegram price is unavailable.";
    } finally {
      if (sequence === quoteRequestSequence) {
        quoteLoading = false;
        renderTelegramDetails(true);
      }
    }
  }

  function setPurchaseStatus(message, kind) {
    var node = byId("telegramPurchaseStatus");
    if (!node) return;
    node.className = "tqs-purchase-status" + (kind ? " is-" + kind : "");
    node.textContent = message || "";
  }

  function updatePurchaseAvailability() {
    var button = byId("telegramPurchaseButton");
    if (!button) return;
    var pin = byId("telegramPin");
    var pinValue = pin ? pin.value.trim() : "";
    var ready = validTelegramUsername(currentTelegramUsername()) &&
      /^\d{4}$/.test(pinValue) && currentProductPrice() != null &&
      Date.now() - serverQuoteLoadedAt < 60000;
    button.disabled = purchaseInProgress || !!pendingReference || !ready;
    button.textContent = purchaseInProgress ? "Submitting order…" : (pendingReference ? "Order processing…" : "Confirm and Pay");
    var check = byId("telegramCheckStatusButton");
    if (check) check.hidden = !pendingReference;
    var retry = byId("telegramRetrySameButton");
    if (retry) retry.hidden = !pendingReference || !canRetrySameReference;
  }

  function savePendingReference(reference) {
    pendingReference = reference || "";
    if (!pendingReference) canRetrySameReference = false;
    try {
      if (pendingReference) window.sessionStorage.setItem("thesparkle:telegram:pending", pendingReference);
      else window.sessionStorage.removeItem("thesparkle:telegram:pending");
    } catch (_) {}
    updatePurchaseAvailability();
  }

  function createTelegramRequestId() {
    var value = window.crypto && typeof window.crypto.randomUUID === "function"
      ? window.crypto.randomUUID()
      : String(Date.now()) + "-" + String(Math.floor(Math.random() * 1000000000));
    return value.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 80);
  }

  function telegramWait(ms) {
    return new Promise(function (resolve) { window.setTimeout(resolve, ms); });
  }

  async function readTelegramInvokeError(error) {
    try {
      var context = error && error.context;
      if (context && typeof context.clone === "function") {
        var response = context.clone();
        var payload = await response.json().catch(function () { return null; });
        if (payload && typeof payload === "object") return payload;
      }
    } catch (_) {}
    return null;
  }

  async function checkTelegramOrder(reference) {
    var result = await supabaseClient.functions.invoke("sparkle-telegram-purchase", {
      body: { action: "check", reference: reference }
    });
    if (result.error) {
      var errorPayload = await readTelegramInvokeError(result.error);
      if (errorPayload) return errorPayload;
      throw new Error(result.error.message || "Could not check Telegram order status.");
    }
    return result.data || {};
  }

  function applyTelegramOrderResult(result, reference) {
    var state = String(result && result.status || "").toLowerCase();
    if (state === "successful" || (result && result.success === true)) {
      savePendingReference("");
      setPurchaseStatus("Telegram delivery is confirmed. Your wallet transaction is complete. Reference: " + (result.reference || reference), "success");
      return "done";
    }
    if (state === "refunded") {
      savePendingReference("");
      setPurchaseStatus(result.error || "The supplier confirmed a refund. Your Sparkle wallet has been refunded.", "warning");
      return "done";
    }
    if (state === "not_started") {
      savePendingReference("");
      setPurchaseStatus(result.error || "The Telegram order was not started. No wallet deduction was made.", "error");
      return "not_started";
    }
    if (state === "pending") {
      canRetrySameReference = false;
      savePendingReference(reference);
      setPurchaseStatus(result.error || result.message || "Your Telegram order is processing. Your funds remain reserved until the supplier confirms delivery. Do not order again.", "pending");
      return "pending";
    }
    if (state === "not_found") {
      savePendingReference(reference);
      canRetrySameReference = true;
      updatePurchaseAvailability();
      setPurchaseStatus("No wallet reservation is visible yet. You can retry using the same request reference; Sparkle will block a duplicate if the first request has already started.", "warning");
      return "not_found";
    }
    setPurchaseStatus(result.error || "Telegram order status is not confirmed. Do not submit another order.", "pending");
    return "pending";
  }

  async function pollTelegramOrder(reference, attempts) {
    var sequence = ++pendingPollSequence;
    for (var i = 0; i < attempts; i++) {
      if (pendingReference !== reference || sequence !== pendingPollSequence) return;
      await telegramWait(5000);
      if (pendingReference !== reference || sequence !== pendingPollSequence) return;
      try {
        var result = await checkTelegramOrder(reference);
        if (applyTelegramOrderResult(result, reference) === "done") return;
      } catch (error) {
        setPurchaseStatus(error && error.message ? error.message : "Status check is temporarily unavailable. Your funds remain reserved.", "pending");
      }
    }
    if (pendingReference === reference) {
      setPurchaseStatus("Telegram is still processing. Your funds remain reserved. Use Check Order Status to refresh; do not submit another order.", "pending");
    }
  }

  async function manuallyCheckTelegramOrder() {
    if (!pendingReference || purchaseInProgress) return;
    var reference = pendingReference;
    purchaseInProgress = true;
    updatePurchaseAvailability();
    setPurchaseStatus("Checking the supplier’s Telegram order…", "pending");
    try {
      var result = await checkTelegramOrder(reference);
      if (applyTelegramOrderResult(result, reference) === "pending") pollTelegramOrder(reference, 4);
    } catch (error) {
      setPurchaseStatus(error && error.message ? error.message : "Telegram status check failed. Your funds remain reserved.", "pending");
    } finally {
      purchaseInProgress = false;
      updatePurchaseAvailability();
    }
  }

  async function startTelegramPurchase(retrySameReference) {
    if (purchaseInProgress || (pendingReference && !retrySameReference) || !selectedProduct) return;
    var username = currentTelegramUsername();
    var pinInput = byId("telegramPin");
    var pin = pinInput ? pinInput.value.trim() : "";
    if (!validTelegramUsername(username)) {
      setPurchaseStatus("Enter a valid public Telegram username before continuing.", "error");
      return;
    }
    if (!/^\d{4}$/.test(pin)) {
      setPurchaseStatus("Enter your 4-digit transaction PIN.", "error");
      if (pinInput) pinInput.focus();
      return;
    }
    if (!serverQuote || serverQuoteKey !== currentSelectionKey() || Date.now() - serverQuoteLoadedAt >= 60000) {
      setPurchaseStatus("Refreshing the live supplier price. Review the updated total before confirming payment.", "pending");
      await refreshServerQuote();
      setPurchaseStatus("The live price has been refreshed. Review your order and press Confirm and Pay again.", "warning");
      return;
    }

    var requestId = retrySameReference && pendingReference
      ? pendingReference.replace(/^SPK-TG-/, "")
      : createTelegramRequestId();
    var reference = retrySameReference && pendingReference
      ? pendingReference
      : "SPK-TG-" + requestId;
    canRetrySameReference = false;
    purchaseInProgress = true;
    updatePurchaseAvailability();
    setPurchaseStatus("Verifying your PIN and submitting the Telegram order…", "pending");
    var body = {
      action: "purchase", type: selectedProduct, telegram_username: username,
      quantity: selectedProduct === "stars" ? starsQuantity : undefined,
      months: selectedProduct === "premium" ? premiumMonths : undefined,
      expected_amount_ngn: currentProductPrice(), pin: pin, request_id: requestId
    };
    try {
      var result = await supabaseClient.functions.invoke("sparkle-telegram-purchase", { body: body });
      if (pinInput) pinInput.value = "";
      if (result.error) {
        var errorPayload = await readTelegramInvokeError(result.error);
        if (errorPayload && errorPayload.status === "not_started") {
          setPurchaseStatus(errorPayload.error || "The Telegram request was not started. No wallet deduction was made.", "error");
          if (errorPayload.refresh_required) await refreshServerQuote();
        } else {
          var checked = await checkTelegramOrder(reference).catch(function () { return null; });
          if (checked && checked.status && checked.status !== "not_found") {
            if (applyTelegramOrderResult(checked, reference) === "pending") pollTelegramOrder(reference, 5);
          } else {
            savePendingReference(reference);
            setPurchaseStatus(errorPayload && errorPayload.error || result.error.message || "The response is uncertain. Check this same reference before trying again: " + reference, "warning");
          }
        }
      } else {
        var response = result.data || {};
        if (applyTelegramOrderResult(response, reference) === "pending") pollTelegramOrder(reference, 6);
      }
    } catch (error) {
      if (pinInput) pinInput.value = "";
      savePendingReference(reference);
      setPurchaseStatus(error && error.message ? error.message : "The Telegram response is uncertain. Check this order before trying again.", "warning");
      pollTelegramOrder(reference, 5);
    } finally {
      purchaseInProgress = false;
      updatePurchaseAvailability();
    }
  }
  function renderTelegramDetails(skipQuoteRefresh) {
    var details = byId("telegramDetails");
    var products = byId("telegramProducts");
    if (!details || !products || !selectedProduct) return;
    products.hidden = true;
    details.hidden = false;

    var title = selectedProduct === "stars" ? "Telegram Stars" : "Telegram Premium";
    var subtitle = selectedProduct === "stars"
      ? "Choose how many Stars to send."
      : "Choose the Premium subscription period.";
    var selection = "";
    if (selectedProduct === "stars") {
      var stars = catalogue.stars || {};
      if (stars.tiers) {
        selection = '<div class="tqs-tier-list">' + stars.tiers.map(function (tier) {
          return '<button type="button" class="tqs-tier' + (starsQuantity === tier.quantity ? ' is-selected' : '') +
            '" data-stars-tier="' + tier.quantity + '"><span>' + tier.quantity.toLocaleString("en-NG") +
            ' Stars</span><strong>' + (catalogue.rate ? formatNaira(tier.priceUsd * catalogue.rate) : "Price unavailable") +
            '</strong></button>';
        }).join("") + '</div>';
      } else {
        var min = stars.min || 50;
        var max = stars.max || 10000;
        selection = '<label class="tqs-field"><span>Number of Stars</span>' +
          '<input id="telegramStarsQuantity" type="number" inputmode="numeric" min="' + min + '" max="' + max +
          '" step="1" value="' + Math.max(min, Math.min(max, starsQuantity)) + '">' +
          '<small>Minimum ' + min.toLocaleString("en-NG") + ' · Maximum ' + max.toLocaleString("en-NG") + '</small></label>';
      }
    } else {
      selection = '<div class="tqs-plan-list">' + catalogue.premium.map(function (plan) {
        return '<button type="button" class="tqs-plan' + (premiumMonths === plan.months ? ' is-selected' : '') +
          '" data-premium-months="' + plan.months + '"><span>' + escapeHtml(plan.name) +
          '</span><strong>' + (catalogue.rate ? formatNaira(plan.priceUsd * catalogue.rate) : "Price unavailable") +
          '</strong></button>';
      }).join("") + '</div>';
    }

    var usernameValid = validTelegramUsername(currentTelegramUsername());
    var verifiedPrice = currentProductPrice();
    var estimatePrice = displayedProductPrice();
    var balance = getWalletBalance();
    var quantity = selectedProduct === "stars" ? starsQuantity.toLocaleString("en-NG") + " Stars" : premiumMonths + " Months";
    var priceLabel = estimatePrice == null
      ? (quoteLoading ? "Checking live price…" : "Price unavailable")
      : formatNaira(estimatePrice);
    var nameLabel = selectedProduct === "stars" ? "Stars" : "Premium plan";

    details.innerHTML =
      '<div class="tqs-backbar"><button type="button" class="tqs-back" data-telegram-back>‹ Telegram services</button><button type="button" class="tqs-share" data-telegram-share>↗ Share link</button></div>' +
      '<div class="tqs-context"><img class="tqs-telegram-logo" src="https://telegram.org/img/t_logo.png" alt="Telegram" width="42" height="42"><div><h2>' + title + '</h2><p>' + subtitle + '</p></div></div>' +
      '<section class="tqs-card"><div class="tqs-section-heading"><span>' +
        (selectedProduct === "stars" ? "SELECT STAR QUANTITY" : "CHOOSE SUBSCRIPTION") +
        '</span><span>PRICE</span></div>' + selection + '</section>' +
      '<section class="tqs-card tqs-order"><div class="tqs-section-heading">YOUR ORDER</div>' +
        '<div class="tqs-notice">Enter the recipient’s public Telegram username, with or without @. You do not need their password or login code.</div>' +
        '<label class="tqs-field"><span>Telegram username</span>' +
          '<input id="telegramUsername" type="text" inputmode="text" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="33" placeholder="@username" value="' + escapeHtml(window.__sparkleTelegramUsername || "") + '">' +
          '<small>Use the public username of the person receiving the Stars or Premium.</small></label>' +
        '<label class="tqs-field"><span>4-digit transaction PIN</span>' +
          '<input id="telegramPin" type="password" inputmode="numeric" autocomplete="off" maxlength="4" pattern="[0-9]*" placeholder="Enter transaction PIN">' +
          '<small>Your PIN is verified securely by Sparkle. Never share it with anyone.</small></label>' +
        '<div class="tqs-order-summary">' +
          '<div class="tqs-summary-row"><span>' + nameLabel + '</span><strong>' + escapeHtml(quantity) + '</strong></div>' +
          '<div class="tqs-summary-row"><span>Telegram username</span><strong>' + (usernameValid ? "@" + escapeHtml(currentTelegramUsername()) : "Not entered") + '</strong></div>' +
          '<div class="tqs-summary-row"><span>Wallet balance</span><strong>' + (balance == null ? "Unavailable" : formatNaira(balance)) + '</strong></div>' +
          '<div class="tqs-summary-row tqs-total"><span>Estimated total</span><strong>' + priceLabel + '</strong></div>' +
        '</div>' +
        '<p class="tqs-footnote">' + (verifiedPrice != null && serverQuote && serverQuoteKey === currentSelectionKey()
          ? "Final price verified by Sparkle using the current supplier price and Bybit P2P rate."
          : (estimatePrice != null
            ? "Estimated from the latest supplier catalogue and Bybit P2P rate. Sparkle must confirm the final server quote before payment can proceed."
            : (quoteLoading ? "Checking current supplier pricing and the Bybit P2P rate…" : (quoteError || "A current price is unavailable. Refresh before ordering.")))) +
        '</p>' +
        '<button type="button" id="telegramPurchaseButton" class="tqs-purchase-button" data-telegram-purchase disabled>Confirm and Pay</button>' +
        '<button type="button" id="telegramCheckStatusButton" class="tqs-check-button" data-telegram-check-order' + (pendingReference ? '' : ' hidden') + '>Check Order Status</button>' +
        '<button type="button" id="telegramRetrySameButton" class="tqs-check-button" data-telegram-retry-same' + (canRetrySameReference ? '' : ' hidden') + '>Retry Safely With Same Reference</button>' +
      '</section>' +
      '<div id="telegramPurchaseStatus" class="tqs-purchase-status" role="status" aria-live="polite">' +
        (pendingReference ? 'A previous Telegram order is still awaiting a final supplier status. Check it before placing another order.' : '') +
      '</div>' +
      '<div id="telegramInputStatus" class="tqs-input-status" role="status" aria-live="polite"></div>';

    bindDetailInputs();
    updatePurchaseAvailability();
    if (!skipQuoteRefresh) refreshServerQuote();
  }

  function updateOrderSummary() {
    var details = byId("telegramDetails");
    if (!details || details.hidden) return;
    var username = currentTelegramUsername();
    var usernameRow = details.querySelector(".tqs-summary-row:nth-child(2) strong");
    if (usernameRow) usernameRow.textContent = validTelegramUsername(username) ? "@" + username : "Not entered";
    var priceRow = details.querySelector(".tqs-total strong");
    var displayedPrice = displayedProductPrice();
    if (priceRow) priceRow.textContent = displayedPrice == null
      ? (quoteLoading ? "Checking live price…" : "Price unavailable")
      : formatNaira(displayedPrice);
    updatePurchaseAvailability();
  }

  function bindDetailInputs() {
    var username = byId("telegramUsername");
    if (username) {
      username.addEventListener("input", function () {
        window.__sparkleTelegramUsername = username.value;
        updateOrderSummary();
        var status = byId("telegramInputStatus");
        if (status) {
          status.textContent = username.value && !validTelegramUsername(username.value)
            ? "Enter a valid public Telegram username (5–32 letters, numbers or underscores)."
            : "";
        }
        updatePurchaseAvailability();
      });
    }
    var pin = byId("telegramPin");
    if (pin) pin.addEventListener("input", function () {
      pin.value = pin.value.replace(/[^0-9]/g, "").slice(0, 4);
      updatePurchaseAvailability();
    });
    var quantity = byId("telegramStarsQuantity");
    if (quantity) {
      quantity.addEventListener("input", function () {
        var value = Number(quantity.value);
        starsQuantity = Number.isFinite(value) ? Math.floor(value) : 0;
        updateOrderSummary();
        var status = byId("telegramInputStatus");
        if (status) {
          var min = catalogue.stars.min || 50;
          var max = catalogue.stars.max || 10000;
          status.textContent = starsQuantity < min || starsQuantity > max
            ? "Enter a quantity between " + min.toLocaleString("en-NG") + " and " + max.toLocaleString("en-NG") + " Stars."
            : "";
        }
      });
      quantity.addEventListener("blur", function () {
        var min = catalogue.stars.min || 50;
        var max = catalogue.stars.max || 10000;
        var value = Math.floor(Number(quantity.value));
        if (!Number.isFinite(value)) value = min;
        starsQuantity = Math.max(min, Math.min(max, value));
        quantity.value = starsQuantity;
        updateTelegramShareRoute();
        updateOrderSummary();
        refreshServerQuote();
      });
    }
  }

  function openProduct(type) {
    selectedProduct = type;
    if (type === "stars" && catalogue.stars) {
      starsQuantity = catalogue.stars.tiers && catalogue.stars.tiers.length
        ? catalogue.stars.tiers[0].quantity
        : (catalogue.stars.min || 50);
    }
    if (type === "premium" && catalogue.premium.length) premiumMonths = catalogue.premium[0].months;
    updateTelegramShareRoute();
    renderTelegramDetails();
  }

  function backToProducts() {
    selectedProduct = null;
    updateTelegramShareRoute();
    var details = byId("telegramDetails");
    var products = byId("telegramProducts");
    if (details) details.hidden = true;
    if (products) products.hidden = false;
  }

  function bindPageEvents() {
    var page = byId("telegramPage");
    if (!page || page.__telegramBound) return;
    page.__telegramBound = true;
    page.addEventListener("click", function (event) {
      var shareButton = event.target.closest("[data-telegram-share], [data-telegram-share-service]");
      if (shareButton) { shareTelegramLink(); return; }
      var productButton = event.target.closest("[data-telegram-product]");
      if (productButton) {
        openProduct(productButton.getAttribute("data-telegram-product"));
        return;
      }
      var tier = event.target.closest("[data-stars-tier]");
      if (tier) {
        starsQuantity = Number(tier.getAttribute("data-stars-tier"));
        updateTelegramShareRoute();
        renderTelegramDetails();
        return;
      }
      var plan = event.target.closest("[data-premium-months]");
      if (plan) {
        premiumMonths = Number(plan.getAttribute("data-premium-months"));
        updateTelegramShareRoute();
        renderTelegramDetails();
        return;
      }
      if (event.target.closest("[data-telegram-purchase]")) {
        startTelegramPurchase();
        return;
      }
      if (event.target.closest("[data-telegram-check-order]")) {
        manuallyCheckTelegramOrder();
        return;
      }
      if (event.target.closest("[data-telegram-retry-same]")) {
        startTelegramPurchase(true);
        return;
      }
      if (event.target.closest("[data-telegram-back]")) backToProducts();
      if (event.target.closest("[data-telegram-refresh]")) {
        catalogue.loadedAt = 0;
        loadCatalogue(true).catch(function () {});
      }
    });
  }

  function buildPage() {
    var dashboard = byId("dashboard");
    if (!dashboard || byId("telegramPage")) return;
    // Keep the dynamic page inside dashboard main content, above its social footer.
    var contentRoot = dashboard.querySelector(".dashbody > .wrap") || dashboard;
    var holder = document.createElement("div");
    holder.innerHTML =
      '<section class="page" id="telegramPage">' +
        '<div class="service-page tqs-page">' +
          '<div class="data-topbar">' +
            '<button type="button" class="data-back" onclick="showDashPage(\'home\',document.querySelector(\'.nav-item\'))" aria-label="Back to home">‹</button>' +
            '<h1>Telegram</h1>' +
            '<button type="button" class="tqs-share" data-telegram-share-service aria-label="Share Telegram service link">↗</button>' +
            '<button type="button" class="tqs-refresh" data-telegram-refresh aria-label="Refresh Telegram prices">↻</button>' +
          '</div>' +
          '<p class="tqs-intro">Choose a Telegram service and prepare your order.</p>' +
          '<div id="telegramStatus" class="tqs-status" role="status" aria-live="polite">Loading Telegram services…</div>' +
          '<div id="telegramProducts"></div>' +
          '<div id="telegramDetails" hidden></div>' +
          '<p class="tqs-page-foot">Telegram Stars and Premium are sent to a public Telegram username. Never share your password or login code.</p>' +
        '</div>' +
      '</section>';
    var page = holder.firstElementChild;
    if (page) contentRoot.appendChild(page);

    if (!byId("sparkle-telegram-service-style")) {
      var style = document.createElement("style");
      style.id = "sparkle-telegram-service-style";
      style.textContent = [
        "#dashboard #telegramPage{width:100%;max-width:100%;min-width:0;box-sizing:border-box;overflow-x:hidden}",
        "#dashboard #telegramPage .tqs-page{width:100%;max-width:760px;min-width:0;box-sizing:border-box;overflow-x:hidden;margin:0 auto;padding:0 2px 24px;background:#f8f9fa}",
        "#dashboard #telegramPage .tqs-page *{min-width:0;box-sizing:border-box}",
        "#dashboard #telegramPage img{max-width:100%}",
        "#dashboard #telegramPage .data-topbar{display:flex;align-items:center;gap:10px;margin-bottom:12px}",
        "#dashboard #telegramPage .data-topbar h1{flex:1;min-width:0;margin:0;color:#111827;font-size:22px;font-weight:750;letter-spacing:-.03em}",
        "#dashboard #telegramPage .tqs-refresh,#dashboard #telegramPage .tqs-share{width:40px;height:40px;flex:0 0 40px;border:1px solid #e5e7eb;border-radius:10px;background:#fff;color:#6b7280;font-size:16px;cursor:pointer}",
        "#dashboard #telegramPage .tqs-share{color:#4f46e5;background:#f7f7ff;border-color:#e0dfff}",
        "#dashboard #telegramPage .tqs-backbar{display:flex;align-items:center;justify-content:space-between;gap:10px}",
        "#dashboard #telegramPage .tqs-intro{margin:0 0 12px;color:#6b7280;font-size:12px;line-height:1.5}",
        "#dashboard #telegramPage .tqs-status{margin:7px 0 12px;color:#6b7280;font-size:11px;line-height:1.4}",
        "#dashboard #telegramPage .tqs-status.is-success{display:none}",
        "#dashboard #telegramPage .tqs-status.is-warning{color:#936a16}",
        "#dashboard #telegramPage .tqs-status.is-error{color:#b42318}",
        "#dashboard #telegramPage .tqs-product-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}",
        "#dashboard #telegramPage .tqs-product-card{display:flex;flex-direction:column;align-items:stretch;gap:10px;min-width:0;padding:12px;border:1px solid #e5e7eb;border-radius:12px;background:#fff;color:#111827;text-align:left;box-shadow:none;cursor:pointer;font:inherit}",
        "#dashboard #telegramPage .tqs-product-art{display:grid;place-items:center;width:100%;aspect-ratio:4/3;overflow:hidden;border-radius:9px;background:#f8f9fa;font-size:54px;font-weight:700}",
        "#dashboard #telegramPage .tqs-product-art img{display:block;width:100%;height:100%;max-width:100%;object-fit:contain;border-radius:9px}",
        "#dashboard #telegramPage .tqs-stars-art{color:#8a5cf6;background:linear-gradient(145deg,#f0eaff,#e7eaff)}",
        "#dashboard #telegramPage .tqs-premium-art{color:#c08b1d;background:linear-gradient(145deg,#fff4d8,#f7e8bb)}",
        "#dashboard #telegramPage .tqs-product-name{color:#111827;font-size:14px;font-weight:700;line-height:1.35}",
        "#dashboard #telegramPage .tqs-product-description{min-height:42px;color:#6b7280;font-size:11px;line-height:1.45}",
        "#dashboard #telegramPage .tqs-product-action{display:flex;justify-content:space-between;align-items:center;padding-top:8px;border-top:1px solid #f3f4f6;color:#4f46e5;font-size:11px;font-weight:700}",
        "#dashboard #telegramPage .tqs-backbar{margin:2px 0 14px}",
        "#dashboard #telegramPage .tqs-back{border:0;background:transparent;color:#111827;padding:7px 2px;font-size:14px;cursor:pointer}",
        "#dashboard #telegramPage .tqs-context{display:flex;align-items:center;gap:11px;min-width:0;margin:0 0 16px}",
        "#dashboard #telegramPage .tqs-context .tqs-telegram-logo{display:block;width:42px;height:42px;flex:0 0 42px;object-fit:contain;border:0;border-radius:50%}",
        "#dashboard #telegramPage .tqs-context-art{display:grid;place-items:center;width:48px;height:48px;flex:0 0 48px;border:1px solid #e5e7eb;border-radius:10px;font-size:26px}",
        "#dashboard #telegramPage .tqs-context h2{margin:0 0 3px;color:#111827;font-size:18px;line-height:1.25;font-weight:700}",
        "#dashboard #telegramPage .tqs-context p{margin:0;color:#6b7280;font-size:12px}",
        "#dashboard #telegramPage .tqs-card{margin:0 0 14px;padding:14px;border:1px solid #e5e7eb;border-radius:14px;background:#fff}",
        "#dashboard #telegramPage .tqs-section-heading{display:flex;justify-content:space-between;gap:10px;margin:0 1px 10px;color:#6b7280;font-size:11px;font-weight:700;letter-spacing:.06em}",
        "#dashboard #telegramPage .tqs-tier-list,#dashboard #telegramPage .tqs-plan-list{display:flex;flex-direction:column;gap:5px}",
        "#dashboard #telegramPage .tqs-tier,#dashboard #telegramPage .tqs-plan{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;padding:11px 10px;border:0;border-bottom:1px solid #f3f4f6;border-radius:7px;background:#fff;color:#111827;text-align:left;cursor:pointer;font:inherit}",
        "#dashboard #telegramPage .tqs-tier.is-selected,#dashboard #telegramPage .tqs-plan.is-selected{background:#eef2ff}",
        "#dashboard #telegramPage .tqs-tier span,#dashboard #telegramPage .tqs-plan span{min-width:0;font-size:13px;font-weight:650;overflow-wrap:anywhere}",
        "#dashboard #telegramPage .tqs-tier strong,#dashboard #telegramPage .tqs-plan strong{flex:0 0 auto;padding:5px 9px;border-radius:7px;background:#f3f4f6;color:#4b5563;font-size:12px;font-weight:650;font-variant-numeric:tabular-nums}",
        "#dashboard #telegramPage .tqs-tier.is-selected strong,#dashboard #telegramPage .tqs-plan.is-selected strong{background:#e0e7ff;color:#5b5ad0}",
        "#dashboard #telegramPage .tqs-field{display:block;margin:0 0 12px;color:#4b5563;font-size:11px;font-weight:650}",
        "#dashboard #telegramPage .tqs-field input{display:block;box-sizing:border-box;width:100%;height:42px;margin-top:6px;padding:0 12px;border:1px solid #e5e7eb;border-radius:9px;background:#fff;color:#111827;font-size:13px;outline:none}",
        "#dashboard #telegramPage .tqs-field input:focus{border-color:#a5b4fc;box-shadow:0 0 0 3px rgba(99,102,241,.10)}",
        "#dashboard #telegramPage .tqs-field small{display:block;margin-top:5px;color:#9ca3af;font-size:10px;font-weight:400}",
        "#dashboard #telegramPage .tqs-notice{margin-bottom:13px;padding:12px;border-radius:9px;background:#f3f4f6;color:#4b5563;font-size:12px;line-height:1.5}",
        "#dashboard #telegramPage .tqs-order-summary{margin-top:12px}",
        "#dashboard #telegramPage .tqs-summary-row{display:flex;justify-content:space-between;gap:10px;padding:10px 0;border-bottom:1px solid #f3f4f6;color:#6b7280;font-size:12px}",
        "#dashboard #telegramPage .tqs-summary-row strong{color:#111827;font-size:12px;text-align:right;overflow-wrap:anywhere}",
        "#dashboard #telegramPage .tqs-summary-row.tqs-total{border-bottom:0;font-weight:700}",
        "#dashboard #telegramPage .tqs-summary-row.tqs-total strong{font-size:15px}",
        "#dashboard #telegramPage .tqs-footnote,#dashboard #telegramPage .tqs-page-foot{margin:10px 0 0;color:#9ca3af;font-size:10px;line-height:1.5}",
        "#dashboard #telegramPage .tqs-purchase-button{display:block;width:100%;min-height:46px;margin-top:14px;border:0;border-radius:10px;background:#4f46e5;color:#fff;font-size:13px;font-weight:750;cursor:pointer}",
        "#dashboard #telegramPage .tqs-purchase-button:disabled{background:#c7c9d2;color:#f8fafc;cursor:not-allowed}",
        "#dashboard #telegramPage .tqs-check-button{display:block;width:100%;min-height:42px;margin-top:8px;border:1px solid #e5e7eb;border-radius:10px;background:#fff;color:#374151;font-size:12px;font-weight:700;cursor:pointer}",
        "#dashboard #telegramPage .tqs-purchase-status{margin:8px 0 12px;color:#6b7280;font-size:11px;line-height:1.5}",
        "#dashboard #telegramPage .tqs-purchase-status.is-success{color:#087443}",
        "#dashboard #telegramPage .tqs-purchase-status.is-warning{color:#936a16}",
        "#dashboard #telegramPage .tqs-purchase-status.is-error{color:#b42318}",
        "#dashboard #telegramPage .tqs-purchase-status.is-pending{color:#536987}",
        "#dashboard #telegramPage .tqs-input-status{margin:-4px 0 12px;color:#b42318;font-size:10px;line-height:1.4}",
        "body.dark-mode #dashboard #telegramPage .tqs-page{background:transparent}",
        "body.dark-mode #dashboard #telegramPage .tqs-product-card,body.dark-mode #dashboard #telegramPage .tqs-card{background:#fff;border-color:#e5e7eb}",
        "body.dark-mode #dashboard #telegramPage .tqs-product-name,body.dark-mode #dashboard #telegramPage .tqs-context h2,body.dark-mode #dashboard #telegramPage .tqs-back,body.dark-mode #dashboard #telegramPage .tqs-summary-row strong{color:#111827}",
        "body.dark-mode #dashboard #telegramPage .tqs-field input{background:#fff;color:#111827;border-color:#e5e7eb}",
        "@media(max-width:380px){#dashboard #telegramPage .tqs-product-grid{gap:9px}#dashboard #telegramPage .tqs-product-card,#dashboard #telegramPage .tqs-card{padding:9px}#dashboard #telegramPage .tqs-product-name{font-size:12px}#dashboard #telegramPage .tqs-product-description{font-size:10px}}",
        "@media(max-width:600px){#dashboard #telegramPage .tqs-page{padding-bottom:100px!important}}",
        "@media(max-width:340px){#dashboard #telegramPage .tqs-product-grid{grid-template-columns:1fr}}"
      ].join("\n");
      document.head.appendChild(style);
    }
    bindPageEvents();
    renderProducts();
  }

  function openTelegramPage() {
    if (!byId("telegramPage")) return;
    if (!catalogue.loadedAt) loadCatalogue(false).catch(function () {});
    restoreTelegramSharedSelection();
  }

  function init() {
    buildPage();
    window.sparkleTelegramOpen = openTelegramPage;
    window.sparkleTelegramRefresh = function () {
      catalogue.loadedAt = 0;
      loadCatalogue(true).catch(function () {});
    };
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();