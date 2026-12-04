(function () {
  "use strict";

  // Read-only GSubz catalogue integration. No supplier purchase endpoint is called here.
  var MARGIN_RATE = 0.10;
  var CACHE_TTL_MS = 60000;
  var catalogueCache = null;
  var cataloguePromise = null;
  var selectedDetails = { gamesTopup: null, giftCards: null };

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

  function sparklePrice(cost) {
    var amount = Number(cost);
    return Number.isFinite(amount) && amount > 0 ? Math.ceil(amount * (1 + MARGIN_RATE)) : null;
  }

  function getPageParts(mode) {
    var prefix = mode === "giftCards" ? "sagGift" : "sagGames";
    return {
      page: document.getElementById(mode + "Page"),
      list: document.getElementById(prefix + "List"),
      details: document.getElementById(prefix + "Details"),
      search: document.getElementById(prefix + "Search"),
      status: document.getElementById(prefix + "Status")
    };
  }

  function setStatus(mode, message, kind) {
    var parts = getPageParts(mode);
    if (!parts.status) return;
    parts.status.className = "sag-status" + (kind ? " is-" + kind : "");
    parts.status.textContent = message || "";
  }

  async function gsubzGet(action, gameID) {
    var payload = action === "products"
      ? { action: "products", gameID: String(gameID || "") }
      : { action: "list" };
    var result = await supabaseClient.functions.invoke("gsubz-games-catalog", { body: payload });
    if (result.error) {
      var message = "GSubz catalogue is temporarily unavailable.";
      try {
        var context = result.error.context;
        if (context && typeof context.clone === "function") {
          var response = context.clone();
          var raw = await response.text();
          try {
            var parsed = JSON.parse(raw);
            message = parsed.message || parsed.error || message;
          } catch (_) {
            if (raw) message = raw.slice(0, 240);
          }
        }
      } catch (_) {}
      throw new Error(message);
    }
    var data = result.data || {};
    if (String(data.status || "").toLowerCase() !== "successful") {
      throw new Error(data.description || data.api_response || data.error || "GSubz catalogue is temporarily unavailable.");
    }
    return data;
  }

  function isGiftLine(line) {
    var reqs = Array.isArray(line.requirements) ? line.requirements : [];
    var products = Array.isArray(line.products) ? line.products : [];
    return reqs.length === 0 && products.some(function (item) {
      return String(item.kind || "").toLowerCase() === "pack";
    });
  }

  function isTopupLine(line) {
    var reqs = Array.isArray(line.requirements) ? line.requirements : [];
    return reqs.length > 0 && Array.isArray(line.products) && line.products.length > 0;
  }

  async function loadCatalogue(force) {
    if (!force && catalogueCache && Date.now() - catalogueCache.loadedAt < CACHE_TTL_MS) {
      return catalogueCache.games;
    }
    if (!force && cataloguePromise) return cataloguePromise;

    cataloguePromise = (async function () {
      var listData = await gsubzGet("list");
      var games = Array.isArray(listData.games) ? listData.games : [];
      var detailed = new Array(games.length);
      var next = 0;
      var workerCount = Math.min(5, Math.max(1, games.length));

      async function worker() {
        while (next < games.length) {
          var index = next++;
          var game = games[index];
          try {
            var productsData = await gsubzGet("products", game.gameID);
            detailed[index] = Object.assign({}, game, {
              lines: Array.isArray(productsData.lines) ? productsData.lines : [],
              catalogueLoaded: true
            });
          } catch (error) {
            detailed[index] = Object.assign({}, game, {
              lines: [],
              catalogueLoaded: false,
              catalogueError: error && error.message ? error.message : "Catalogue unavailable"
            });
          }
        }
      }

      await Promise.all(Array.from({ length: workerCount }, worker));
      catalogueCache = { loadedAt: Date.now(), games: detailed.filter(Boolean) };
      return catalogueCache.games;
    })();

    try {
      return await cataloguePromise;
    } finally {
      cataloguePromise = null;
    }
  }

  function categoryLines(game, mode) {
    var lines = Array.isArray(game.lines) ? game.lines : [];
    return lines.filter(function (line) {
      return mode === "giftCards" ? isGiftLine(line) : isTopupLine(line);
    });
  }

  function getLowestPrice(lines) {
    var prices = [];
    lines.forEach(function (line) {
      (Array.isArray(line.products) ? line.products : []).forEach(function (product) {
        if (product.inStock !== true) return;
        var price = sparklePrice(product.price);
        if (price != null) prices.push(price);
      });
    });
    return prices.length ? Math.min.apply(Math, prices) : null;
  }

  function renderBrandCards(mode) {
    var parts = getPageParts(mode);
    if (!parts.list) return;
    var query = parts.search ? parts.search.value.trim().toLowerCase() : "";
    var cards = (catalogueCache ? catalogueCache.games : []).map(function (game) {
      var lines = categoryLines(game, mode);
      return { game: game, lines: lines };
    }).filter(function (item) {
      return item.lines.length > 0 && item.game.catalogueLoaded &&
        (!query || String(item.game.name || "").toLowerCase().includes(query));
    });

    if (!cards.length) {
      parts.list.innerHTML = '<div class="sag-empty">No matching products are available in this category right now.</div>';
      return;
    }

    parts.list.innerHTML = '<div class="sag-brand-grid">' + cards.map(function (item) {
      var game = item.game;
      var lines = item.lines;
      var regions = Array.from(new Set(lines.map(function (line) {
        return String(line.region || line.name || "Other region");
      })));
      var lowest = getLowestPrice(lines);
      var image = /^https:\/\//i.test(String(game.image || "")) ? game.image : "";
      return '<article class="sag-brand-card">' +
        (image ? '<img class="sag-brand-image" src="' + escapeHtml(image) + '" alt="" loading="lazy">' : '<div class="sag-brand-fallback">✦</div>') +
        '<div class="sag-brand-copy"><h3>' + escapeHtml(game.name) + '</h3>' +
        '<p>' + regions.length + (regions.length === 1 ? ' region' : ' regions') + ' · ' + lines.reduce(function (n, line) { return n + (Array.isArray(line.products) ? line.products.length : 0); }, 0) + ' options</p>' +
        '<strong>' + (lowest == null ? 'No confirmed in-stock options' : 'From ' + formatNaira(lowest)) + '</strong>' +
        '<button type="button" class="sag-open-button" data-sag-open="' + escapeHtml(mode) + '" data-game-id="' + escapeHtml(game.gameID) + '">View ' + (mode === "giftCards" ? 'gift cards' : 'top-ups') + '</button></div></article>';
    }).join("") + '</div>';
  }

  function statusInfo(product) {
    if (product.inStock === true) return { label: "Available", css: "available" };
    if (product.inStock === false) return { label: "Unavailable", css: "unavailable" };
    return { label: "Stock unknown", css: "unknown" };
  }

  function renderProductLine(mode, game, line) {
    var products = Array.isArray(line.products) ? line.products : [];
    var requirements = Array.isArray(line.requirements) ? line.requirements : [];
    var region = line.region || line.name || "Other region";
    return '<section class="sag-line-card">' +
      '<div class="sag-line-heading"><div><span class="sag-kicker">' + (mode === "giftCards" ? 'COUNTRY / REGION' : 'TOP-UP REGION') + '</span><h3>' + escapeHtml(region) + '</h3>' +
      '<p>' + escapeHtml(line.name || game.name || "") + '</p></div><span class="sag-region-pill">' + escapeHtml(region) + '</span></div>' +
      (requirements.length ? '<div class="sag-requirements"><strong>Required details:</strong> ' + requirements.map(function (req) { return escapeHtml(req.label || req.field); }).join(", ") + '</div>' : '') +
      '<div class="sag-product-grid">' + products.map(function (product) {
        var stock = statusInfo(product);
        var sell = sparklePrice(product.price);
        return '<article class="sag-product-card ' + stock.css + '">' +
          '<div class="sag-product-top"><span class="sag-stock ' + stock.css + '">' + stock.label + '</span><span class="sag-product-kind">' + escapeHtml(product.kind || "product") + '</span></div>' +
          '<h4>' + escapeHtml(product.name || product.productID || "Product") + '</h4>' +
          '<div class="sag-product-price">' + (sell == null ? 'Price unavailable' : formatNaira(sell)) + '</div>' +
          '<div class="sag-product-meta">Includes 10% Sparkle margin</div>' +
          '<button type="button" class="sag-disabled-buy" disabled>' + (product.inStock === true ? 'Checkout not enabled yet' : stock.label) + '</button>' +
          '</article>';
      }).join("") + '</div></section>';
  }

  function openGameDetails(mode, gameId) {
    var parts = getPageParts(mode);
    var game = catalogueCache && catalogueCache.games.find(function (item) {
      return String(item.gameID) === String(gameId);
    });
    if (!game || !parts.list || !parts.details) return;
    var lines = categoryLines(game, mode);
    selectedDetails[mode] = String(gameId);
    parts.list.hidden = true;
    if (parts.search) parts.search.closest(".sag-search-wrap").hidden = true;
    parts.details.hidden = false;
    parts.details.innerHTML = '<div class="sag-details-head"><button type="button" class="sag-back-button" data-sag-back="' + mode + '">← Back to catalogue</button><div><span class="sag-kicker">' + (mode === "giftCards" ? 'GIFT CARD BRAND' : 'GAME & APP TOP-UP') + '</span><h2>' + escapeHtml(game.name) + '</h2>' +
      '<p>' + escapeHtml(game.note || (mode === "giftCards" ? 'Choose a country and denomination.' : 'Choose your region and top-up package.')) + '</p></div></div>' +
      lines.map(function (line) { return renderProductLine(mode, game, line); }).join("");
  }

  async function openCatalogue(mode, force) {
    var parts = getPageParts(mode);
    if (!parts.list) return;
    if (parts.list.dataset.loaded === "true" && !force && catalogueCache &&
        Date.now() - catalogueCache.loadedAt < CACHE_TTL_MS) return;
    parts.list.innerHTML = '<div class="sag-loading"><span class="sag-spinner"></span><span>Checking GSubz live catalogue and regional stock…</span></div>';
    setStatus(mode, "Refreshing supplier availability. Catalogue checks do not make purchases or deduct money.", "info");
    try {
      await loadCatalogue(!!force);
      renderBrandCards(mode);
      parts.list.dataset.loaded = "true";
      setStatus(mode, "Stock is shown separately for each country/region and denomination. Unavailable and unknown stock cannot be purchased.", "success");
    } catch (error) {
      parts.list.innerHTML = '<div class="sag-empty sag-error">Could not load the GSubz catalogue. Please refresh and try again.</div>';
      setStatus(mode, error && error.message ? error.message : "GSubz catalogue is temporarily unavailable.", "error");
    }
  }

  function buildPages() {
    var dashboard = document.getElementById("dashboard");
    if (!dashboard) return;
    var grid = dashboard.querySelector(".sparkle-home-service-grid");
    if (grid && !document.getElementById("sagGamesTopupTile")) {
      var tiles = [
        { id: "sagGamesTopupTile", service: "gamesTopup", icon: "🎮", label: "Games & App Top Up" },
        { id: "sagGiftCardsTile", service: "giftCards", icon: "🎁", label: "Gift Cards" }
      ];
      tiles.forEach(function (item) {
        var tile = document.createElement("div");
        tile.id = item.id;
        tile.className = "service";
        tile.setAttribute("role", "button");
        tile.setAttribute("tabindex", "0");
        tile.innerHTML = '<span aria-hidden="true">' + item.icon + '</span><div>' + item.label + '</div>';
        tile.addEventListener("click", function () { window.openServicePage(item.service); });
        tile.addEventListener("keydown", function (event) {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            window.openServicePage(item.service);
          }
        });
        grid.appendChild(tile);
      });
    }

    var pagesHtml = [
      '<section class="page" id="gamesTopupPage"><div class="service-page sag-page"><div class="data-topbar"><button class="data-back" type="button" onclick="showDashPage(\'home\',document.querySelector(\'.nav-item\'))">‹</button><h1>Games &amp; App Top Up</h1></div><div class="sag-hero sag-games-hero"><div><span class="sag-kicker">GAMES &amp; APPS</span><h2>Top up and keep playing.</h2><p>Browse live GSubz game and app packages, including account details and regional options.</p></div><span class="sag-hero-art" aria-hidden="true">🎮</span></div><div class="sag-toolbar"><div class="sag-search-wrap"><input id="sagGamesSearch" class="sag-search" type="search" placeholder="Search games and apps" autocomplete="off"></div><button type="button" class="sag-refresh" id="sagGamesRefresh">↻ Refresh</button></div><div id="sagGamesStatus" class="sag-status" aria-live="polite"></div><div id="sagGamesList"><div class="sag-loading"><span class="sag-spinner"></span><span>Loading catalogue…</span></div></div><div id="sagGamesDetails" hidden></div><div class="sag-catalogue-foot">Provider stock only. Customer checkout will be enabled after the separate secure wallet, PIN and refund flow is completed and tested.</div></div></section>',
      '<section class="page" id="giftCardsPage"><div class="service-page sag-page"><div class="data-topbar"><button class="data-back" type="button" onclick="showDashPage(\'home\',document.querySelector(\'.nav-item\'))">‹</button><h1>Gift Cards</h1></div><div class="sag-hero sag-gift-hero"><div><span class="sag-kicker">DIGITAL GIFT CARDS</span><h2>Choose the right region.</h2><p>Gift cards are listed by brand, country/region, currency and denomination.</p></div><span class="sag-hero-art" aria-hidden="true">🎁</span></div><div class="sag-toolbar"><div class="sag-search-wrap"><input id="sagGiftSearch" class="sag-search" type="search" placeholder="Search gift-card brands" autocomplete="off"></div><button type="button" class="sag-refresh" id="sagGiftRefresh">↻ Refresh</button></div><div id="sagGiftStatus" class="sag-status" aria-live="polite"></div><div id="sagGiftList"><div class="sag-loading"><span class="sag-spinner"></span><span>Loading catalogue…</span></div></div><div id="sagGiftDetails" hidden></div><div class="sag-catalogue-foot">A card is available only when that exact country/region and denomination is in stock. Checkout will be enabled after the separate secure wallet, PIN and refund flow is completed and tested.</div></div></section>'
    ];
    pagesHtml.forEach(function (html) {
      var holder = document.createElement("div");
      holder.innerHTML = html;
      var page = holder.firstElementChild;
      if (page && !document.getElementById(page.id)) dashboard.appendChild(page);
    });

    var style = document.createElement("style");
    style.id = "sparkle-games-app-gift-cards-style";
    style.textContent = [
      "#dashboard .sag-page{max-width:980px;margin:0 auto;padding-bottom:28px}",
      "#dashboard .sag-hero{display:flex;align-items:center;justify-content:space-between;gap:16px;padding:22px;border-radius:22px;color:#fff;margin:7px 0 16px;overflow:hidden;min-height:132px}",
      "#dashboard .sag-games-hero{background:linear-gradient(120deg,#0a2f9f,#126ff4 64%,#32c4f1)}",
      "#dashboard .sag-gift-hero{background:linear-gradient(120deg,#25117e,#5c43dc 64%,#9a83ff)}",
      "#dashboard .sag-hero .sag-kicker{color:#d5e8ff}",
      "#dashboard .sag-hero h2{font-size:23px;line-height:1.15;margin:6px 0 7px;color:#fff}",
      "#dashboard .sag-hero p{font-size:12px;line-height:1.55;max-width:470px;color:rgba(255,255,255,.9);margin:0}",
      "#dashboard .sag-hero-art{font-size:54px;filter:drop-shadow(0 10px 12px rgba(0,0,0,.18));flex:none}",
      "#dashboard .sag-toolbar{display:flex;gap:9px;align-items:center;margin:12px 0 5px}",
      "#dashboard .sag-search-wrap{flex:1;min-width:0}",
      "#dashboard .sag-search{width:100%;height:44px;border:1px solid #dce5f4;border-radius:13px;padding:0 13px;font-size:13px;background:#fff;color:#17233c;box-sizing:border-box}",
      "#dashboard .sag-refresh,.sag-back-button{border:1px solid #dce5f4;border-radius:12px;background:#f6f9ff;color:#1747ad;padding:11px 13px;font-weight:800;font-size:12px;cursor:pointer;white-space:nowrap}",
      "#dashboard .sag-status{font-size:11px;color:#64748b;min-height:19px;margin:7px 0 12px;line-height:1.5}",
      "#dashboard .sag-status.is-success{color:#087443}#dashboard .sag-status.is-error{color:#b42318}#dashboard .sag-status.is-info{color:#536987}",
      "#dashboard .sag-brand-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px}",
      "#dashboard .sag-brand-card{border:1px solid #e3eaf5;border-radius:17px;background:#fff;overflow:hidden;min-width:0;box-shadow:0 5px 18px rgba(20,53,104,.045)}",
      "#dashboard .sag-brand-image,#dashboard .sag-brand-fallback{width:100%;height:105px;object-fit:contain;background:#f7f9fd;display:grid;place-items:center}",
      "#dashboard .sag-brand-fallback{font-size:37px;color:#2766cf}",
      "#dashboard .sag-brand-copy{padding:12px}",
      "#dashboard .sag-brand-copy h3{font-size:14px;margin:0;color:#172b4d;line-height:1.35}",
      "#dashboard .sag-brand-copy p{font-size:11px;color:#77849a;margin:5px 0 9px}",
      "#dashboard .sag-brand-copy strong{font-size:13px;color:#1558c8;display:block;margin-bottom:10px}",
      "#dashboard .sag-open-button{width:100%;border:0;border-radius:10px;background:#125fe8;color:#fff;font-size:11px;font-weight:850;padding:10px;cursor:pointer}",
      "#dashboard .sag-empty,#dashboard .sag-loading{padding:25px 16px;text-align:center;border:1px dashed #d8e2f0;border-radius:15px;color:#64748b;font-size:12px;background:#fbfcff;display:flex;justify-content:center;align-items:center;gap:10px}",
      "#dashboard .sag-error{color:#b42318}",
      "#dashboard .sag-spinner{width:17px;height:17px;border:2px solid #dbe7f8;border-top-color:#1768ed;border-radius:50%;animation:sag-spin .8s linear infinite;display:inline-block}",
      "@keyframes sag-spin{to{transform:rotate(360deg)}}",
      "#dashboard .sag-details-head{display:flex;align-items:flex-start;gap:13px;margin:12px 0 16px}",
      "#dashboard .sag-details-head>div{min-width:0}#dashboard .sag-details-head h2{font-size:20px;color:#172b4d;margin:5px 0}#dashboard .sag-details-head p{font-size:12px;color:#6d7b93;margin:0;line-height:1.5}",
      "#dashboard .sag-back-button{align-self:flex-start}",
      "#dashboard .sag-kicker{font-size:9px;font-weight:900;letter-spacing:.13em;color:#2462c2}",
      "#dashboard .sag-line-card{border:1px solid #e0e8f4;border-radius:16px;background:#fff;padding:13px;margin:0 0 13px}",
      "#dashboard .sag-line-heading{display:flex;justify-content:space-between;gap:10px;align-items:center;margin-bottom:10px}",
      "#dashboard .sag-line-heading h3{font-size:15px;color:#172b4d;margin:3px 0}",
      "#dashboard .sag-line-heading p{font-size:10px;color:#8390a5;margin:0}",
      "#dashboard .sag-region-pill{background:#edf4ff;color:#2057ac;padding:7px 9px;border-radius:20px;font-size:10px;font-weight:850}",
      "#dashboard .sag-requirements{font-size:11px;color:#536783;background:#f6f9ff;padding:9px 10px;border-radius:10px;margin-bottom:10px}",
      "#dashboard .sag-product-grid{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:9px}",
      "#dashboard .sag-product-card{border:1px solid #e4eaf3;border-radius:13px;padding:11px;min-width:0;background:#fff}",
      "#dashboard .sag-product-card.unavailable{background:#f7f8fa;border-color:#eceff3}",
      "#dashboard .sag-product-card.unknown{background:#fffbf1;border-color:#f4dfad}",
      "#dashboard .sag-product-top{display:flex;justify-content:space-between;gap:5px;align-items:center}",
      "#dashboard .sag-stock{font-size:9px;font-weight:900;border-radius:20px;padding:5px 7px;background:#e7f8ef;color:#087443}",
      "#dashboard .sag-stock.unavailable{background:#eceff3;color:#667085}#dashboard .sag-stock.unknown{background:#fff0c2;color:#8a5700}",
      "#dashboard .sag-product-kind{font-size:9px;color:#8793a6;text-transform:capitalize}",
      "#dashboard .sag-product-card h4{font-size:12px;line-height:1.4;color:#243755;margin:10px 0 7px;min-height:32px}",
      "#dashboard .sag-product-price{font-size:17px;font-weight:950;color:#1558c8}",
      "#dashboard .sag-product-meta{font-size:9px;color:#8a96a8;margin:3px 0 10px}",
      "#dashboard .sag-disabled-buy{width:100%;border:1px solid #e1e7ef;background:#f2f4f7;color:#8490a0;border-radius:9px;padding:8px 5px;font-size:9px;font-weight:850;cursor:not-allowed}",
      "#dashboard .sag-catalogue-foot{font-size:10px;line-height:1.6;color:#7a8799;margin-top:15px;padding:10px 12px;background:#f7f9fc;border-radius:12px}",
      "@media(max-width:700px){#dashboard .sag-brand-grid{grid-template-columns:repeat(2,minmax(0,1fr))}#dashboard .sag-product-grid{grid-template-columns:repeat(2,minmax(0,1fr))}#dashboard .sag-brand-image,#dashboard .sag-brand-fallback{height:88px}}",
      "@media(max-width:400px){#dashboard .sag-hero{padding:17px}#dashboard .sag-hero h2{font-size:20px}#dashboard .sag-hero-art{font-size:42px}#dashboard .sag-brand-copy{padding:10px}#dashboard .sag-brand-copy h3{font-size:12px}#dashboard .sag-toolbar{gap:6px}#dashboard .sag-refresh{padding:10px;font-size:10px}}",
      "body.dark-mode #dashboard .sag-brand-card,body.dark-mode #dashboard .sag-line-card,body.dark-mode #dashboard .sag-product-card{background:#10213a;border-color:#273b59}",
      "body.dark-mode #dashboard .sag-brand-copy h3,body.dark-mode #dashboard .sag-line-heading h3,body.dark-mode #dashboard .sag-details-head h2,body.dark-mode #dashboard .sag-product-card h4{color:#e5edfc}",
      "body.dark-mode #dashboard .sag-brand-image,body.dark-mode #dashboard .sag-brand-fallback,body.dark-mode #dashboard .sag-empty,body.dark-mode #dashboard .sag-loading,body.dark-mode #dashboard .sag-catalogue-foot{background:#0d1c30;color:#a8b7cc;border-color:#273b59}",
      "body.dark-mode #dashboard .sag-search{background:#0f2036;color:#e5edfc;border-color:#30445f}",
      "body.dark-mode #dashboard .sag-product-card.unavailable{background:#142238}body.dark-mode #dashboard .sag-product-card.unknown{background:#2a2618}"
    ].join("\n");
    document.head.appendChild(style);
  }

  function bindEvents() {
    var gamesSearch = document.getElementById("sagGamesSearch");
    var giftSearch = document.getElementById("sagGiftSearch");
    var gamesRefresh = document.getElementById("sagGamesRefresh");
    var giftRefresh = document.getElementById("sagGiftRefresh");

    if (gamesSearch) gamesSearch.addEventListener("input", function () { renderBrandCards("gamesTopup"); });
    if (giftSearch) giftSearch.addEventListener("input", function () { renderBrandCards("giftCards"); });
    if (gamesRefresh) gamesRefresh.addEventListener("click", function () { openCatalogue("gamesTopup", true); });
    if (giftRefresh) giftRefresh.addEventListener("click", function () { openCatalogue("giftCards", true); });

    document.addEventListener("click", function (event) {
      var openButton = event.target.closest("[data-sag-open]");
      if (openButton) {
        openGameDetails(openButton.getAttribute("data-sag-open"), openButton.getAttribute("data-game-id"));
        return;
      }
      var backButton = event.target.closest("[data-sag-back]");
      if (backButton) {
        var mode = backButton.getAttribute("data-sag-back");
        var parts = getPageParts(mode);
        if (parts.details) parts.details.hidden = true;
        if (parts.list) parts.list.hidden = false;
        if (parts.search) parts.search.closest(".sag-search-wrap").hidden = false;
        selectedDetails[mode] = null;
      }
    });

    var originalOpenServicePage = window.openServicePage;
    if (typeof originalOpenServicePage === "function" && !originalOpenServicePage.__sagWrapped) {
      var wrappedOpenServicePage = function (service) {
        originalOpenServicePage.apply(this, arguments);
        var targetPage = document.getElementById(String(service || "") + "Page");
        if (!targetPage || !targetPage.classList.contains("active")) return;
        if (service === "gamesTopup") openCatalogue("gamesTopup", false);
        if (service === "giftCards") openCatalogue("giftCards", false);
      };
      wrappedOpenServicePage.__sagWrapped = true;
      window.openServicePage = wrappedOpenServicePage;
    }
  }

  function init() {
    buildPages();
    bindEvents();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();