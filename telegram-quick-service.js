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

  function byId(id) {
    return document.getElementById(id);
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch];
    });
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
          '<span class="tqs-product-art tqs-stars-art" aria-hidden="true">✦</span>' +
          '<span class="tqs-product-name">' + starsTitle + '</span>' +
          '<span class="tqs-product-description">' + starsDescription + '</span>' +
          '<span class="tqs-product-action">Choose Stars <b>›</b></span>' +
        '</button>' +
        '<button type="button" class="tqs-product-card" data-telegram-product="premium">' +
          '<span class="tqs-product-art tqs-premium-art" aria-hidden="true">♛</span>' +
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

  function currentProductPrice() {
    if (!catalogue.rate || !selectedProduct) return null;
    if (selectedProduct === "stars") {
      var minimum = catalogue.stars.min || 50;
      var maximum = catalogue.stars.max || 10000;
      if (!Number.isInteger(starsQuantity) || starsQuantity < minimum || starsQuantity > maximum) return null;
      if (catalogue.stars.tiers) {
        var tier = catalogue.stars.tiers.find(function (item) { return item.quantity === starsQuantity; });
        return tier ? Math.ceil(tier.priceUsd * catalogue.rate) : null;
      }
      return Math.ceil(catalogue.stars.unitPriceUsd * starsQuantity * catalogue.rate);
    }
    var plan = catalogue.premium.find(function (item) { return item.months === premiumMonths; });
    return plan ? Math.ceil(plan.priceUsd * catalogue.rate) : null;
  }

  function renderTelegramDetails() {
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
    var price = currentProductPrice();
    var balance = getWalletBalance();
    var quantity = selectedProduct === "stars" ? starsQuantity.toLocaleString("en-NG") + " Stars" : premiumMonths + " Months";
    var priceLabel = price == null ? "Price unavailable" : formatNaira(price);
    var nameLabel = selectedProduct === "stars" ? "Stars" : "Premium plan";

    details.innerHTML =
      '<div class="tqs-backbar"><button type="button" class="tqs-back" data-telegram-back>‹ Telegram services</button></div>' +
      '<div class="tqs-context"><span class="tqs-context-art ' + (selectedProduct === "stars" ? "tqs-stars-art" : "tqs-premium-art") + '">' +
        (selectedProduct === "stars" ? "✦" : "♛") + '</span><div><h2>' + title + '</h2><p>' + subtitle + '</p></div></div>' +
      '<section class="tqs-card"><div class="tqs-section-heading"><span>' +
        (selectedProduct === "stars" ? "SELECT STAR QUANTITY" : "CHOOSE SUBSCRIPTION") +
        '</span><span>PRICE</span></div>' + selection + '</section>' +
      '<section class="tqs-card tqs-order"><div class="tqs-section-heading">YOUR ORDER</div>' +
        '<div class="tqs-notice">Enter the recipient’s public Telegram username, with or without @. You do not need their password or login code.</div>' +
        '<label class="tqs-field"><span>Telegram username</span>' +
          '<input id="telegramUsername" type="text" inputmode="text" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="33" placeholder="@username" value="' + escapeHtml(window.__sparkleTelegramUsername || "") + '">' +
          '<small>Use the public username of the person receiving the Stars or Premium.</small></label>' +
        '<div class="tqs-order-summary">' +
          '<div class="tqs-summary-row"><span>' + nameLabel + '</span><strong>' + escapeHtml(quantity) + '</strong></div>' +
          '<div class="tqs-summary-row"><span>Telegram username</span><strong>' + (usernameValid ? "@" + escapeHtml(currentTelegramUsername()) : "Not entered") + '</strong></div>' +
          '<div class="tqs-summary-row"><span>Wallet balance</span><strong>' + (balance == null ? "Unavailable" : formatNaira(balance)) + '</strong></div>' +
          '<div class="tqs-summary-row tqs-total"><span>Estimated total</span><strong>' + priceLabel + '</strong></div>' +
        '</div>' +
        '<p class="tqs-footnote">' + (catalogue.rate
          ? "Price converted using the latest available Bybit P2P USDT/NGN buy rate. This is an order preview; checkout is not active yet."
          : "Live P2P conversion is unavailable, so no estimated Naira price is shown. This is an order preview; checkout is not active yet.") +
        '</p></section>' +
      '<div id="telegramInputStatus" class="tqs-input-status" role="status" aria-live="polite"></div>';

    bindDetailInputs();
  }

  function updateOrderSummary() {
    var details = byId("telegramDetails");
    if (!details || details.hidden) return;
    var username = currentTelegramUsername();
    var usernameRow = details.querySelector(".tqs-summary-row:nth-child(2) strong");
    if (usernameRow) usernameRow.textContent = validTelegramUsername(username) ? "@" + username : "Not entered";
    var priceRow = details.querySelector(".tqs-total strong");
    if (priceRow) priceRow.textContent = currentProductPrice() == null ? "Price unavailable" : formatNaira(currentProductPrice());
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
      });
    }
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
        updateOrderSummary();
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
    renderTelegramDetails();
  }

  function backToProducts() {
    selectedProduct = null;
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
      var productButton = event.target.closest("[data-telegram-product]");
      if (productButton) {
        openProduct(productButton.getAttribute("data-telegram-product"));
        return;
      }
      var tier = event.target.closest("[data-stars-tier]");
      if (tier) {
        starsQuantity = Number(tier.getAttribute("data-stars-tier"));
        renderTelegramDetails();
        return;
      }
      var plan = event.target.closest("[data-premium-months]");
      if (plan) {
        premiumMonths = Number(plan.getAttribute("data-premium-months"));
        renderTelegramDetails();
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
    var holder = document.createElement("div");
    holder.innerHTML =
      '<section class="page" id="telegramPage">' +
        '<div class="service-page tqs-page">' +
          '<div class="data-topbar">' +
            '<button type="button" class="data-back" onclick="showDashPage(\'home\',document.querySelector(\'.nav-item\'))" aria-label="Back to home">‹</button>' +
            '<h1>Telegram</h1>' +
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
    if (page) dashboard.appendChild(page);

    if (!byId("sparkle-telegram-service-style")) {
      var style = document.createElement("style");
      style.id = "sparkle-telegram-service-style";
      style.textContent = [
        "#dashboard #telegramPage .tqs-page{max-width:760px;margin:0 auto;padding:0 2px 24px;background:#f8f9fa}",
        "#dashboard #telegramPage .data-topbar{display:flex;align-items:center;gap:10px;margin-bottom:12px}",
        "#dashboard #telegramPage .data-topbar h1{flex:1;min-width:0;margin:0;color:#111827;font-size:22px;font-weight:750;letter-spacing:-.03em}",
        "#dashboard #telegramPage .tqs-refresh{width:40px;height:40px;border:1px solid #e5e7eb;border-radius:10px;background:#fff;color:#6b7280;font-size:18px}",
        "#dashboard #telegramPage .tqs-intro{margin:0 0 12px;color:#6b7280;font-size:12px;line-height:1.5}",
        "#dashboard #telegramPage .tqs-status{margin:7px 0 12px;color:#6b7280;font-size:11px;line-height:1.4}",
        "#dashboard #telegramPage .tqs-status.is-success{display:none}",
        "#dashboard #telegramPage .tqs-status.is-warning{color:#936a16}",
        "#dashboard #telegramPage .tqs-status.is-error{color:#b42318}",
        "#dashboard #telegramPage .tqs-product-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}",
        "#dashboard #telegramPage .tqs-product-card{display:flex;flex-direction:column;align-items:stretch;gap:10px;min-width:0;padding:12px;border:1px solid #e5e7eb;border-radius:12px;background:#fff;color:#111827;text-align:left;box-shadow:none;cursor:pointer;font:inherit}",
        "#dashboard #telegramPage .tqs-product-art{display:grid;place-items:center;width:100%;aspect-ratio:1/1;border-radius:9px;background:#f8f9fa;font-size:54px;font-weight:700}",
        "#dashboard #telegramPage .tqs-stars-art{color:#8a5cf6;background:linear-gradient(145deg,#f0eaff,#e7eaff)}",
        "#dashboard #telegramPage .tqs-premium-art{color:#c08b1d;background:linear-gradient(145deg,#fff4d8,#f7e8bb)}",
        "#dashboard #telegramPage .tqs-product-name{color:#111827;font-size:14px;font-weight:700;line-height:1.35}",
        "#dashboard #telegramPage .tqs-product-description{min-height:42px;color:#6b7280;font-size:11px;line-height:1.45}",
        "#dashboard #telegramPage .tqs-product-action{display:flex;justify-content:space-between;align-items:center;padding-top:8px;border-top:1px solid #f3f4f6;color:#4f46e5;font-size:11px;font-weight:700}",
        "#dashboard #telegramPage .tqs-backbar{margin:2px 0 14px}",
        "#dashboard #telegramPage .tqs-back{border:0;background:transparent;color:#111827;padding:7px 2px;font-size:14px;cursor:pointer}",
        "#dashboard #telegramPage .tqs-context{display:flex;align-items:center;gap:11px;margin:0 0 16px}",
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
        "#dashboard #telegramPage .tqs-input-status{margin:-4px 0 12px;color:#b42318;font-size:10px;line-height:1.4}",
        "body.dark-mode #dashboard #telegramPage .tqs-page{background:transparent}",
        "body.dark-mode #dashboard #telegramPage .tqs-product-card,body.dark-mode #dashboard #telegramPage .tqs-card{background:#fff;border-color:#e5e7eb}",
        "body.dark-mode #dashboard #telegramPage .tqs-product-name,body.dark-mode #dashboard #telegramPage .tqs-context h2,body.dark-mode #dashboard #telegramPage .tqs-back,body.dark-mode #dashboard #telegramPage .tqs-summary-row strong{color:#111827}",
        "body.dark-mode #dashboard #telegramPage .tqs-field input{background:#fff;color:#111827;border-color:#e5e7eb}",
        "@media(max-width:360px){#dashboard #telegramPage .tqs-product-grid{gap:10px}#dashboard #telegramPage .tqs-product-card,#dashboard #telegramPage .tqs-card{padding:10px}#dashboard #telegramPage .tqs-product-art{font-size:44px}#dashboard #telegramPage .tqs-product-name{font-size:13px}}"
      ].join("\n");
      document.head.appendChild(style);
    }
    bindPageEvents();
    renderProducts();
  }

  function openTelegramPage() {
    if (!byId("telegramPage")) return;
    if (!catalogue.loadedAt) {
      loadCatalogue(false).catch(function () {});
    }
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