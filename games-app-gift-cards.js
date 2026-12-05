(function () {
  "use strict";

  // Read-only GSubz catalogue integration. No supplier purchase endpoint is called here.
  var CACHE_TTL_MS = 300000;
  var catalogueCache = null;
  var cataloguePromise = null;
  var productDetailsCache = Object.create(null);
  var productDetailsPromises = Object.create(null);
  var selectedDetails = { gamesTopup: null, giftCards: null };
  var catalogueClassificationPromise = null;

  var STORAGE_PREFIX = "thesparkle:gsubz-games:v2:";

  function readPersistentCache(key) {
    try {
      var raw = window.localStorage.getItem(STORAGE_PREFIX + key);
      if (!raw) return null;
      var entry = JSON.parse(raw);
      if (!entry || typeof entry.expiresAt !== "number" || entry.expiresAt <= Date.now()) {
        window.localStorage.removeItem(STORAGE_PREFIX + key);
        return null;
      }
      return entry.value == null ? null : entry.value;
    } catch (_) {
      return null;
    }
  }

  function writePersistentCache(key, value, ttl) {
    try {
      window.localStorage.setItem(STORAGE_PREFIX + key, JSON.stringify({
        expiresAt: Date.now() + ttl,
        value: value
      }));
    } catch (_) {
      // Private browsing or full storage must never break catalogue loading.
    }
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

  function sparklePrice(cost) {
    var amount = Number(cost);
    return Number.isFinite(amount) && amount > 0 ? Math.ceil(amount) : null;
  }

  function wait(ms) {
    return new Promise(function (resolve) { window.setTimeout(resolve, ms); });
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
      : (action === "catalogue" ? { action: "catalogue" } : { action: "list" });
    var result = await supabaseClient.functions.invoke("gsubz-games-catalog", { body: payload });
    if (result.error) {
      var message = "GSubz catalogue is temporarily unavailable.";
      var responseStatus = null;
      var retryAfterSeconds = null;
      try {
        var context = result.error.context;
        if (context && typeof context.clone === "function") {
          var response = context.clone();
          responseStatus = response.status;
          var retryHeader = response.headers && response.headers.get("retry-after");
          if (retryHeader) {
            var retryNumber = Number(retryHeader);
            if (Number.isFinite(retryNumber)) retryAfterSeconds = retryNumber;
            else {
              var retryDate = Date.parse(retryHeader);
              if (Number.isFinite(retryDate)) retryAfterSeconds = Math.max(1, Math.ceil((retryDate - Date.now()) / 1000));
            }
          }
          var raw = await response.text();
          try {
            var parsed = JSON.parse(raw);
            if (response.status === 429 || Number(parsed.code) === 429 ||
                String(parsed.description || "").toUpperCase() === "TOO_MANY_REQUESTS") {
              message = "GSubz rate limit reached (429).";
              if (!retryAfterSeconds && Number(parsed.retryAfterSeconds) > 0) retryAfterSeconds = Number(parsed.retryAfterSeconds);
            } else {
              message = parsed.message || parsed.error || parsed.description || parsed.api_response || message;
            }
          } catch (_) {
            if (raw) message = raw.slice(0, 240);
          }
        }
      } catch (_) {}
      var requestError = new Error(message);
      requestError.status = responseStatus;
      requestError.retryAfterSeconds = retryAfterSeconds;
      throw requestError;
    }
    var data = result.data || {};
    if (String(data.status || "").toLowerCase() !== "successful") {
      var dataError = new Error(data.description || data.api_response || data.error || "GSubz catalogue is temporarily unavailable.");
      dataError.status = Number(data.code) || null;
      dataError.retryAfterSeconds = Number(data.retryAfterSeconds) || null;
      throw dataError;
    }
    return data;
  }

  var GIFT_CARD_BRAND_PATTERN = /\b(apple|itunes|app\s*store|steam|playstation|psn|xbox|google\s*play|amazon|roblox|nintendo|razer\s*gold|riot|netflix|spotify|twitch)\b/i;
  var GIFT_CARD_PRODUCT_PATTERN = /gift[\s_-]*card|giftcard|\bcard\b|voucher|prepaid|redeem(?:able)?\s*code/i;

  function isGiftProduct(product, line, game) {
    if (!product || String(product.kind || "").toLowerCase() !== "pack") return false;
    var productName = String(product.name || "");
    var lineName = String(line && (line.name || line.region) || "");
    var gameName = String(game && game.name || "");
    // A pack alone is not proof of a gift card: GSubz also uses pack for
    // game bundles and passes. Require a gift-card label or recognized card brand.
    return GIFT_CARD_PRODUCT_PATTERN.test(productName) ||
      GIFT_CARD_PRODUCT_PATTERN.test(lineName) ||
      GIFT_CARD_BRAND_PATTERN.test(gameName);
  }

  function isGiftLine(line, game) {
    if (!line || !Array.isArray(line.requirements) || line.requirements.length !== 0) return false;
    var products = Array.isArray(line.products) ? line.products : [];
    return products.some(function (product) { return isGiftProduct(product, line, game); });
  }

  function isTopupLine(line) {
    // Top-ups explicitly request player/account fields from the customer.
    if (!line || !Array.isArray(line.requirements) || line.requirements.length === 0) return false;
    return Array.isArray(line.products) && line.products.length > 0;
  }

  function brandTitle(game, mode) {
    var name = String(game && game.name || "");
    if (mode !== "giftCards") return name;
    if (/\bapple\b|\bitunes\b|\bapp\s*store\b/i.test(name)) return "Apple Card";
    if (/\bsteam\b/i.test(name)) return "Steam Gift Card";
    if (/\bplaystation\b|\bpsn\b/i.test(name)) return "PlayStation Gift Card";
    if (/\bxbox\b/i.test(name)) return "Xbox Gift Card";
    if (/\bgoogle\s*play\b/i.test(name)) return "Google Play Gift Card";
    if (/\bamazon\b/i.test(name)) return "Amazon Gift Card";
    if (/\broblox\b/i.test(name)) return "Roblox Gift Card";
    if (/\bnintendo\b/i.test(name)) return "Nintendo Gift Card";
    if (/\brazer\s*gold\b/i.test(name)) return "Razer Gold Gift Card";
    if (/\briot\b/i.test(name)) return "Riot Gift Card";
    if (/\bnetflix\b/i.test(name)) return "Netflix Gift Card";
    if (/\bspotify\b/i.test(name)) return "Spotify Gift Card";
    return name;
  }

  async function loadCatalogue(force, mode) {
    // One browser request asks the Edge Function to build the full catalogue.
    // The server serializes the GSubz lookups and caches the combined response.
    if (cataloguePromise) return cataloguePromise;
    if (!force && catalogueCache && Date.now() < catalogueCache.expiresAt) {
      return catalogueCache.games;
    }
    if (!force) {
      var savedGames = readPersistentCache("list");
      if (Array.isArray(savedGames)) {
        var cachedAt = Date.now();
        catalogueCache = {
          loadedAt: cachedAt,
          expiresAt: cachedAt + CACHE_TTL_MS,
          rateLimited: false,
          games: savedGames.map(function (game) {
            var cached = productDetailsCache[String(game.gameID)];
            return Object.assign({}, game, cached || {
              lines: [],
              catalogueLoaded: false,
              detailsNotRequested: true
            });
          })
        };
        return catalogueCache.games;
      }
    }

    cataloguePromise = (async function () {
      if (mode) setStatus(mode, "Loading available brands…", "info");
      // Fetch only the lightweight brand list on page entry. Product details
      // are fetched on demand when a customer opens a brand.
      var data = await gsubzGet("list");
      var sourceGames = Array.isArray(data.games) ? data.games : [];
      writePersistentCache("list", sourceGames, CACHE_TTL_MS);
      var now = Date.now();
      catalogueCache = {
        loadedAt: now,
        expiresAt: now + CACHE_TTL_MS,
        rateLimited: false,
        games: sourceGames.map(function (game) {
          var cached = productDetailsCache[String(game.gameID)];
          return Object.assign({}, game, cached || {
            lines: [],
            catalogueLoaded: false,
            detailsNotRequested: true
          });
        })
      };
      return catalogueCache.games;
    })();

    try {
      return await cataloguePromise;
    } finally {
      cataloguePromise = null;
    }
  }

  function ensureGameDetails(game, gameId) {
    var cacheKey = String(gameId);
    var saved = productDetailsCache[cacheKey] || readPersistentCache("products:" + cacheKey);
    if (saved) {
      productDetailsCache[cacheKey] = saved;
      var savedIndex = catalogueCache ? catalogueCache.games.findIndex(function (item) {
        return String(item.gameID) === cacheKey;
      }) : -1;
      if (savedIndex >= 0) catalogueCache.games[savedIndex] = saved;
      return Promise.resolve(saved);
    }

    if (!productDetailsPromises[cacheKey]) {
      productDetailsPromises[cacheKey] = gsubzGet("products", gameId).then(function (data) {
        var loaded = Object.assign({}, game, {
          lines: Array.isArray(data.lines) ? data.lines : [],
          catalogueLoaded: true,
          detailsNotRequested: false
        });
        productDetailsCache[cacheKey] = loaded;
        writePersistentCache("products:" + cacheKey, loaded, CACHE_TTL_MS);
        if (catalogueCache) {
          var index = catalogueCache.games.findIndex(function (item) { return String(item.gameID) === cacheKey; });
          if (index >= 0) catalogueCache.games[index] = loaded;
        }
        return loaded;
      }).finally(function () {
        delete productDetailsPromises[cacheKey];
      });
    }
    return productDetailsPromises[cacheKey];
  }

  // Determine each brand's real product type using GSubz requirements.
  // A small worker pool progressively fills the separate category lists.
  function classifyCatalogueProducts(mode) {
    if (!catalogueCache) return Promise.resolve();
    if (catalogueClassificationPromise) return catalogueClassificationPromise;

    catalogueClassificationPromise = (async function () {
      // Put likely gift-card brands at the front when Gift Cards is opened,
      // so customers see confirmed cards first instead of waiting for every
      // unrelated game/app brand to be checked. The full scan continues in
      // the background and classification still depends on GSubz product data.
      var queue = catalogueCache.games.slice().sort(function (a, b) {
        var aGiftCandidate = GIFT_CARD_BRAND_PATTERN.test(String(a.name || "")) ? 1 : 0;
        var bGiftCandidate = GIFT_CARD_BRAND_PATTERN.test(String(b.name || "")) ? 1 : 0;
        if (mode === "giftCards") return bGiftCandidate - aGiftCandidate;
        return aGiftCandidate - bGiftCandidate;
      });
      var total = queue.length;
      var checked = 0;
      var nextIndex = 0;
      var concurrency = Math.min(2, total);

      function refreshLists() {
        renderBrandCards("gamesTopup");
        renderBrandCards("giftCards");
      }

      async function worker() {
        while (nextIndex < queue.length) {
          var game = queue[nextIndex++];
          var gameId = String(game.gameID || "");
          if (!gameId || game.catalogueLoaded === true) {
            checked++;
            continue;
          }
          try {
            await ensureGameDetails(game, gameId);
          } catch (error) {
            game.catalogueError = error && error.message ? error.message : "Supplier product check failed.";
          }
          checked++;
          refreshLists();
          setStatus("gamesTopup", "Checking product types: " + checked + " of " + total + " brands checked.", "info");
          setStatus("giftCards", "Checking product types: " + checked + " of " + total + " brands checked.", "info");
        }
      }

      refreshLists();
      await Promise.all(Array.from({ length: concurrency }, worker));
      refreshLists();

      var unverified = catalogueCache.games.filter(function (game) { return game.catalogueLoaded !== true; }).length;
      if (unverified > 0) {
        setStatus("gamesTopup", unverified + " brands could not be classified because GSubz did not return their product details. Refresh to retry.", "error");
        setStatus("giftCards", unverified + " brands could not be classified because GSubz did not return their product details. Refresh to retry.", "error");
      }
    })().finally(function () {
      catalogueClassificationPromise = null;
    });

    return catalogueClassificationPromise;
  }

  function categoryLines(game, mode) {
    var lines = Array.isArray(game.lines) ? game.lines : [];
    return lines.reduce(function (matched, line) {
      if (mode === "giftCards") {
        if (!isGiftLine(line, game)) return matched;
        var giftProducts = (Array.isArray(line.products) ? line.products : []).filter(function (product) {
          return isGiftProduct(product, line, game);
        });
        if (giftProducts.length) matched.push(Object.assign({}, line, { products: giftProducts }));
        return matched;
      }
      if (isTopupLine(line)) matched.push(line);
      return matched;
    }, []);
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
    var allGames = catalogueCache ? catalogueCache.games : [];
    var pendingCount = allGames.filter(function (game) { return game.catalogueLoaded !== true; }).length;

    var cards = allGames.map(function (game) {
      return { game: game, lines: categoryLines(game, mode) };
    }).filter(function (item) {
      var matchesSearch = !query || brandTitle(item.game, mode).toLowerCase().includes(query) ||
        String(item.game.name || "").toLowerCase().includes(query);
      // A brand is shown only after its product data confirms that it belongs
      // in this section. Unknown brands are never duplicated across both tabs.
      return matchesSearch && item.lines.length > 0;
    });

    if (mode === "giftCards") {
      cards.sort(function (a, b) {
        var aApple = /\bapple\b|\bitunes\b/i.test(String(a.game.name || "")) ? 1 : 0;
        var bApple = /\bapple\b|\bitunes\b/i.test(String(b.game.name || "")) ? 1 : 0;
        return bApple - aApple;
      });
    }

    if (!cards.length) {
      if (pendingCount > 0) {
        parts.list.innerHTML = '<div class="sag-loading"><span class="sag-spinner"></span><span>Checking GSubz products to separate ' +
          (mode === "giftCards" ? 'gift cards' : 'game and app top-ups') +
          '… ' + (allGames.length - pendingCount) + ' of ' + allGames.length + ' brands checked.</span></div>';
      } else {
        parts.list.innerHTML = '<div class="sag-empty">No ' +
          (mode === "giftCards" ? 'gift-card' : 'game or app top-up') +
          ' products are currently confirmed in this catalogue.</div>';
      }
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
        '<div class="sag-brand-mark">' +
        (image ? '<img class="sag-brand-image" src="' + escapeHtml(image) + '" alt="" loading="lazy">' : '<span>' + escapeHtml(String(game.name || "?").slice(0, 1)) + '</span>') +
        '</div><div class="sag-brand-copy"><h3>' + escapeHtml(brandTitle(game, mode)) + '</h3>' +
        '<p>' + regions.length + (regions.length === 1 ? ' region' : ' regions') + ' · ' + lines.reduce(function (n, line) { return n + (Array.isArray(line.products) ? line.products.length : 0); }, 0) + ' options</p>' +
        '<strong>' + (lowest == null ? 'No confirmed stock' : 'From ' + formatNaira(lowest)) + '</strong>' +
        '<button type="button" class="sag-open-button" data-sag-open="' + escapeHtml(mode) + '" data-game-id="' + escapeHtml(game.gameID) + '">View options</button></div></article>';
    }).join("") + '</div>';

    if (pendingCount > 0) {
      setStatus(mode, "Separating supplier categories: " + (allGames.length - pendingCount) + " of " + allGames.length + " brands checked.", "info");
    } else {
      setStatus(mode, "Only confirmed " + (mode === "giftCards" ? "gift-card products" : "game and app top-ups") + " are shown here.", "success");
    }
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
        var kindLabel = mode === "giftCards" ? "Gift card" : (String(product.kind || "").toLowerCase() === "amount" ? "Top-up" : "Game pack");
        return '<article class="sag-product-card ' + stock.css + '">' +
          '<div class="sag-product-top"><span class="sag-stock ' + stock.css + '">' + stock.label + '</span><span class="sag-product-kind">' + kindLabel + '</span></div>' +
          '<h4>' + escapeHtml(product.name || product.productID || "Product") + '</h4>' +
          '<div class="sag-product-price">' + (sell == null ? 'Price unavailable' : formatNaira(sell)) + '</div>' +
          '<div class="sag-product-meta">GSubz listed price</div>' +
          '<button type="button" class="sag-disabled-buy" disabled>' + (product.inStock === true ? 'Checkout coming soon' : stock.label) + '</button>' +
          '</article>';
      }).join("") + '</div></section>';
  }

  async function openGameDetails(mode, gameId) {
    var parts = getPageParts(mode);
    var game = catalogueCache && catalogueCache.games.find(function (item) {
      return String(item.gameID) === String(gameId);
    });
    if (!game || !parts.list || !parts.details) return;
    selectedDetails[mode] = String(gameId);
    parts.list.hidden = true;
    if (parts.search) parts.search.closest(".sag-search-wrap").hidden = true;
    parts.details.hidden = false;

    function header() {
      return '<div class="sag-details-head"><button type="button" class="sag-back-button" data-sag-back="' + mode + '">← Back to catalogue</button><div><span class="sag-kicker">' + (mode === "giftCards" ? 'GIFT CARD BRAND' : 'GAME & APP TOP-UP') + '</span><h2>' + escapeHtml(game.name) + '</h2>' +
        '<p>' + escapeHtml(game.note || (mode === "giftCards" ? 'Choose a country and denomination.' : 'Choose your region and top-up package.')) + '</p></div></div>';
    }

    var cacheKey = String(gameId);
    var detail = productDetailsCache[cacheKey] || readPersistentCache("products:" + cacheKey);
    if (detail && !productDetailsCache[cacheKey]) productDetailsCache[cacheKey] = detail;
    if (!detail) {
      parts.details.innerHTML = header() + '<div class="sag-loading"><span class="sag-spinner"></span><span>Loading this brand’s countries and products…</span></div>';
      try {
        detail = await ensureGameDetails(game, gameId);
      } catch (error) {
        parts.details.innerHTML = header() + '<div class="sag-empty sag-error">Could not load this brand’s options just now. The other brands remain available. Please try again shortly.</div>';
        setStatus(mode, error && error.message ? error.message : "GSubz product details are temporarily unavailable.", "error");
        return;
      }
    }

    var lines = categoryLines(detail, mode);
    if (!lines.length) {
      parts.details.innerHTML = header() + '<div class="sag-empty">' +
        (mode === "giftCards"
          ? 'GSubz returned no gift-card products for this brand. It may be a top-up-only brand, not a gift card.'
          : 'GSubz returned no top-up products for this brand.') +
        '</div>';
      return;
    }
    parts.details.innerHTML = header() + lines.map(function (line) { return renderProductLine(mode, detail, line); }).join("");
  }

  async function openCatalogue(mode, force) {
    var parts = getPageParts(mode);
    if (!parts.list || parts.list.dataset.loading === "true") return;
    if (parts.list.dataset.loaded === "true" && !force && catalogueCache &&
        Date.now() - catalogueCache.loadedAt < CACHE_TTL_MS) return;
    parts.list.dataset.loading = "true";
    var refreshButton = document.getElementById(mode === "giftCards" ? "sagGiftRefresh" : "sagGamesRefresh");
    if (refreshButton) refreshButton.disabled = true;
    parts.list.innerHTML = '<div class="sag-loading"><span class="sag-spinner"></span><span>Loading gift-card and game brands…</span></div>';
    setStatus(mode, "Refreshing supplier availability. Catalogue checks do not make purchases or deduct money.", "info");
    try {
      await loadCatalogue(!!force, mode);
      renderBrandCards(mode);
      parts.list.dataset.loaded = "true";
      classifyCatalogueProducts(mode);
    } catch (error) {
      parts.list.innerHTML = '<div class="sag-empty sag-error">Could not load the GSubz catalogue. Please refresh and try again.</div>';
      setStatus(mode, error && error.message ? error.message : "GSubz catalogue is temporarily unavailable.", "error");
    } finally {
      parts.list.dataset.loading = "false";
      if (refreshButton) refreshButton.disabled = false;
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
        // Keep these two new services at the start of the service grid.
        // With the array order above, prepend makes Gift Cards appear first.
        grid.insertBefore(tile, grid.firstChild);
      });
    }

    var pagesHtml = [
      '<section class="page" id="gamesTopupPage"><div class="service-page sag-page"><div class="data-topbar"><button class="data-back" type="button" onclick="showDashPage(\'home\',document.querySelector(\'.nav-item\'))">‹</button><h1>Games &amp; App Top Up</h1></div><p class="sag-page-intro">Choose a game or app to view the available top-up options and supported regions.</p><div class="sag-toolbar"><div class="sag-search-wrap"><input id="sagGamesSearch" class="sag-search" type="search" placeholder="Search games and apps" autocomplete="off"></div><button type="button" class="sag-refresh" id="sagGamesRefresh">↻ Refresh</button></div><div id="sagGamesStatus" class="sag-status" aria-live="polite"></div><div id="sagGamesList"><div class="sag-loading"><span class="sag-spinner"></span><span>Loading catalogue…</span></div></div><div id="sagGamesDetails" hidden></div><div class="sag-catalogue-foot">Provider stock only. Customer checkout will be enabled after the separate secure wallet, PIN and refund flow is completed and tested.</div></div></section>',
      '<section class="page" id="giftCardsPage"><div class="service-page sag-page"><div class="data-topbar"><button class="data-back" type="button" onclick="showDashPage(\'home\',document.querySelector(\'.nav-item\'))">‹</button><h1>Gift Cards</h1></div><p class="sag-page-intro">Choose a gift-card brand, then select the exact country or region and denomination.</p><div class="sag-toolbar"><div class="sag-search-wrap"><input id="sagGiftSearch" class="sag-search" type="search" placeholder="Search gift-card brands" autocomplete="off"></div><button type="button" class="sag-refresh" id="sagGiftRefresh">↻ Refresh</button></div><div id="sagGiftStatus" class="sag-status" aria-live="polite"></div><div id="sagGiftList"><div class="sag-loading"><span class="sag-spinner"></span><span>Loading catalogue…</span></div></div><div id="sagGiftDetails" hidden></div><div class="sag-catalogue-foot">A card is available only when that exact country/region and denomination is in stock. Checkout will be enabled after the separate secure wallet, PIN and refund flow is completed and tested.</div></div></section>'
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
      "#dashboard .sag-page{max-width:860px;margin:0 auto;padding:0 0 24px}",
      "#dashboard .sag-page-intro{font-size:12px;line-height:1.55;color:#667085;margin:0 0 12px;font-weight:600}",
      "#dashboard .sag-toolbar{display:flex;gap:8px;align-items:center;margin:8px 0 4px}",
      "#dashboard .sag-search-wrap{flex:1;min-width:0}",
      "#dashboard .sag-search{width:100%;height:42px;border:1px solid #e1e6ee;border-radius:11px;padding:0 12px;font-size:13px;background:#fff;color:#17233c;box-sizing:border-box}",
      "#dashboard .sag-refresh,#dashboard .sag-back-button{border:1px solid #e1e6ee;border-radius:10px;background:#fff;color:#1558c8;padding:10px 12px;font-weight:850;font-size:11px;cursor:pointer;white-space:nowrap}",
      "#dashboard .sag-status{font-size:11px;color:#667085;min-height:18px;margin:6px 0 10px;line-height:1.5}",
      "#dashboard .sag-status.is-success{color:#087443}#dashboard .sag-status.is-error{color:#b42318}#dashboard .sag-status.is-info{color:#536987}",
      "#dashboard .sag-brand-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px}",
      "#dashboard .sag-brand-card{display:flex;align-items:center;gap:10px;border:1px solid #e3e8ef;border-radius:13px;background:#fff;padding:10px;min-width:0;box-shadow:0 2px 8px rgba(15,23,42,.025)}",
      "#dashboard .sag-brand-mark{width:48px;height:48px;flex:0 0 48px;border-radius:11px;background:#f7f9fc;display:grid;place-items:center;overflow:hidden}",
      "#dashboard .sag-brand-image{width:100%;height:100%;object-fit:contain;background:#fff}",
      "#dashboard .sag-brand-mark>span{font-size:17px;font-weight:900;color:#1558c8}",
      "#dashboard .sag-brand-copy{min-width:0;flex:1}",
      "#dashboard .sag-brand-copy h3{font-size:12px;margin:0;color:#172b4d;line-height:1.35;overflow-wrap:anywhere}",
      "#dashboard .sag-brand-copy p{font-size:9px;color:#77849a;margin:3px 0 5px}",
      "#dashboard .sag-brand-copy strong{font-size:11px;color:#1558c8;display:block;margin-bottom:6px}",
      "#dashboard .sag-open-button{border:0;border-radius:8px;background:#125fe8;color:#fff;font-size:10px;font-weight:850;padding:8px 10px;cursor:pointer}",
      "#dashboard .sag-empty,#dashboard .sag-loading{padding:20px 14px;text-align:center;border:1px solid #e7eaf0;border-radius:13px;color:#667085;font-size:12px;background:#fff;display:flex;justify-content:center;align-items:center;gap:9px}",
      "#dashboard .sag-error{color:#b42318}",
      "#dashboard .sag-spinner{width:16px;height:16px;border:2px solid #dbe7f8;border-top-color:#1768ed;border-radius:50%;animation:sag-spin .8s linear infinite;display:inline-block}",
      "@keyframes sag-spin{to{transform:rotate(360deg)}}",
      "#dashboard .sag-details-head{display:flex;align-items:flex-start;gap:11px;margin:10px 0 13px}",
      "#dashboard .sag-details-head>div{min-width:0}#dashboard .sag-details-head h2{font-size:17px;color:#172b4d;margin:3px 0}#dashboard .sag-details-head p{font-size:11px;color:#6d7b93;margin:0;line-height:1.45}",
      "#dashboard .sag-back-button{align-self:flex-start;padding:9px 10px}",
      "#dashboard .sag-kicker{font-size:9px;font-weight:900;letter-spacing:.1em;color:#2462c2}",
      "#dashboard .sag-line-card{border:1px solid #e1e6ee;border-radius:13px;background:#fff;padding:12px;margin:0 0 10px}",
      "#dashboard .sag-line-heading{display:flex;justify-content:space-between;gap:8px;align-items:center;margin-bottom:9px}",
      "#dashboard .sag-line-heading h3{font-size:13px;color:#172b4d;margin:3px 0}",
      "#dashboard .sag-line-heading p{font-size:9px;color:#8390a5;margin:0}",
      "#dashboard .sag-region-pill{background:#edf4ff;color:#2057ac;padding:6px 8px;border-radius:18px;font-size:9px;font-weight:850}",
      "#dashboard .sag-requirements{font-size:10px;color:#536783;background:#f6f9ff;padding:8px 9px;border-radius:9px;margin-bottom:9px}",
      "#dashboard .sag-product-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}",
      "#dashboard .sag-product-card{border:1px solid #e4eaf3;border-radius:11px;padding:9px;min-width:0;background:#fff}",
      "#dashboard .sag-product-card.unavailable{background:#f7f8fa;border-color:#eceff3}",
      "#dashboard .sag-product-card.unknown{background:#fffbf1;border-color:#f4dfad}",
      "#dashboard .sag-product-top{display:flex;justify-content:space-between;gap:5px;align-items:center}",
      "#dashboard .sag-stock{font-size:8px;font-weight:900;border-radius:18px;padding:4px 6px;background:#e7f8ef;color:#087443}",
      "#dashboard .sag-stock.unavailable{background:#eceff3;color:#667085}#dashboard .sag-stock.unknown{background:#fff0c2;color:#8a5700}",
      "#dashboard .sag-product-kind{font-size:8px;color:#8793a6;text-transform:capitalize}",
      "#dashboard .sag-product-card h4{font-size:11px;line-height:1.35;color:#243755;margin:8px 0 5px;min-height:28px;overflow-wrap:anywhere}",
      "#dashboard .sag-product-price{font-size:14px;font-weight:950;color:#1558c8}",
      "#dashboard .sag-product-meta{font-size:8px;color:#8a96a8;margin:2px 0 7px}",
      "#dashboard .sag-disabled-buy{width:100%;border:1px solid #e1e7ef;background:#f2f4f7;color:#8490a0;border-radius:8px;padding:7px 5px;font-size:9px;font-weight:850;cursor:not-allowed}",
      "#dashboard .sag-catalogue-foot{font-size:10px;line-height:1.5;color:#7a8799;margin-top:11px;padding:9px 10px;background:#f7f9fc;border-radius:10px}",
      "@media(max-width:430px){#dashboard .sag-brand-grid{grid-template-columns:1fr}#dashboard .sag-product-grid{grid-template-columns:1fr 1fr}#dashboard .sag-brand-mark{width:43px;height:43px;flex-basis:43px}#dashboard .sag-toolbar{gap:6px}#dashboard .sag-refresh{padding:9px;font-size:10px}}",
      "body.dark-mode #dashboard .sag-brand-card,body.dark-mode #dashboard .sag-line-card,body.dark-mode #dashboard .sag-product-card{background:#10213a;border-color:#273b59}",
      "body.dark-mode #dashboard .sag-brand-copy h3,body.dark-mode #dashboard .sag-line-heading h3,body.dark-mode #dashboard .sag-details-head h2,body.dark-mode #dashboard .sag-product-card h4{color:#e5edfc}",
      "body.dark-mode #dashboard .sag-brand-mark,body.dark-mode #dashboard .sag-brand-image,body.dark-mode #dashboard .sag-empty,body.dark-mode #dashboard .sag-loading,body.dark-mode #dashboard .sag-catalogue-foot{background:#0d1c30;color:#a8b7cc;border-color:#273b59}",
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