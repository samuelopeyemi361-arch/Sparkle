(function () {
  "use strict";

  // Read-only ReSellCodes catalogue integration. No supplier purchase endpoint is called here.
  // Automatic updates run only while Gift Cards or Game Top Up is open.
  var CACHE_TTL_MS = 300000;
  var AUTO_REFRESH_INTERVAL_MS = 300000;
  var lastCatalogueAutoRefreshAt = 0;
  var automaticRefreshInProgress = false;
  var catalogueCache = null;
  var cataloguePromise = null;
  var productDetailsCache = Object.create(null);
  var productDetailsPromises = Object.create(null);
  var selectedDetails = { gamesTopup: null, giftCards: null };
  var catalogueClassificationPromise = null;
  var giftPreloadPromise = null;
  var cataloguePageOrigin = { gamesTopup: "home", giftCards: "home" };

  var STORAGE_PREFIX = "thesparkle:resellcodes-catalog:v7:";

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

  function isSupplierRecordRemoved(record) {
    var item = record && typeof record === "object" ? record : {};
    var removedFlags = ["deleted", "is_deleted", "removed", "is_removed", "archived", "is_archived"];
    for (var i = 0; i < removedFlags.length; i++) {
      var removedValue = item[removedFlags[i]];
      if (removedValue === true || removedValue === 1 || /^(true|yes|1)$/i.test(String(removedValue == null ? "" : removedValue).trim())) return true;
    }
    var inactiveFlags = ["active", "is_active", "enabled", "is_enabled"];
    for (var j = 0; j < inactiveFlags.length; j++) {
      var flag = item[inactiveFlags[j]];
      if (flag === false || flag === 0 || /^(false|no|0|off)$/i.test(String(flag == null ? "" : flag).trim())) return true;
    }
    var statusKeys = ["service_status", "catalogue_status", "status", "state"];
    for (var k = 0; k < statusKeys.length; k++) {
      var status = String(item[statusKeys[k]] == null ? "" : item[statusKeys[k]]).trim().toLowerCase().split(" ").join("_").replace(/-/g, "_");
      if (/^(removed|deleted|inactive|disabled|archived|discontinued|cancelled|deactivated)$/.test(status)) return true;
    }
    return false;
  }

  function readSupplierAvailability(offer) {
    var item = offer && typeof offer === "object" ? offer : {};
    var stockCount = null;
    var explicitAvailability = null;
    var stockKeys = ["stock_remaining", "stock_count", "available_quantity", "quantity_available", "stock"];
    for (var i = 0; i < stockKeys.length; i++) {
      var key = stockKeys[i];
      var value = item[key];
      if (value == null || value === "") continue;
      if (typeof value === "boolean") {
        explicitAvailability = value;
        if (key === "stock") stockCount = value ? 1 : 0;
        continue;
      }
      var numeric = Number(value);
      if (Number.isFinite(numeric) && numeric >= 0) { stockCount = numeric; break; }
      if (typeof value === "string") {
        var stockStatus = value.trim().toLowerCase().split(" ").join("_").replace(/-/g, "_");
        if (/^(out_of_stock|sold_out|finished|unavailable|disabled|removed|inactive)$/.test(stockStatus)) explicitAvailability = false;
        else if (/^(in_stock|available|active|enabled|ready)$/.test(stockStatus)) explicitAvailability = true;
      }
    }
    var flagKeys = ["in_stock", "is_in_stock", "available", "is_available", "active", "is_active", "enabled", "sellable"];
    for (var j = 0; j < flagKeys.length; j++) {
      var flag = item[flagKeys[j]];
      if (typeof flag === "boolean") { explicitAvailability = flag; break; }
      if (flag === 0 || flag === 1) { explicitAvailability = flag === 1; break; }
      if (typeof flag === "string") {
        var normalizedFlag = flag.trim().toLowerCase();
        if (/^(false|no|0|off|disabled|inactive)$/.test(normalizedFlag)) { explicitAvailability = false; break; }
        if (/^(true|yes|1|on|enabled|active|available)$/.test(normalizedFlag)) { explicitAvailability = true; break; }
      }
    }
    var statusKeys = ["stock_status", "availability", "status", "state"];
    for (var k = 0; k < statusKeys.length; k++) {
      var status = String(item[statusKeys[k]] == null ? "" : item[statusKeys[k]]).trim().toLowerCase().split(" ").join("_").replace(/-/g, "_");
      if (/^(out_of_stock|sold_out|finished|unavailable|disabled|removed|inactive|paused)$/.test(status)) { explicitAvailability = false; break; }
      if (/^(in_stock|available|active|enabled|ready|live)$/.test(status)) { explicitAvailability = true; break; }
    }
    return { stockCount: stockCount, inStock: stockCount != null ? stockCount > 0 : explicitAvailability };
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

  var resellCategoryIndex = Object.create(null);
  var resellP2PRate = null;

  function unwrapList(payload) {
    if (Array.isArray(payload)) return payload;
    if (!payload || typeof payload !== "object") return [];
    var candidates = [payload.data, payload.categories, payload.brands, payload.offers, payload.items, payload.packages, payload.plans, payload.tiers, payload.prices];
    for (var i = 0; i < candidates.length; i++) {
      if (Array.isArray(candidates[i])) return candidates[i];
      if (candidates[i] && typeof candidates[i] === "object") {
        var nested = candidates[i].data || candidates[i].categories || candidates[i].offers || candidates[i].items;
        if (Array.isArray(nested)) return nested;
      }
    }
    return [];
  }

  async function resellCall(action, extra) {
    var result = await supabaseClient.functions.invoke("resellcodes-catalog", {
      body: Object.assign({ action: action }, extra || {})
    });
    if (result.error) {
      var detail = "ReSellCodes catalogue is temporarily unavailable.";
      try {
        var response = result.error.context;
        if (response && typeof response.clone === "function") {
          var clone = response.clone();
          var raw = await clone.text();
          if (raw) {
            var parsed = JSON.parse(raw);
            detail = parsed.error || parsed.message || detail;
          }
        }
      } catch (_) {}
      throw new Error(detail);
    }
    if (!result.data || result.data.success !== true) {
      throw new Error(result.data && result.data.error || "ReSellCodes catalogue is temporarily unavailable.");
    }
    return result.data.data;
  }

  function normalizeMedia(value) {
    var url = String(value || "");
    if (!url) return "";
    if (/^https?:\/\//i.test(url)) return url;
    if (url.charAt(0) === "/") return "https://resell.codes" + url;
    return "";
  }

  function firstText() {
    for (var i = 0; i < arguments.length; i++) {
      var value = arguments[i];
      if (value && typeof value === "object") {
        value = value.code || value.iso_code || value.country_code || value.name || value.label || value.value || "";
      }
      var text = String(value == null ? "" : value).trim();
      if (text && text !== "[object Object]") return text;
    }
    return "";
  }

  function groupedSubcategories(brandGroup) {
    var group = brandGroup || {};
    var candidates = [group.subcategories, group.regions, group.categories, group.items];
    for (var i = 0; i < candidates.length; i++) {
      var rows = unwrapList(candidates[i]);
      if (!rows.length && candidates[i] && typeof candidates[i] === "object" && !Array.isArray(candidates[i])) {
        rows = Object.keys(candidates[i]).map(function (key) {
          var value = candidates[i][key];
          return value && typeof value === "object" ? Object.assign({ region: key }, value) : { region: key, category_id: value };
        });
      }
      if (rows.length) return rows;
    }
    return [];
  }

  function isInstantUseCategory() {
    var sources = Array.prototype.slice.call(arguments);
    var visited = [];
    function scan(value, depth, keyName) {
      if (value == null || depth > 7) return false;
      if (typeof value === "string") {
        if (/instant[\s_-]*use/i.test(value)) return true;
        if (/instant/i.test(String(keyName || "")) && /^(true|yes|1)$/i.test(value.trim())) return true;
        return false;
      }
      if (typeof value === "boolean" || typeof value === "number") {
        return /instant/i.test(String(keyName || "")) && (value === true || value === 1);
      }
      if (typeof value !== "object" || visited.indexOf(value) !== -1) return false;
      visited.push(value);
      if (Array.isArray(value)) {
        return value.some(function (entry) { return scan(entry, depth + 1, keyName); });
      }
      return Object.keys(value).some(function (key) {
        var child = value[key];
        if (/instant[_\s-]*use|is[_\s-]*instant/i.test(key) &&
            (child === true || child === 1 || /^(true|yes|1)$/i.test(String(child || "").trim()))) {
          return true;
        }
        return scan(child, depth + 1, key);
      });
    }
    return sources.some(function (source) { return scan(source, 0, ""); });
  }

  function normalizedBrandKey(value) {
    return String(value || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
  }

  function parseInstantGiftCategory(category) {
    var name = String(category && (category.name || category.title || category.display_name || category.label) || "").trim();
    var id = String(category && (category.category_id || category.id || category.slug) || "").trim();
    var isInstant = isInstantUseCategory(category) || /instant[_-]*use$/i.test(id);
    if (!isInstant) return null;

    var cleanName = name.replace(/\s*[·•]\s*instant[\s_-]*use\s*$/i, "").trim();
    var regionMatch = cleanName.match(/^(.*?)\s*\(([^()]*)\)\s*$/);
    var brandName = regionMatch ? regionMatch[1].trim() : cleanName;
    var rawRegion = regionMatch ? regionMatch[2].trim() : "Global";
    if (!brandName || !id) return null;

    var identity = getRegionIdentity({ region: rawRegion });
    return {
      id: id,
      brandName: brandName,
      regionName: identity.name,
      code: identity.code,
      flag: String(category.flag_emoji || category.flag || ""),
      image: normalizeMedia(category.image || category.icon || category.logo),
      instantUse: true,
      source: category
    };
  }

  function getRegionIdentity(subcategory) {
    var item = subcategory || {};
    var regionObject = item.region && typeof item.region === "object" ? item.region : {};
    var countryObject = item.country && typeof item.country === "object" ? item.country : {};
    var rawRegion = firstText(
      item.region_name, item.country_name, item.country_label, item.name, item.title,
      regionObject.name, regionObject.label, item.region, item.country
    );
    var explicitCode = firstText(
      item.country_code, item.region_code, item.iso_code, item.code,
      regionObject.code, regionObject.iso_code, countryObject.code, countryObject.iso_code
    ).toUpperCase();
    var code = /^[A-Z]{2}$/.test(explicitCode) ? explicitCode : "";
    var normalizedRaw = rawRegion.toUpperCase();
    if (!code && /^[A-Z]{2}$/.test(normalizedRaw)) code = normalizedRaw;
    if (!code) {
      var idMatch = String(item.category_id || item.id || item.slug || "").toUpperCase().match(/(?:^|[_-])([A-Z]{2})$/);
      if (idMatch) code = idMatch[1];
    }

    var candidateName = firstText(
      item.country_name, item.region_name, item.country_label,
      regionObject.name, regionObject.label, countryObject.name, countryObject.label,
      item.name, item.title
    );
    if (!candidateName || candidateName.toUpperCase() === code || /^[A-Z]{2}$/.test(candidateName.toUpperCase())) {
      candidateName = "";
    }

    var specialNames = { GB: "United Kingdom", UK: "United Kingdom", US: "United States", EU: "Europe", GLOBAL: "Global", WW: "Worldwide" };
    var name = candidateName;
    if (!name && code) {
      name = specialNames[code] || "";
      if (!name && typeof Intl !== "undefined" && typeof Intl.DisplayNames === "function") {
        try {
          name = new Intl.DisplayNames(["en"], { type: "region" }).of(code) || "";
          if (name.toUpperCase() === code) name = "";
        } catch (_) {}
      }
      if (!name) name = code;
    }
    if (!name) name = rawRegion || "Other region";
    if (/^GLOBAL$/i.test(name)) name = "Global";
    if (/^WORLDWIDE$/i.test(name)) name = "Worldwide";
    return { code: code, name: name };
  }

  function normalizeResellCategory(item, type) {
    var id = String(item.category_id || item.id || item.slug || "");
    if (!id) return null;
    var name = String(item.name || item.title || id);
    resellCategoryIndex[id] = { id: id, type: type, source: item, name: name };
    return {
      gameID: id,
      name: name,
      image: normalizeMedia(item.image || item.icon || item.logo),
      note: String(item.note || item.description || ""),
      products: 0,
      lines: [],
      catalogueLoaded: false,
      catalogueType: type
    };
  }

  async function gsubzGet(action, gameID) {
    if (action === "products") {
      var category = resellCategoryIndex[String(gameID || "")];
      if (!category) throw new Error("This catalogue item is no longer available. Refresh the list.");
      var response;
      var rate = resellP2PRate;
      if (!rate || !(Number(rate.rate_ngn) > 0)) {
        try { rate = await resellCall("p2p_rate"); resellP2PRate = rate; } catch (_) { rate = null; }
      }

      var products = [];
      var fields = [];
      var region = category.name;
      if (category.type === "gift") {
        response = await resellCall("gift_card_offers", { category_id: category.id });
        products = unwrapList(response && (response.offers || response));
      } else if (category.type === "topup") {
        response = await resellCall("topup_offers", { category_id: category.id });
        products = unwrapList(response && (response.offers || response));
        fields = Array.isArray(response && response.fields) ? response.fields : [];
      } else if (category.type === "telegram_stars") {
        response = await resellCall("telegram_stars");
        products = unwrapList(response);
      } else if (category.type === "telegram_premium") {
        response = await resellCall("telegram_premium");
        products = unwrapList(response);
      }
      if (!products.length && response && typeof response === "object" &&
          (category.type === "telegram_stars" || category.type === "telegram_premium")) {
        products = [response];
      }

      if (category.type === "telegram_stars" && products.length === 1) {
        var starsQuote = products[0];
        var unitUsd = Number(starsQuote.price_per_star_usd || starsQuote.price_per_star || starsQuote.unit_price_usd);
        if (Number.isFinite(unitUsd) && unitUsd > 0) {
          var minStars = Math.max(50, Number(starsQuote.min_amount || starsQuote.min_quantity || 50));
          var maxStars = Math.min(10000, Number(starsQuote.max_amount || starsQuote.max_quantity || 10000));
          products = [50, 100, 250, 500, 1000].filter(function (qty) {
            return qty >= minStars && qty <= maxStars;
          }).map(function (qty) {
            return { offer_id: qty + "_stars", name: qty + " Telegram Stars", price_usd: (unitUsd * qty).toFixed(4), stock: 1 };
          });
        }
      }
      products = products.filter(function (offer) { return !isSupplierRecordRemoved(offer); });
      var mapped = products.map(function (offer) {
        var usd = Number(offer.price_usd || offer.price || offer.amount_usd);
        var naira = Number.isFinite(usd) && usd > 0 && rate && Number(rate.rate_ngn) > 0
          ? Math.ceil(usd * Number(rate.rate_ngn))
          : null;
        var availability = readSupplierAvailability(offer);
        var stockCount = availability.stockCount;
        var inStock = availability.inStock;
        // ReSellCodes top-up offers are service listings and their documented
        // response does not include an inventory count. When no explicit
        // status is supplied, treat the returned offer as listed/available,
        // while keeping stockCount null rather than inventing a quantity.
        if (category.type === "topup" && inStock == null) inStock = true;
        var offerName = offer.name || offer.title || offer.label || offer.card_id || offer.offer_id ||
          (offer.months ? offer.months + " Months Telegram Premium" : "Digital product");
        var minQuantity = Number(offer.min_quantity || offer.minimum_quantity);
        if (!Number.isFinite(minQuantity) || minQuantity < 1) minQuantity = 1;
        minQuantity = Math.min(100, Math.floor(minQuantity));
        var maxQuantity = Number(offer.max_quantity || offer.maximum_quantity);
        if (!Number.isFinite(maxQuantity) || maxQuantity < 1) maxQuantity = 100;
        maxQuantity = Math.min(100, Math.floor(maxQuantity));
        if (Number.isFinite(stockCount)) maxQuantity = Math.min(maxQuantity, Math.max(0, Math.floor(stockCount)));
        if (inStock === false) maxQuantity = 0;
        return {
          productID: String(offer.card_id || offer.offer_id || offer.id || offer.sku || offer.months || offerName),
          name: String(offerName),
          price: naira,
          inStock: inStock,
          stockCount: Number.isFinite(stockCount) ? stockCount : null,
          minQuantity: minQuantity,
          maxQuantity: maxQuantity,
          kind: category.type === "topup" ? "amount" : "pack",
          image: normalizeMedia(offer.image || offer.icon)
        };
      });

      return {
        status: "successful",
        game: { name: category.name, image: normalizeMedia(category.source.image || category.source.icon) },
        lines: [{
          name: region,
          region: region,
          requirements: fields.map(function (field) {
            return { field: String(field.key || field.name || ""), label: String(field.label || field.key || field.name || "Required detail"),
              required: field.required !== false, type: String(field.type || "text") };
          }),
          products: mapped
        }]
      };
    }

    var results = await Promise.all([
      resellCall("gift_card_brands"),
      resellCall("topup_brands").catch(function () { return null; }),
      resellCall("telegram_stars").catch(function () { return null; }),
      resellCall("telegram_premium").catch(function () { return null; }),
      resellCall("p2p_rate").catch(function () { return null; }),
      // Flat category names include the supplier's exact "Instant use" designation.
      resellCall("gift_cards").catch(function () { return null; })
    ]);
    resellP2PRate = results[4];
    resellCategoryIndex = Object.create(null);
    var giftCategoryMeta = Object.create(null);
    unwrapList(results[5]).forEach(function (category) {
      var categoryId = String(category && (category.category_id || category.id || category.slug) || "");
      if (categoryId) giftCategoryMeta[categoryId] = category;
    });

    var games = [];
    unwrapList(results[0]).forEach(function (brandGroup) {
      if (isSupplierRecordRemoved(brandGroup)) return;
      var subcategories = groupedSubcategories(brandGroup);
      var brandName = String(brandGroup.brand || brandGroup.name || "Gift Card");
      var regions = subcategories.map(function (subcategory) {
        if (isSupplierRecordRemoved(subcategory)) return null;
        var id = String(subcategory.category_id || subcategory.id || subcategory.slug || "");
        if (!id) return null;
        var identity = getRegionIdentity(subcategory);
        var categoryMeta = giftCategoryMeta[id] || {};
        return {
          id: id,
          name: identity.name,
          code: identity.code,
          flag: String(subcategory.flag_emoji || subcategory.flag || ""),
          image: normalizeMedia(subcategory.image || subcategory.icon || subcategory.logo || categoryMeta.image || categoryMeta.icon || brandGroup.image || brandGroup.logo),
          instantUse: isInstantUseCategory(subcategory, categoryMeta) || /instant[_-]*use$/i.test(id),
          source: subcategory
        };
      }).filter(Boolean);
      if (!regions.length) return;
      var instantUseRegionCount = regions.filter(function (region) { return region.instantUse; }).length;
      var groupId = "gift_brand_" + String(brandGroup.brand_id || brandGroup.id || brandName)
        .toLowerCase().replace(/[^a-z0-9]+/g, "_");
      // Some supplier brands publish artwork on their country entries rather than
      // the brand record. Reuse the first available country image as the brand artwork.
      var brandArtwork = normalizeMedia(brandGroup.image || brandGroup.logo ||
        (regions.find(function (region) { return !!region.image; }) || {}).image);
      var source = Object.assign({}, brandGroup, {
        name: brandName,
        image: brandArtwork,
        instantUseRegionCount: instantUseRegionCount
      });
      resellCategoryIndex[groupId] = {
        id: groupId, type: "gift_group", source: source, name: brandName, regions: regions
      };
      games.push({
        gameID: groupId,
        name: brandName,
        image: brandArtwork,
        note: "Choose the country or region for this gift card.",
        products: 0,
        lines: [],
        catalogueLoaded: false,
        catalogueType: "gift_group",
        regionCount: regions.length,
        instantUse: instantUseRegionCount > 0,
        instantUseRegionCount: instantUseRegionCount,
        regions: regions,
        brandSource: source
      });
    });
    var flatGiftCategories = unwrapList(results[5]);
    flatGiftCategories.forEach(function (category) {
      if (isSupplierRecordRemoved(category)) return;
      var instantRegion = parseInstantGiftCategory(category);
      if (!instantRegion) return;

      var targetKey = normalizedBrandKey(instantRegion.brandName);
      var brandGame = games.find(function (game) {
        return normalizedBrandKey(game.name) === targetKey;
      });
      if (!brandGame) {
        var groupId = "gift_brand_" + instantRegion.brandName.toLowerCase().replace(/[^a-z0-9]+/g, "_");
        brandGame = {
          gameID: groupId,
          name: instantRegion.brandName,
          image: instantRegion.image,
          note: "Choose the country or region for this gift card.",
          products: 0,
          lines: [],
          catalogueLoaded: false,
          catalogueType: "gift_group",
          regionCount: 0,
          instantUse: true,
          instantUseRegionCount: 0,
          regions: [],
          brandSource: { name: instantRegion.brandName, image: instantRegion.image }
        };
        games.push(brandGame);
      }

      if (!Array.isArray(brandGame.regions)) brandGame.regions = [];
      var existingRegion = brandGame.regions.find(function (region) {
        return String(region.id) === instantRegion.id;
      });
      if (existingRegion) {
        existingRegion.instantUse = true;
        existingRegion.source = instantRegion.source || existingRegion.source;
        if (!existingRegion.image && instantRegion.image) existingRegion.image = instantRegion.image;
      } else {
        brandGame.regions.push(instantRegion);
      }

      brandGame.regionCount = brandGame.regions.length;
      brandGame.instantUseRegionCount = brandGame.regions.filter(function (region) {
        return region.instantUse === true;
      }).length;
      brandGame.instantUse = brandGame.instantUseRegionCount > 0;
      if (!brandGame.image && instantRegion.image) brandGame.image = instantRegion.image;

      var indexedGroup = resellCategoryIndex[String(brandGame.gameID)];
      if (!indexedGroup) {
        indexedGroup = {
          id: String(brandGame.gameID),
          type: "gift_group",
          source: brandGame.brandSource || { name: brandGame.name, image: brandGame.image },
          name: brandGame.name,
          regions: brandGame.regions
        };
        resellCategoryIndex[String(brandGame.gameID)] = indexedGroup;
      } else {
        indexedGroup.regions = brandGame.regions;
        indexedGroup.name = brandGame.name;
      }
      if (indexedGroup.source && typeof indexedGroup.source === "object") {
        indexedGroup.source.instantUseRegionCount = brandGame.instantUseRegionCount;
      }
      brandGame.brandSource = indexedGroup.source || brandGame.brandSource;
    });

    var topupBrandGroups = unwrapList(results[1]);
    topupBrandGroups.forEach(function (brandGroup) {
      if (isSupplierRecordRemoved(brandGroup)) return;
      var subcategories = Array.isArray(brandGroup.subcategories) ? brandGroup.subcategories : [];
      var brandName = String(brandGroup.brand || brandGroup.name || "Game top-up");
      var regions = subcategories.map(function (subcategory) {
        if (isSupplierRecordRemoved(subcategory)) return null;
        var id = String(subcategory.category_id || subcategory.id || subcategory.slug || "");
        if (!id) return null;
        var identity = getRegionIdentity(subcategory);
        var rawTopupRegion = String(subcategory.region || subcategory.country || "").trim();
        var regionName = rawTopupRegion
          ? (/^[A-Z]{2}$/i.test(rawTopupRegion) ? getRegionIdentity({ region: rawTopupRegion }).name : rawTopupRegion)
          : identity.name;
        var variant = String(subcategory.variant || "").trim();
        if (variant) regionName += " · " + variant;
        resellCategoryIndex[id] = { id: id, type: "topup", source: subcategory, name: String(subcategory.name || regionName), note: String(subcategory.note || "") };
        return {
          id: id,
          name: regionName,
          code: identity.code,
          flag: String(subcategory.flag_emoji || subcategory.flag || ""),
          variant: variant,
          note: String(subcategory.note || ""),
          image: normalizeMedia(subcategory.image || subcategory.icon || subcategory.logo || brandGroup.image || brandGroup.logo),
          source: subcategory
        };
      }).filter(Boolean);
      if (!regions.length) return;
      var groupId = "topup_brand_" + String(brandGroup.brand_id || brandGroup.id || brandName)
        .toLowerCase().replace(/[^a-z0-9]+/g, "_");
      var brandArtwork = normalizeMedia(brandGroup.image || brandGroup.logo ||
        (regions.find(function (region) { return !!region.image; }) || {}).image);
      var source = Object.assign({}, brandGroup, { name: brandName, image: brandArtwork });
      resellCategoryIndex[groupId] = {
        id: groupId, type: "topup_group", source: source, name: brandName, regions: regions
      };
      games.push({
        gameID: groupId,
        name: brandName,
        image: brandArtwork,
        note: "Choose your account region and top-up method.",
        products: 0,
        lines: [],
        catalogueLoaded: false,
        catalogueType: "topup_group",
        regionCount: regions.length,
        regions: regions,
        brandSource: source
      });
    });
    // Backward-compatible fallback if the grouped endpoint is temporarily empty.
    if (!topupBrandGroups.length) {
      unwrapList(await resellCall("topup_categories").catch(function () { return null; })).forEach(function (item) {
        if (isSupplierRecordRemoved(item)) return;
        var normalized = normalizeResellCategory(item, "topup");
        if (normalized) games.push(normalized);
      });
    }

    function addTelegram(payload, type, title) {
      var entries = unwrapList(payload);
      if (!entries.length && payload && typeof payload === "object") {
        entries = [payload];
      }
      if (!entries.length) return;
      var id = "telegram_" + type;
      var source = { category_id: id, name: title, image: "/api/media/telegram.png" };
      resellCategoryIndex[id] = { id: id, type: type, source: source, name: title };
      games.push({
        gameID: id, name: title, image: "", note: "Telegram digital top-up",
        products: 0, lines: [], catalogueLoaded: false, catalogueType: type
      });
    }
    addTelegram(results[2], "telegram_stars", "Telegram Stars");
    addTelegram(results[3], "telegram_premium", "Telegram Premium");
    if (!games.length) throw new Error("ReSellCodes returned no available gift cards or top-up categories.");    return { status: "successful", games: games };
  }

  var GIFT_CARD_BRAND_PATTERN = /\b(apple|itunes|app\s*store|steam|playstation|psn|xbox|google\s*play|amazon|roblox|nintendo|razer\s*gold|riot|netflix|spotify|twitch)\b/i;

  function isGiftProduct(product, line) {
    if (!product || String(product.kind || "").toLowerCase() !== "pack") return false;
    var requirements = Array.isArray(line && line.requirements) ? line.requirements : [];
    // ReSellCodes gift cards are pack products with no customer/player requirements.
    // Use supplier product data instead of a short brand whitelist so newly
    // added brands are not silently hidden from Sparkle.
    return requirements.length === 0;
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
    // Preserve the supplier's exact product/brand name. Instant-use is shown
    // separately as a badge and must not be rewritten into the brand title.
    return String(game && game.name || "");
  }

  async function loadCatalogue(force, mode) {
    // Load only ReSellCodes's quick, read-only brand list here. Product details are
    // fetched lazily after a customer opens one brand, so unrelated game
    // checks cannot block the separate Gift Cards screen.
    if (cataloguePromise) return cataloguePromise;
    if (!force && catalogueCache && Date.now() < catalogueCache.expiresAt) {
      lastCatalogueAutoRefreshAt = catalogueCache.loadedAt || Date.now();
      return catalogueCache.games;
    }

    if (!force) {
      var savedCatalogue = readPersistentCache("catalogue");
      if (savedCatalogue && Array.isArray(savedCatalogue.games)) {
        var cachedGroupsValid = savedCatalogue.games.every(function (game) {
          if (!game || (game.catalogueType !== "gift_group" && game.catalogueType !== "topup_group")) return true;
          return Array.isArray(game.regions) && game.regions.length > 0;
        });
        if (cachedGroupsValid) {
          var cachedAt = Date.now();
          catalogueCache = {
            loadedAt: cachedAt,
            expiresAt: cachedAt + CACHE_TTL_MS,
            partial: false,
            rateLimited: false,
            games: savedCatalogue.games
          };
          lastCatalogueAutoRefreshAt = Number(savedCatalogue.fetchedAt) || cachedAt;
          catalogueCache.games.forEach(function (game) {
            if (game && (game.catalogueType === "gift_group" || game.catalogueType === "topup_group") && Array.isArray(game.regions)) {
              resellCategoryIndex[String(game.gameID)] = {
                id: String(game.gameID), type: game.catalogueType,
                source: game.brandSource || { name: game.name, image: game.image },
                name: String(game.name || ""), regions: game.regions
              };
            }
            if (game && game.catalogueLoaded === true && Array.isArray(game.lines)) {
              productDetailsCache[String(game.gameID)] = game;
            }
          });
          return catalogueCache.games;
        }
        try { window.localStorage.removeItem(STORAGE_PREFIX + "catalogue"); } catch (_) {}
      }
    }

    cataloguePromise = (async function () {
      if (mode) setStatus(mode, "Loading ReSellCodes brand list…", "info");
      var data = await gsubzGet("list");
      var sourceGames = Array.isArray(data.games) ? data.games : [];
      if (!sourceGames.length) throw new Error("ReSellCodes returned no game or gift-card brands.");

      var listedGames = sourceGames.map(function (game) {
        var key = String(game && game.gameID || "");
        var savedProduct = force ? null : (productDetailsCache[key] || readPersistentCache("products:" + key));
        if (savedProduct && Array.isArray(savedProduct.lines)) {
          productDetailsCache[key] = savedProduct;
          return Object.assign({}, game, savedProduct, {
            gameID: game.gameID,
            name: game.name || savedProduct.name,
            image: game.image || savedProduct.image,
            catalogueLoaded: true
          });
        }
        return Object.assign({}, game, {
          lines: [],
          catalogueLoaded: false,
          detailsNotRequested: true
        });
      });

      catalogueCache = {
        loadedAt: Date.now(),
        expiresAt: Date.now() + CACHE_TTL_MS,
        partial: false,
        rateLimited: false,
        games: listedGames
      };
      lastCatalogueAutoRefreshAt = catalogueCache.loadedAt;
      writePersistentCache("catalogue", { games: listedGames, fetchedAt: catalogueCache.loadedAt }, CACHE_TTL_MS);
      return catalogueCache.games;
    })();

    try {
      return await cataloguePromise;
    } finally {
      cataloguePromise = null;
    }
  }

  function ensureGameDetails(game, gameId, force) {
    var cacheKey = String(gameId);
    var expectedCount = Math.max(0, Number(game && game.products) || 0);
    var saved = force ? null : (productDetailsCache[cacheKey] || readPersistentCache("products:" + cacheKey));

    function productCount(lines) {
      return (Array.isArray(lines) ? lines : []).reduce(function (total, line) {
        return total + (Array.isArray(line && line.products) ? line.products.length : 0);
      }, 0);
    }

    function isComplete(detail) {
      var received = productCount(detail && detail.lines);
      return expectedCount === 0 || received >= expectedCount;
    }

    if (saved && isComplete(saved)) {
      productDetailsCache[cacheKey] = saved;
      var savedIndex = catalogueCache ? catalogueCache.games.findIndex(function (item) {
        return String(item.gameID) === cacheKey;
      }) : -1;
      if (savedIndex >= 0) catalogueCache.games[savedIndex] = saved;
      return Promise.resolve(saved);
    }

    if (saved) {
      delete productDetailsCache[cacheKey];
      try { window.localStorage.removeItem(STORAGE_PREFIX + "products:" + cacheKey); } catch (_) {}
    }

    if (!productDetailsPromises[cacheKey]) {
      async function fetchCompleteDetails(incompleteRetry, transientRetry) {
        var data;
        try {
          data = await gsubzGet("products", gameId);
        } catch (error) {
          var status = Number(error && error.status);
          var transient = status === 429 || status === 502 || status === 503 || status === 504;
          if (transient && transientRetry < 1) {
            // ReSellCodes rate-limits catalogue calls for up to a minute. Respect
            // Retry-After when present; use a short backoff for gateway errors.
            var retrySeconds = Number(error.retryAfterSeconds);
            if (!(retrySeconds > 0)) retrySeconds = status === 429 ? 60 : 2;
            await wait(Math.min(60, Math.max(1, retrySeconds)) * 1000);
            return fetchCompleteDetails(incompleteRetry, transientRetry + 1);
          }
          throw error;
        }

        var lines = Array.isArray(data.lines) ? data.lines : [];
        var received = productCount(lines);

        if (expectedCount > 0 && received < expectedCount) {
          if (incompleteRetry < 1) {
            await wait(800);
            return fetchCompleteDetails(incompleteRetry + 1, transientRetry);
          }
          throw new Error("ReSellCodes returned " + received + " of " + expectedCount +
            " listed products for this brand. The product list is incomplete; refresh to retry.");
        }

        var supplierGame = data.game && typeof data.game === "object" ? data.game : {};
        return Object.assign({}, game, supplierGame, {
          gameID: game.gameID,
          products: expectedCount || game.products,
          lines: lines,
          catalogueLoaded: true,
          detailsNotRequested: false
        });
      }

      productDetailsPromises[cacheKey] = fetchCompleteDetails(0, 0).then(function (loaded) {
        productDetailsCache[cacheKey] = loaded;
        writePersistentCache("products:" + cacheKey, loaded, CACHE_TTL_MS);
        if (catalogueCache) {
          var index = catalogueCache.games.findIndex(function (item) { return String(item.gameID) === cacheKey; });
          if (index >= 0) catalogueCache.games[index] = loaded;
        }
        return loaded;
      }).catch(function (error) {
        if (catalogueCache) {
          var failedIndex = catalogueCache.games.findIndex(function (item) { return String(item.gameID) === cacheKey; });
          if (failedIndex >= 0) catalogueCache.games[failedIndex].catalogueError =
            error && error.message ? error.message : "Product details are temporarily unavailable.";
        }
        throw error;
      }).finally(function () {
        delete productDetailsPromises[cacheKey];
      });
    }
    return productDetailsPromises[cacheKey];
  }

  async function preloadGiftCardProducts() {
    // ReSellCodes offers are fetched on demand when a customer opens a category.
    // This avoids dozens of supplier calls on initial page load.
    return Promise.resolve(null);
  }

  // The list endpoint does not label brands by product type. Brand names are
  // used only to split the initial list; product details remain authoritative.
  // A card appears as a gift card only after ReSellCodes confirms pack products with
  // no player/account requirements.
  function classifyCatalogueProducts(mode) {
    if (!catalogueCache) return;
    renderBrandCards(mode);
    setStatus(mode,
      mode === "giftCards"
        ? "Gift cards and Telegram options are listed separately from game top-ups. Open an item to view live offers."
        : "Game and app top-ups are listed separately. Open a service to view live offers.",
      "success");
  }

  function categoryLines(game, mode) {
    var lines = Array.isArray(game.lines) ? game.lines : [];
    return lines.reduce(function (matched, line) {
      if (mode === "giftCards") {
        if (!isGiftLine(line, game)) return matched;
        var giftProducts = (Array.isArray(line.products) ? line.products : []).filter(function (product) {
          return isGiftProduct(product, line);
        });
        if (giftProducts.length) matched.push(Object.assign({}, line, { products: giftProducts }));        return matched;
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

    var cards = allGames.map(function (game) {
      var loaded = game && game.catalogueLoaded === true;
      var lines = loaded ? categoryLines(game, mode) : [];
      var name = String(game && game.name || "");
      var type = String(game && game.catalogueType || "");
      var likelyGiftBrand = type === "gift_group" || type === "gift" || type === "telegram_stars" || type === "telegram_premium";
      var likelyTopupBrand = type === "topup_group" || type === "topup";
      var candidate = loaded ? lines.length > 0 :
        (mode === "giftCards" ? likelyGiftBrand : likelyTopupBrand);
      return { game: game, lines: lines, loaded: loaded, candidate: candidate };
    }).filter(function (item) {
      var matchesSearch = !query || brandTitle(item.game, mode).toLowerCase().includes(query) ||
        String(item.game.name || "").toLowerCase().includes(query);
      // Unchecked brands are shown only in their likely section. Once opened,
      // ReSellCodes product requirements decide which products can actually appear.
      return item.candidate && matchesSearch && (!item.loaded || item.lines.length > 0);
    });

    if (mode === "giftCards") {
      cards.sort(function (a, b) {
        var aApple = /\bapple\b|\bitunes\b/i.test(String(a.game.name || "")) ? 1 : 0;
        var bApple = /\bapple\b|\bitunes\b/i.test(String(b.game.name || "")) ? 1 : 0;
        return bApple - aApple;
      });
    }

    if (!cards.length) {
      parts.list.innerHTML = '<div class="sag-empty">' +
        (mode === "giftCards"
          ? "No likely gift-card brands are currently listed by ReSellCodes. Tap Refresh to check again."
          : "No game or app top-up brands are currently listed by ReSellCodes. Tap Refresh to check again.") +
        '</div>';
      return;
    }

    parts.list.innerHTML = '<div class="sag-brand-grid">' + cards.map(function (item) {
      var game = item.game;
      var lines = item.lines;
      var regions = Array.from(new Set(lines.map(function (line) {        return String(line.region || line.name || "Other region");
      })));
      var lowest = item.loaded ? getLowestPrice(lines) : null;
      var hasAvailableOffer = item.loaded && lines.some(function (line) {
        return (Array.isArray(line.products) ? line.products : []).some(function (product) {
          return product.inStock === true;
        });
      });
      var image = /^https?:\/\//i.test(String(game.image || "")) ? game.image : "";
      var summary = game.catalogueType === "gift_group" || game.catalogueType === "topup_group"
        ? Number(game.regionCount || 0) + (Number(game.regionCount || 0) === 1 ? " region" : " regions")
        : item.loaded
          ? regions.length + (regions.length === 1 ? ' region' : ' regions') + ' · ' +
            lines.reduce(function (n, line) { return n + (Array.isArray(line.products) ? line.products.length : 0); }, 0) + ' options'
          : (Number(game.lines) || 0) + ' product lines · ' + (Number(game.products) || 0) + ' listed products';
      var priceText = item.loaded
        ? (lowest != null ? 'From ' + formatNaira(lowest) : (hasAvailableOffer ? 'Price temporarily unavailable' : 'No confirmed stock'))
        : (game.catalogueError ? 'Tap to retry prices' : 'Open for live prices');
      if (mode === "giftCards") {
        return '<button type="button" class="sag-brand-card sag-gift-brand-card" data-sag-open="giftCards" data-game-id="' + escapeHtml(game.gameID) + '">' +
          '<span class="sag-brand-mark sag-gift-brand-art">' +
          (image ? '<img class="sag-brand-image" src="' + escapeHtml(image) + '" alt="" loading="lazy">' : '<span>' + escapeHtml(String(game.name || "?").slice(0, 1)) + '</span>') +
          '</span><span class="sag-gift-brand-copy"><span class="sag-gift-brand-title">' + escapeHtml(brandTitle(game, mode)) + '</span></span></button>';
      }
      return '<button type="button" class="sag-brand-card sag-gift-brand-card" data-sag-open="gamesTopup" data-game-id="' + escapeHtml(game.gameID) + '">' +
        '<span class="sag-brand-mark sag-gift-brand-art">' +
        (image ? '<img class="sag-brand-image" src="' + escapeHtml(image) + '" alt="" loading="lazy">' : '<span>' + escapeHtml(String(game.name || "?").slice(0, 1)) + '</span>') +
        '</span><span class="sag-gift-brand-copy"><span class="sag-gift-brand-title">' + escapeHtml(brandTitle(game, mode)) + '</span></span></button>';
    }).join("") + '</div>';

    setStatus(mode,
      mode === "giftCards"
        ? "Gift-card brands are listed separately. Country, denomination and availability are checked from ReSellCodes when you open a brand."
        : "Games and app top-ups are listed separately. Account requirements and available options are checked from ReSellCodes when you open a service.",
      "success");
  }

  function statusInfo(product) {
    if (product.inStock === true) return { label: "Available", css: "available" };
    if (product.inStock === false) return { label: "Finished", css: "unavailable" };
    return { label: "Stock unknown", css: "unknown" };
  }

  function createResellPurchaseReference() {
    var value = window.crypto && typeof window.crypto.randomUUID === "function"
      ? window.crypto.randomUUID() : (Date.now().toString(36) + Math.random().toString(36).slice(2));
    return "SPK-RSC-" + value.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 70);
  }

  async function invokeResellPurchase(body) {
    if (typeof supabaseClient === "undefined" || !supabaseClient.functions) {
      throw new Error("Sparkle purchase service is not available. Sign in again and retry.");
    }
    var result = await supabaseClient.functions.invoke("sparkle-resellcodes-purchase", { body: body });
    if (result.error) {
      var payload = result.data || null;
      if (!payload) {
        try {
          var context = result.error.context;
          if (context && typeof context.clone === "function") {
            payload = await context.clone().json();
          }
        } catch (_) {}
      }
      if (payload && typeof payload === "object") return payload;
      var error = new Error(result.error.message || "Sparkle could not complete the request.");
      error.status = result.error.status || 0;
      throw error;
    }
    return result.data || {};
  }

  function readDigitalPendingReference(storageKey) {
    try {
      var value = window.sessionStorage.getItem(storageKey) || "";
      return /^SPK-RSC-[A-Za-z0-9_-]{8,100}$/.test(value) ? value : "";
    } catch (_) { return ""; }
  }
  function saveDigitalPendingReference(storageKey, reference) {
    try {
      if (reference) window.sessionStorage.setItem(storageKey, reference);
      else window.sessionStorage.removeItem(storageKey);
    } catch (_) {}
  }

  function digitalCheckoutMarkup(state) {
    var codes = Array.isArray(state.codes) ? state.codes : [];
    return '<section class="sag-order-card sag-digital-checkout">' +
      '<div class="sag-denom-section-label">SECURE CHECKOUT</div>' +
      '<label class="sag-digital-pin-label"><span>4-digit transaction PIN</span>' +
        '<input type="password" inputmode="numeric" autocomplete="off" maxlength="4" pattern="[0-9]*" ' +
        'id="sagDigitalPurchasePin" value="' + escapeHtml(state.pin || "") + '" placeholder="Enter transaction PIN">' +
      '</label>' +
      '<p class="sag-denom-footnote">Sparkle checks the live supplier price and Bybit P2P rate again before payment. Your PIN is verified securely.</p>' +
      '<button type="button" class="sag-digital-purchase-button" data-sag-digital-purchase>' +
        (state.busy ? "Submitting order…" : (state.pendingReference ? "Order processing…" : (state.quoteLoading ? "Verifying final price…" : (state.quote == null ? "Refresh final price" : "Confirm and Pay"))) ) +
      '</button>' +
      '<button type="button" class="sag-digital-check-button" data-sag-digital-check' + (state.pendingReference ? "" : " hidden") + '>Check Order Status</button>' +
      '<div class="sag-digital-purchase-status' + (state.messageKind ? " is-" + escapeHtml(state.messageKind) : "") + '" role="status" aria-live="polite">' +
        escapeHtml(state.message || "") + (state.pendingReference ? " Reference: " + escapeHtml(state.pendingReference) : "") +
      '</div>' +
      (codes.length ? '<div class="sag-digital-codes"><strong>Delivered gift card codes</strong>' +
        codes.map(function (code) { return '<div class="sag-digital-code">' + escapeHtml(code) + '</div>'; }).join("") +
      '</div>' : "") +
    '</section>';
  }

  function updateDigitalCheckoutControls(parts, state, options) {
    if (!parts.details) return;
    var purchase = parts.details.querySelector("[data-sag-digital-purchase]");
    if (purchase) {
      var quoteFresh = state.quote != null && state.quoteAt > 0 && Date.now() - state.quoteAt < 45000;
      var validation = quoteFresh && typeof options.validate === "function" ? options.validate() : "";
      var needsRefresh = !quoteFresh && !state.quoteLoading;
      purchase.disabled = !!state.busy || !!state.pendingReference || !!state.quoteLoading ||
        (!needsRefresh && (!quoteFresh || !!validation || !/^\d{4}$/.test(state.pin || "")));
      if (needsRefresh && !state.busy && !state.pendingReference) purchase.disabled = false;
      purchase.textContent = state.busy ? "Submitting order…" :
        (state.pendingReference ? "Order processing…" :
          (state.quoteLoading ? "Verifying final price…" : (needsRefresh ? "Refresh final price" : "Confirm and Pay")));
    }
    var check = parts.details.querySelector("[data-sag-digital-check]");
    if (check) check.hidden = !state.pendingReference;
  }

  async function refreshDigitalQuote(parts, state, options) {
    if (state.pendingReference || state.busy) return;
    var requestKey = options.quoteKey();
    var sequence = (state.quoteSequence || 0) + 1;
    state.quoteSequence = sequence;
    state.quoteKey = requestKey;
    state.quote = null;
    state.quoteAt = 0;
    state.quoteLoading = true;
    state.message = "Checking the current supplier price and Bybit P2P rate…";
    state.messageKind = "info";
    options.render();
    try {
      var result = await invokeResellPurchase(Object.assign({ action: "quote" }, options.makeQuoteBody()));
      if (sequence !== state.quoteSequence || requestKey !== options.quoteKey()) return;
      var amount = Number(result && result.quote && result.quote.amountNgn);
      if (!result || result.success !== true || !Number.isSafeInteger(amount) || amount < 1) {
        throw new Error(result && result.error || "Sparkle could not verify the current final price.");
      }
      state.quote = amount;
      state.quoteAt = Date.now();
      state.message = "Final price verified by Sparkle.";
      state.messageKind = "success";
    } catch (error) {
      if (sequence !== state.quoteSequence) return;
      state.quote = null;
      state.quoteAt = 0;
      state.message = error && error.message ? error.message : "The live final price is unavailable. Refresh and try again.";
      state.messageKind = "error";
    } finally {
      if (sequence === state.quoteSequence) {
        state.quoteLoading = false;
        options.render();
      }
    }
  }

  function wireDigitalCheckout(parts, state, options) {
    if (!parts.details) return;
    var pin = parts.details.querySelector("#sagDigitalPurchasePin");
    if (pin) pin.addEventListener("input", function () {
      state.pin = String(pin.value || "").replace(/[^0-9]/g, "").slice(0, 4);
      pin.value = state.pin;
      updateDigitalCheckoutControls(parts, state, options);
    });

    var purchase = parts.details.querySelector("[data-sag-digital-purchase]");
    if (purchase) purchase.addEventListener("click", async function () {
      if (state.busy || state.pendingReference) return;
      var quoteFresh = state.quote != null && state.quoteAt > 0 && Date.now() - state.quoteAt < 45000;
      if (!quoteFresh) {
        await refreshDigitalQuote(parts, state, options);
        return;
      }
      var validation = typeof options.validate === "function" ? options.validate() : "";
      if (validation) {
        state.message = validation;
        state.messageKind = "error";
        options.render();
        return;
      }
      if (!/^\d{4}$/.test(state.pin || "")) {
        state.message = "Enter your 4-digit transaction PIN.";
        state.messageKind = "error";
        options.render();
        return;
      }
      state.busy = true;
      state.requestId = state.requestId || createResellPurchaseReference();
      saveDigitalPendingReference(options.storageKey, state.requestId);
      state.message = "Verifying your PIN and submitting the order securely…";
      state.messageKind = "info";
      options.render();
      var requestId = state.requestId;
      try {
        var result = await invokeResellPurchase(Object.assign({}, options.makePurchaseBody(), {
          action: "purchase",
          expected_amount_ngn: state.quote,
          pin: state.pin,
          request_id: requestId
        }));
        state.pin = "";
        if (result && (result.success === true || ["successful", "success", "completed"].includes(String(result.status || "").toLowerCase()))) {
          state.pendingReference = "";
          state.requestId = "";
          state.codes = Array.isArray(result.codes) ? result.codes : [];
          state.message = options.type === "gift_card"
            ? (state.codes.length ? "Purchase successful. Your gift card codes are shown below." : "Purchase successful. Your gift card order is complete.")
            : "Game top-up successful. Delivery has been confirmed.";
          state.messageKind = "success";
          saveDigitalPendingReference(options.storageKey, "");
        } else if (result && result.status === "pending") {
          state.pendingReference = result.reference || requestId;
          state.requestId = state.pendingReference;
          state.message = result.error || "Your order is processing. Your funds remain reserved; do not submit it again.";
          state.messageKind = "warning";
          saveDigitalPendingReference(options.storageKey, state.pendingReference);
        } else if (result && result.status === "refunded") {
          state.pendingReference = "";
          state.requestId = "";
          state.message = result.error || "The supplier returned the charge. Your Sparkle wallet has been refunded.";
          state.messageKind = "warning";
          saveDigitalPendingReference(options.storageKey, "");
        } else {
          state.pendingReference = "";
          state.requestId = "";
          state.message = result && result.error || "The order was not started. No money was deducted.";
          state.messageKind = "error";
          saveDigitalPendingReference(options.storageKey, "");
          if (result && result.refresh_required) {
            state.quote = null;
            state.quoteAt = 0;
            options.render();
            await refreshDigitalQuote(parts, state, options);
            return;
          }
        }
      } catch (error) {
        var payload = error && error.payload;
        if (payload && payload.status === "not_started") {
          state.pendingReference = "";
          state.requestId = "";
          state.message = payload.error || error.message || "The order was not started.";
          state.messageKind = "error";
          saveDigitalPendingReference(options.storageKey, "");
        } else {
          state.pendingReference = requestId;
          state.requestId = requestId;
          state.message = "Sparkle could not confirm the response yet. Your order may already have been submitted. Check its status before trying again.";
          state.messageKind = "warning";
          saveDigitalPendingReference(options.storageKey, requestId);
        }
      } finally {
        state.busy = false;
        options.render();
      }
    });

    var check = parts.details.querySelector("[data-sag-digital-check]");
    if (check) check.addEventListener("click", async function () {
      if (!state.pendingReference || state.busy) return;
      state.busy = true;
      state.message = "Checking the supplier’s latest order status…";
      state.messageKind = "info";
      options.render();
      var reference = state.pendingReference;
      try {
        var result = await invokeResellPurchase({ action: "check", reference: reference });
        if (result && (result.success === true || ["successful", "success", "completed"].includes(String(result.status || "").toLowerCase()))) {
          state.pendingReference = "";
          state.requestId = "";
          state.codes = Array.isArray(result.codes) ? result.codes : [];
          state.message = options.type === "gift_card"
            ? (state.codes.length ? "Purchase successful. Your gift card codes are shown below." : "Gift card order completed.")
            : "Game top-up delivery is confirmed.";
          state.messageKind = "success";
          saveDigitalPendingReference(options.storageKey, "");
        } else if (result && result.status === "refunded") {
          state.pendingReference = "";
          state.requestId = "";
          state.message = result.error || "Your Sparkle wallet has been refunded.";
          state.messageKind = "warning";
          saveDigitalPendingReference(options.storageKey, "");
        } else if (result && result.status === "not_found") {
          state.pendingReference = "";
          state.requestId = reference;
          state.message = "No reserved order was found. You can safely try again with this same reference.";
          state.messageKind = "warning";
          saveDigitalPendingReference(options.storageKey, "");
        } else {
          state.message = result && result.error || "The order is still processing. Your funds remain reserved.";
          state.messageKind = "warning";
        }
      } catch (error) {
        state.message = error && error.message ? error.message : "Order status is temporarily unavailable.";
        state.messageKind = "warning";
      } finally {
        state.busy = false;
        options.render();
      }
    });
    updateDigitalCheckoutControls(parts, state, options);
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
        var imageUrl = String(product.image || game.image || "");
        var image = /^https:\/\//i.test(imageUrl) ? imageUrl : "";
        var fallbackIcon = mode === "giftCards" ? "🎁" : "🎮";
        return '<article class="sag-product-card ' + stock.css + '">' +
          '<div class="sag-product-image-wrap">' +
          (image ? '<img class="sag-product-image" src="' + escapeHtml(image) + '" alt="' + escapeHtml(product.name || game.name || "") + '" loading="lazy">' :
            '<span aria-hidden="true">' + fallbackIcon + '</span>') +
          '</div>' +
          '<div class="sag-product-top"><span class="sag-stock ' + stock.css + '">' + stock.label + '</span><span class="sag-product-kind">' + kindLabel + '</span></div>' +
          '<h4>' + escapeHtml(product.name || product.productID || "Product") + '</h4>' +
          '<div class="sag-product-price">' + (sell == null ? 'Price unavailable' : formatNaira(sell)) + '</div>' +
          '<div class="sag-product-meta">' + (product.stockCount == null ? (mode === "gamesTopup" ? 'Live supplier listing · quantity not published' : 'Stock count not supplied by supplier') : 'Stock remaining: ' + escapeHtml(String(product.stockCount))) + '</div>' +
          '<div class="sag-product-meta sag-product-order-note">' + (product.inStock === true ? 'Select a region and option to continue' : stock.label) + '</div>' +
          '</article>';
      }).join("") + '</div></section>';
  }
  async function openTopupRegion(brandId, regionId, preserveState) {
    var parts = getPageParts("gamesTopup");
    var brand = catalogueCache && catalogueCache.games.find(function (item) {
      return String(item.gameID) === String(brandId);
    });
    var group = resellCategoryIndex[String(brandId)] || (brand ? {
      source: brand.brandSource || { name: brand.name, image: brand.image },
      regions: Array.isArray(brand.regions) ? brand.regions : []
    } : null);
    var region = group && Array.isArray(group.regions) ? group.regions.find(function (item) {
      return String(item.id) === String(regionId);
    }) : null;
    var category = resellCategoryIndex[String(regionId)];
    if (!brand || !region || !category || !parts.details) return;

    var requestKey = String(brandId) + "::" + String(regionId);
    selectedDetails.gamesTopup = requestKey;

    var regionLabel = region.code ? region.code + " · " + region.name : region.name;
    var imageUrl = normalizeMedia(brand.image || region.image || (group.source && group.source.image));
    var thumb = imageUrl
      ? '<span class="sag-region-brand-thumb"><img src="' + escapeHtml(imageUrl) + '" alt="" loading="lazy"></span>'
      : '<span class="sag-region-brand-thumb sag-region-brand-thumb-fallback">🎮</span>';
    var detailRefreshMarkup = '<button type="button" class="sag-refresh sag-detail-refresh" data-sag-refresh-catalogue="gamesTopup" aria-label="Refresh game catalogue"><svg class="sag-refresh-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M20 7v5h-5"/><path d="M19.1 12a7.2 7.2 0 1 1-1.8-5.1L20 9"/></svg></button>';
    var header = '<div class="sag-denom-backbar"><button type="button" class="sag-denom-back" data-sag-back="gamesTopup"><span class="sag-denom-back-icon" aria-hidden="true">‹</span><span>All regions</span></button>' + detailRefreshMarkup +
      '</div>' +
      '<div class="sag-denom-context">' + thumb + '<div class="sag-denom-context-copy"><h2>' +
      escapeHtml(brand.name) + '</h2><p>' + escapeHtml(regionLabel) + '</p></div></div>';

    parts.list.hidden = true;
    if (parts.search) {
      var topupSearchWrap = parts.search.closest(".sag-search-wrap");
      if (topupSearchWrap) topupSearchWrap.hidden = true;
    }
    parts.details.hidden = false;
    parts.details.innerHTML = header + '<div class="sag-loading"><span class="sag-spinner"></span><span>Loading packages and account requirements…</span></div>';

    try {
      var synthetic = {
        gameID: String(regionId),
        name: String(category.name || region.name),
        image: normalizeMedia(category.source && (category.source.image || category.source.icon) || region.image || brand.image),
        note: String(category.note || region.note || ""),
        products: 0,
        lines: [],
        catalogueLoaded: false,
        catalogueType: "topup"
      };
      var detail = await ensureGameDetails(synthetic, regionId, true);
      if (selectedDetails.gamesTopup !== requestKey) return;

      var lines = categoryLines(detail, "gamesTopup");
      var products = [];
      var requirements = [];
      var requirementKeys = Object.create(null);
      lines.forEach(function (line) {
        (Array.isArray(line.requirements) ? line.requirements : []).forEach(function (requirement) {
          var field = String(requirement.field || requirement.key || requirement.name || "").trim();
          var label = String(requirement.label || field || "Account detail").trim();
          var key = (field || label).toLowerCase();
          if (!key || requirementKeys[key]) return;
          requirementKeys[key] = true;
          requirements.push({ field: field || label, label: label, required: requirement.required !== false });
        });
        (Array.isArray(line.products) ? line.products : []).forEach(function (product) {
          var stockCount = product.stockCount == null ? null : Number(product.stockCount);
          var minQuantity = Number(product.minQuantity);
          if (!Number.isFinite(minQuantity) || minQuantity < 1) minQuantity = 1;
          var maxQuantity = Number(product.maxQuantity);
          if (!Number.isFinite(maxQuantity) || maxQuantity < 0) maxQuantity = 100;
          products.push({
            id: String(product.productID || product.id || product.name || products.length),
            name: String(product.name || product.productID || "Top-up package"),
            price: sparklePrice(product.price),
            // A supplier-listed top-up offer is available unless explicitly marked out of stock.
            // Keep stockCount null when ReSellCodes does not publish an inventory quantity.
            inStock: product.inStock === false ? false : true,
            stockCount: Number.isFinite(stockCount) ? stockCount : null,
            minQuantity: 1,
            maxQuantity: 1
          });
        });
      });

      if (!products.length) {
        parts.details.innerHTML = header + '<div class="sag-empty">No top-up packages are currently listed for this region.</div>';
        return;
      }

      var firstAvailable = products.findIndex(function (product) { return product.inStock === true; });
      var preservedIndex = preserveState && preserveState.selectedProductId
        ? products.findIndex(function (product) { return product.id === preserveState.selectedProductId; }) : -1;
      var initialIndex = preservedIndex >= 0 ? preservedIndex : (firstAvailable >= 0 ? firstAvailable : 0);
      var initialProduct = products[initialIndex];
      var initialQuantity = 1;
      var restoredFields = preserveState && preserveState.fieldValues && typeof preserveState.fieldValues === "object"
        ? Object.assign(Object.create(null), preserveState.fieldValues) : Object.create(null);
      var checkoutStorageKey = "thesparkle:resellcodes:topup:" + String(regionId);
      var restoredPending = readDigitalPendingReference(checkoutStorageKey);
      var state = { selected: initialIndex, selectedProductId: initialProduct && initialProduct.id, quantity: 1,
        fieldValues: restoredFields, pin: "", quote: null, quoteAt: 0, quoteLoading: false, quoteSequence: 0,
        busy: false, requestId: restoredPending, pendingReference: restoredPending, message: "", messageKind: "", codes: [] };
      var notice = "Enter the required player or account details for " + String(brand.name) +
        " in " + String(region.name) + ". Check the recipient details and selected package carefully before continuing.";

      function walletBalance() {
        var node = document.getElementById("walletBalance");
        var raw = node ? String(node.textContent || "").replace(/[^\d.,]/g, "").replace(/,/g, "") : "";
        var value = Number(raw);
        return Number.isFinite(value) ? value : null;
      }

      var checkoutOptions = {
        type: "topup",
        storageKey: checkoutStorageKey,
        quoteKey: function () { var item = products[state.selected] || products[0]; return "topup:" + String(item && item.id) + ":1"; },
        makeQuoteBody: function () { var item = products[state.selected] || products[0]; return { type: "topup", category_id: String(regionId), offer_id: String(item && item.id) }; },
        makePurchaseBody: function () { var item = products[state.selected] || products[0]; return { type: "topup", category_id: String(regionId), offer_id: String(item && item.id), fields: state.fieldValues }; },
        validate: function () {
          for (var i = 0; i < requirements.length; i++) {
            var requirement = requirements[i];
            var key = requirement.field || requirement.label;
            if (requirement.required !== false && !String(state.fieldValues[key] || "").trim()) {
              return "Enter " + String(requirement.label || key) + ".";
            }
          }
          return "";
        },
        render: renderTopupOrderScreen
      };

      function renderTopupOrderScreen() {
        var selected = products[state.selected] || products[0];
        var total = selected && selected.price != null ? selected.price * state.quantity : null;
        var stockLabel = selected.stockCount != null
          ? selected.stockCount.toLocaleString("en-NG")
          : (selected.inStock === true ? "Available" : (selected.inStock === false ? "0 · Finished" : "Stock unknown"));
        var balance = walletBalance();
        var rows = products.map(function (product, index) {
          var priceText = product.price == null ? "—" : formatNaira(product.price);
          var availabilityLabel = product.inStock === false ? "Finished" : (product.inStock === true ? "Available" : "Stock unknown");
          return '<button type="button" class="sag-denom-row' + (index === state.selected ? ' is-selected' : '') +
            (product.inStock === false ? ' is-unavailable' : '') +
            '" data-sag-topup-denom-index="' + index + '" aria-pressed="' + (index === state.selected ? 'true' : 'false') + '"' +
            (product.inStock === false ? ' disabled aria-disabled="true"' : '') + '>' +
            '<span class="sag-denom-name">' + escapeHtml(product.name) + '</span>' +
            '<span class="sag-denom-stock' + (product.inStock === false ? ' is-unavailable' : '') + '">' + availabilityLabel + '</span>' +
            '<span class="sag-denom-price">' + escapeHtml(priceText) + '</span></button>';
        }).join("");

        var requirementMarkup = requirements.length
          ? '<div class="sag-topup-requirements"><div class="sag-denom-section-label">ACCOUNT DETAILS</div>' +
            requirements.map(function (requirement, index) {
              var key = requirement.field || requirement.label;
              var value = state.fieldValues[key] || "";
              var inputId = "sagTopupField" + index;
              return '<label class="sag-topup-field" for="' + escapeHtml(inputId) + '">' +
                '<span>' + escapeHtml(requirement.label) + '</span>' +
                '<input id="' + escapeHtml(inputId) + '" type="text" autocomplete="off" autocapitalize="off" spellcheck="false" ' +
                'data-sag-topup-field="' + escapeHtml(key) + '" value="' + escapeHtml(value) + '" placeholder="Enter ' +
                escapeHtml(requirement.label.toLowerCase()) + '">' +
                '</label>';
            }).join("") + '</div>'
          : "";

        parts.details.innerHTML = header +
          '<section class="sag-denom-card"><div class="sag-denom-card-head"><span>TOP-UP PACKAGES</span><span>PRICE</span></div>' +
          '<label class="sag-denom-search-wrap"><span aria-hidden="true">⌕</span><input id="sagTopupDenomSearch" type="search" placeholder="Search packages" autocomplete="off" aria-label="Search top-up packages"></label>' +
          '<div class="sag-denom-list" id="sagTopupDenomList">' + rows + '</div>' +
          '<div class="sag-denom-no-results" id="sagTopupDenomNoResults" hidden>No matching packages.</div></section>' +
          '<section class="sag-order-card"><div class="sag-denom-section-label">PAYMENT SUMMARY</div>' +
          '<div class="sag-order-notice">' + escapeHtml(notice) + '</div>' +
          requirementMarkup +
          '<div class="sag-denom-section-label sag-quantity-label">QUANTITY</div>' +
          '<div class="sag-quantity-row"><div class="sag-stock-count"><span>Per order</span><strong>1 top-up</strong></div>' +
          '<div class="sag-stock-count"><span>Availability</span><strong>' + escapeHtml(stockLabel) + '</strong></div></div>' +
          '<div class="sag-order-summary">' +
          '<div class="sag-order-summary-row"><span><i>🎮</i>Package</span><strong>' + escapeHtml(selected.name) + '</strong></div>' +
          '<div class="sag-order-summary-row"><span><i>🏷</i>Per top-up</span><strong>' +
          (state.quote != null ? formatNaira(state.quote) : (selected.price == null ? 'Price unavailable' : formatNaira(selected.price))) + '</strong></div>' +
          '<div class="sag-order-summary-row"><span><i>▣</i>Balance</span><strong>' +
          (balance == null ? 'Unavailable' : formatNaira(balance)) + '</strong></div>' +
          '<div class="sag-order-summary-row sag-order-total"><span>Final total</span><strong>' +
          (state.quote != null ? formatNaira(state.quote) : (state.quoteLoading ? 'Verifying…' : 'Refresh price')) + '</strong></div></div>' +
          '<p class="sag-denom-footnote">Game top-ups are processed one at a time. Confirm the player or account details before paying.</p>' +
          digitalCheckoutMarkup(state) + '</section>';

        var search = document.getElementById("sagTopupDenomSearch");
        if (search) search.addEventListener("input", function () {
          var query = search.value.trim().toLowerCase();
          var visible = 0;
          parts.details.querySelectorAll("[data-sag-topup-denom-index]").forEach(function (button) {
            var product = products[Number(button.getAttribute("data-sag-topup-denom-index"))];
            var match = product && product.name.toLowerCase().includes(query);
            button.hidden = !match;
            if (match) visible++;
          });
          var empty = document.getElementById("sagTopupDenomNoResults");
          if (empty) empty.hidden = visible > 0;
        });
        parts.details.querySelectorAll("[data-sag-topup-field]").forEach(function (input) {
          input.addEventListener("input", function () {
            state.fieldValues[input.getAttribute("data-sag-topup-field")] = input.value;
            updateDigitalCheckoutControls(parts, state, checkoutOptions);
          });
        });
        wireDigitalCheckout(parts, state, checkoutOptions);
      }

      renderTopupOrderScreen();
      refreshDigitalQuote(parts, state, checkoutOptions);
      parts.details.__sagTopupState = state;
      parts.details.addEventListener("click", function topupOrderActions(event) {
        if (parts.details.__sagTopupState !== state) {
          parts.details.removeEventListener("click", topupOrderActions);
          return;
        }
        var denominationButton = event.target.closest("[data-sag-topup-denom-index]");
        if (denominationButton) {
          state.selected = Number(denominationButton.getAttribute("data-sag-topup-denom-index"));
          var nextProduct = products[state.selected];
          state.selectedProductId = nextProduct && nextProduct.id;
          state.quantity = 1;
          state.pin = "";
          state.message = "";
          state.codes = [];
          renderTopupOrderScreen();
          refreshDigitalQuote(parts, state, checkoutOptions);
          return;
        }
        var quantityButton = event.target.closest("[data-sag-topup-quantity]");
        if (quantityButton) return;
      });
    } catch (error) {
      if (selectedDetails.gamesTopup !== requestKey) return;
      parts.details.innerHTML = header + '<div class="sag-empty sag-error">Could not load top-up packages for this region. Please try again.</div>';
      setStatus("gamesTopup", error && error.message ? error.message : "Top-up offers are temporarily unavailable.", "error");
    }
  }

  async function openGiftRegion(brandId, regionId, preserveState) {
    var parts = getPageParts("giftCards");
    var brand = catalogueCache && catalogueCache.games.find(function (item) {
      return String(item.gameID) === String(brandId);
    });
    var group = resellCategoryIndex[String(brandId)] || (brand ? {
      id: String(brandId),
      type: "gift_group",
      source: brand.brandSource || { name: brand.name, image: brand.image },
      name: String(brand.name || ""),
      regions: Array.isArray(brand.regions) ? brand.regions : []
    } : null);
    var region = group && Array.isArray(group.regions) ? group.regions.find(function (item) {
      return String(item.id) === String(regionId);
    }) : null;
    if (!brand || !group || !region || !parts.details) return;
    var regionRequestKey = String(brandId) + "::" + String(regionId);
    selectedDetails.giftCards = regionRequestKey;

    var groupSource = group.source || brand.brandSource || {};
    var brandImage = normalizeMedia(brand.image || groupSource.image || groupSource.logo || region.image);
    var brandThumb = brandImage
      ? '<span class="sag-region-brand-thumb"><img src="' + escapeHtml(brandImage) + '" alt="" loading="lazy"></span>'
      : '<span class="sag-region-brand-thumb sag-region-brand-thumb-fallback">🎁</span>';
    var regionCode = /^[A-Z]{2}$/.test(String(region.code || "").trim().toUpperCase())
      ? String(region.code).trim().toUpperCase() : "";
    var regionLabel = regionCode ? regionCode + " · " + region.name : region.name;
    var header = '<div class="sag-denom-backbar"><button type="button" class="sag-denom-back" data-sag-back="giftCards"><span class="sag-denom-back-icon" aria-hidden="true">‹</span><span>All regions</span></button>' +
      '</div>' +
      '<div class="sag-denom-context">' + brandThumb + '<div class="sag-denom-context-copy"><h2>' +
      escapeHtml(brand.name) + '</h2><p>' + escapeHtml(regionLabel) + '</p></div></div>';
    parts.details.innerHTML = header + '<div class="sag-loading"><span class="sag-spinner"></span><span>Loading denominations and checking stock…</span></div>';

    try {
      var response = await resellCall("gift_card_offers", { category_id: region.id });
      if (selectedDetails.giftCards !== regionRequestKey) return;
      var offers = unwrapList(response && (response.offers || response));
      var rate = resellP2PRate;
      if (!rate || !(Number(rate.rate_ngn) > 0)) {
        try { rate = await resellCall("p2p_rate"); resellP2PRate = rate; } catch (_) { rate = null; }
      }
      if (selectedDetails.giftCards !== regionRequestKey) return;
      offers = offers.filter(function (offer) { return !isSupplierRecordRemoved(offer); });
      var products = offers.map(function (offer, index) {
        var usd = Number(offer.price_usd || offer.price || offer.amount_usd);
        var naira = Number.isFinite(usd) && usd > 0 && rate && Number(rate.rate_ngn) > 0
          ? Math.ceil(usd * Number(rate.rate_ngn)) : null;
        var availability = readSupplierAvailability(offer);
        var stockCount = availability.stockCount;
        var inStock = availability.inStock;
        var denomination = offer.denomination || offer.card_value || offer.value || offer.amount ||
          offer.name || offer.title || offer.label || "Gift card";
        var currency = offer.currency_code || offer.currency || offer.currency_name || "";
        var denominationLabel = String(denomination);
        if (currency && !denominationLabel.toUpperCase().includes(String(currency).toUpperCase())) {
          denominationLabel += " " + String(currency).toUpperCase();
        }
        var minQuantity = Number(offer.min_quantity);
        if (!Number.isFinite(minQuantity) || minQuantity < 1) minQuantity = 1;
        minQuantity = Math.min(100, Math.floor(minQuantity));
        var maxQuantity = Number(offer.max_quantity);
        if (!Number.isFinite(maxQuantity) || maxQuantity < 1) maxQuantity = 100;
        maxQuantity = Math.min(100, Math.floor(maxQuantity));
        if (Number.isFinite(stockCount)) maxQuantity = Math.min(maxQuantity, Math.max(0, Math.floor(stockCount)));
        if (inStock === false) maxQuantity = 0;
        return {
          id: String(offer.card_id || offer.offer_id || offer.id || offer.sku || index),
          name: denominationLabel,
          price: naira,
          inStock: inStock,
          stockCount: Number.isFinite(stockCount) ? stockCount : null,
          minQuantity: minQuantity,
          maxQuantity: maxQuantity
        };
      });

      if (!products.length) {
        parts.details.innerHTML = header + '<div class="sag-empty">No denominations are currently listed for this region.</div>';
        return;
      }

      var firstAvailable = products.findIndex(function (product) { return product.inStock === true; });
      var preservedIndex = preserveState && preserveState.selectedProductId
        ? products.findIndex(function (product) { return product.id === preserveState.selectedProductId; }) : -1;
      var initialIndex = preservedIndex >= 0 ? preservedIndex : (firstAvailable >= 0 ? firstAvailable : 0);
      var initialProduct = products[initialIndex];
      var initialQuantity = initialProduct && initialProduct.maxQuantity >= initialProduct.minQuantity ? initialProduct.minQuantity : 1;
      var requestedQuantity = Number(preserveState && preserveState.quantity);
      if (Number.isFinite(requestedQuantity) && requestedQuantity > 0 && initialProduct && initialProduct.inStock !== false) {
        initialQuantity = Math.max(initialProduct.minQuantity, Math.min(initialProduct.maxQuantity, Math.floor(requestedQuantity)));
      }
      var checkoutStorageKey = "thesparkle:resellcodes:gift:" + String(region.id);
      var restoredPending = readDigitalPendingReference(checkoutStorageKey);
      var state = { selected: initialIndex, selectedProductId: initialProduct && initialProduct.id, quantity: initialQuantity,
        pin: "", quote: null, quoteAt: 0, quoteLoading: false, quoteSequence: 0, busy: false,
        requestId: restoredPending, pendingReference: restoredPending, message: "", messageKind: "", codes: [] };
      var checkoutOptions = {
        type: "gift_card",
        storageKey: checkoutStorageKey,
        quoteKey: function () { var item = products[state.selected] || products[0]; return "gift:" + String(item && item.id) + ":" + String(state.quantity); },
        makeQuoteBody: function () { var item = products[state.selected] || products[0]; return { type: "gift_card", category_id: String(region.id), card_id: String(item && item.id), quantity: state.quantity }; },
        makePurchaseBody: function () { var item = products[state.selected] || products[0]; return { type: "gift_card", category_id: String(region.id), card_id: String(item && item.id), quantity: state.quantity }; },
        validate: function () { return ""; },
        render: renderDenominationScreen
      };
      var escapedRegion = escapeHtml(region.name);
      var notice = 'Only redeem this gift card in the supported ' + escapedRegion +
        ' store or account region. Check the region and denomination carefully before continuing.';
      function walletBalance() {
        var node = document.getElementById("walletBalance");
        var raw = node ? String(node.textContent || "").replace(/[^\d.,]/g, "").replace(/,/g, "") : "";
        var value = Number(raw);
        return Number.isFinite(value) ? value : null;
      }
      function renderDenominationScreen() {
        var selected = products[state.selected] || products[0];
        var total = selected && selected.price != null ? selected.price * state.quantity : null;
        var stockLabel = selected.stockCount != null
          ? selected.stockCount.toLocaleString("en-NG")
          : (selected.inStock === true ? "Available" : (selected.inStock === false ? "0 · Finished" : "Stock unknown"));
        var balance = walletBalance();
        var rows = products.map(function (product, index) {
          var priceText = product.price == null ? "—" : formatNaira(product.price);
          var availabilityLabel = product.inStock === false ? "Finished" : (product.inStock === true ? "Available" : "Stock unknown");
          return '<button type="button" class="sag-denom-row' + (index === state.selected ? ' is-selected' : '') +
            (product.inStock === false ? ' is-unavailable' : '') +
            '" data-sag-denom-index="' + index + '" aria-pressed="' + (index === state.selected ? 'true' : 'false') + '"' +
            (product.inStock === false ? ' disabled aria-disabled="true"' : '') + '>' +
            '<span class="sag-denom-name">' + escapeHtml(product.name) + '</span>' +
            '<span class="sag-denom-stock' + (product.inStock === false ? ' is-unavailable' : '') + '">' + availabilityLabel + '</span>' +
            '<span class="sag-denom-price">' + escapeHtml(priceText) + '</span></button>';
        }).join("");
        parts.details.innerHTML = header +
          '<section class="sag-denom-card"><div class="sag-denom-card-head"><span>DENOMINATIONS</span><span>PRICE</span></div>' +
          '<label class="sag-denom-search-wrap"><span aria-hidden="true">⌕</span><input id="sagDenomSearch" type="search" placeholder="Denominations" autocomplete="off" aria-label="Search denominations"></label>' +
          '<div class="sag-denom-list" id="sagDenomList">' + rows + '</div>' +
          '<div class="sag-denom-no-results" id="sagDenomNoResults" hidden>No matching denominations.</div></section>' +
          '<section class="sag-order-card"><div class="sag-denom-section-label">PAYMENT SUMMARY</div>' +
          '<div class="sag-order-notice">' + escapeHtml(notice) + '</div>' +
          '<div class="sag-denom-section-label sag-quantity-label">QUANTITY</div>' +
          '<div class="sag-quantity-row"><div class="sag-quantity-stepper">' +
          '<button type="button" data-sag-quantity="-1" aria-label="Decrease quantity"' + (state.quantity <= selected.minQuantity ? ' disabled' : '') + '>−</button>' +
          '<strong>' + state.quantity + '</strong>' +
          '<button type="button" data-sag-quantity="1" aria-label="Increase quantity"' +
          (selected.inStock === false || state.quantity >= selected.maxQuantity ? ' disabled' : '') + '>+</button></div>' +
          '<div class="sag-stock-count"><span>In stock</span><strong>' + escapeHtml(stockLabel) + '</strong></div></div>' +
          '<div class="sag-order-summary">' +
          '<div class="sag-order-summary-row"><span><i>🎁</i>Denomination</span><strong>' + escapeHtml(selected.name) + '</strong></div>' +
          '<div class="sag-order-summary-row"><span><i>🏷</i>Per card</span><strong>' + (selected.price == null ? 'Price unavailable' : formatNaira(selected.price)) + '</strong></div>' +
          '<div class="sag-order-summary-row"><span><i>▣</i>Balance</span><strong>' + (balance == null ? 'Unavailable' : formatNaira(balance)) + '</strong></div>' +
          '<div class="sag-order-summary-row sag-order-total"><span>Final total (' + state.quantity + ' card' + (state.quantity === 1 ? '' : 's') + ')</span><strong>' +
          (state.quote != null ? formatNaira(state.quote) : (state.quoteLoading ? 'Verifying…' : 'Refresh price')) + '</strong></div></div>' +
          '<p class="sag-denom-footnote">Check the selected country and card denomination carefully before paying.</p>' +
          digitalCheckoutMarkup(state) + '</section>';

        var search = document.getElementById("sagDenomSearch");
        if (search) search.addEventListener("input", function () {
          var query = search.value.trim().toLowerCase();
          var visible = 0;
          parts.details.querySelectorAll("[data-sag-denom-index]").forEach(function (button) {
            var match = String(products[Number(button.getAttribute("data-sag-denom-index"))].name).toLowerCase().includes(query);
            button.hidden = !match;
            if (match) visible++;
          });
          var empty = document.getElementById("sagDenomNoResults");
          if (empty) empty.hidden = visible > 0;
        });
        wireDigitalCheckout(parts, state, checkoutOptions);
      }
      renderDenominationScreen();
      refreshDigitalQuote(parts, state, checkoutOptions);
      parts.details.__sagDenomState = state;
      parts.details.addEventListener("click", function denominationActions(event) {
        if (parts.details.__sagDenomState !== state) {
          parts.details.removeEventListener("click", denominationActions);
          return;
        }
        var denominationButton = event.target.closest("[data-sag-denom-index]");
        if (denominationButton) {
          state.selected = Number(denominationButton.getAttribute("data-sag-denom-index"));
          var nextProduct = products[state.selected];
          state.selectedProductId = nextProduct && nextProduct.id;
          state.quantity = nextProduct && nextProduct.maxQuantity >= nextProduct.minQuantity
            ? nextProduct.minQuantity : 1;
          state.pin = "";
          state.message = "";
          state.codes = [];
          renderDenominationScreen();
          refreshDigitalQuote(parts, state, checkoutOptions);
          return;
        }
        var quantityButton = event.target.closest("[data-sag-quantity]");
        if (quantityButton) {
          var delta = Number(quantityButton.getAttribute("data-sag-quantity"));
          var chosen = products[state.selected];
          if (chosen.inStock === false) return;
          var next = Math.max(chosen.minQuantity, state.quantity + delta);
          next = Math.min(next, chosen.maxQuantity);
          state.quantity = next;
          renderDenominationScreen();
          refreshDigitalQuote(parts, state, checkoutOptions);
        }
      });
    } catch (error) {
      if (selectedDetails.giftCards !== regionRequestKey) return;
      parts.details.innerHTML = header + '<div class="sag-empty sag-error">Could not check this region right now. Please try again.</div>';
      setStatus("giftCards", error && error.message ? error.message : "Supplier stock is temporarily unavailable.", "error");
    }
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
    // The refresh control belongs to the brand catalogue, not the region picker.
    if (mode === "gamesTopup") {
      var gamesSearchField = document.getElementById("sagGamesSearch");
      var gamesToolbar = gamesSearchField && gamesSearchField.closest(".sag-toolbar");
      if (gamesToolbar) {
        gamesToolbar.hidden = true;
        gamesToolbar.style.setProperty("display", "none", "important");
        gamesToolbar.setAttribute("aria-hidden", "true");
      }
    }

    function header() {
      return '<div class="sag-details-head"><button type="button" class="sag-back-button" data-sag-back="' + mode + '">← Back to catalogue</button><div><span class="sag-kicker">' + (mode === "giftCards" ? 'GIFT CARD BRAND' : 'GAME & APP TOP-UP') + '</span><h2>' + escapeHtml(game.name) + '</h2>' +
        '<p>' + escapeHtml(game.note || (mode === "giftCards" ? 'Choose a country and denomination.' : 'Choose your region and top-up package.')) + '</p></div>' +
        '</div>';
    }

    var cacheKey = String(gameId);
    if (game.catalogueType === "gift_group" || game.catalogueType === "topup_group") {
      var isTopupGroup = game.catalogueType === "topup_group";
      var grouped = resellCategoryIndex[cacheKey] || {
        source: game.brandSource || { name: game.name, image: game.image },
        regions: Array.isArray(game.regions) ? game.regions : []
      };
      var regions = Array.isArray(grouped.regions) ? grouped.regions : [];
      var firstRegionArtwork = regions.find(function (region) { return !!region.image; });
      var brandSource = grouped.source || game.brandSource || {};
      var brandImage = normalizeMedia(game.image || brandSource.image || brandSource.logo ||
        (firstRegionArtwork && firstRegionArtwork.image));
      var brandThumb = brandImage
        ? '<span class="sag-region-brand-thumb"><img src="' + escapeHtml(brandImage) + '" alt="" loading="lazy"></span>'
        : '<span class="sag-region-brand-thumb sag-region-brand-thumb-fallback">' + (isTopupGroup ? '🎮' : '🎁') + '</span>';
      var regionRefreshMarkup = isTopupGroup
        ? '<button type="button" class="sag-refresh sag-region-refresh" data-sag-refresh-catalogue="gamesTopup" aria-label="Refresh game catalogue"><svg class="sag-refresh-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M20 7v5h-5"/><path d="M19.1 12a7.2 7.2 0 1 1-1.8-5.1L20 9"/></svg></button>'
        : "";
      function regionCode(region) {
        var raw = String(region.code || "").trim().toUpperCase();
        return /^[A-Z]{2}$/.test(raw) ? raw : "";
      }
      function regionFlag(region) {
        var supplied = String(region.flag || "").trim();
        if (/^\p{Extended_Pictographic}/u.test(supplied)) return supplied;
        var code = regionCode(region);
        if (code === "UK") code = "GB";
        if (code.length === 2) {
          return String.fromCodePoint(127397 + code.charCodeAt(0), 127397 + code.charCodeAt(1));
        }
        return "🌐";
      }
      if (!regions.length) {
        parts.details.innerHTML =
          '<div class="sag-region-backbar"><button type="button" class="sag-region-back" data-sag-back="' + mode + '"><span class="sag-region-back-icon" aria-hidden="true">‹</span><span>All brands</span></button>' + regionRefreshMarkup + '</div>' +
          '<div class="sag-region-context">' + brandThumb +
            '<div class="sag-region-context-copy"><h2>' + escapeHtml(game.name) + '</h2>' +
            '<p>No supported regions are currently listed.</p></div></div>' +
          '<div class="sag-empty">The supplier has not returned any regions for this brand. Go back and refresh the catalogue.</div>';
        return;
      }
      parts.details.innerHTML =
        '<div class="sag-region-backbar"><button type="button" class="sag-region-back" data-sag-back="' + mode + '"><span class="sag-region-back-icon" aria-hidden="true">‹</span><span>All brands</span></button>' +
          '</div>' +
        '<div class="sag-region-context">' + brandThumb +
          '<div class="sag-region-context-copy"><h2>' + escapeHtml(game.name) + '</h2>' +
          '<p>Pick a region · ' + regions.length + (regions.length === 1 ? ' region' : ' regions') + '</p></div></div>' +
        '<div class="sag-region-search-wrap"><span aria-hidden="true">⌕</span><input id="sagRegionSearch" class="sag-search" type="search" placeholder="Region" autocomplete="off" aria-label="Search region">' + regionRefreshMarkup + '</div>' +
        '<div class="sag-region-grid">' + regions.map(function (region) {
          var code = regionCode(region);
          return '<button type="button" class="sag-region-choice" data-sag-region="' + escapeHtml(region.id) +
            '" data-sag-brand="' + escapeHtml(cacheKey) + '" data-sag-region-mode="' + mode + '" data-region-search="' + escapeHtml((code + " " + region.name).toLowerCase()) + '">' +
            (region.image || brandImage
              ? '<span class="sag-region-art"><img src="' + escapeHtml(region.image || brandImage) + '" alt="" loading="lazy"></span>'
              : '<span class="sag-region-art sag-region-choice-icon">' + (isTopupGroup ? '🎮' : '🎁') + '</span>') +
            '<span class="sag-region-label"><span class="sag-region-flag" aria-hidden="true">' + escapeHtml(regionFlag(region)) + '</span>' +
            (code ? '<strong>' + escapeHtml(code) + '</strong>' : '') +
            '<span class="sag-region-name">' + escapeHtml(region.name) + '</span></span></button>';
        }).join("") + '</div>';
      var regionSearch = document.getElementById("sagRegionSearch");
      if (regionSearch) regionSearch.addEventListener("input", function () {
        var query = regionSearch.value.trim().toLowerCase();
        parts.details.querySelectorAll(".sag-region-choice").forEach(function (card) {
          card.hidden = !!query && !String(card.getAttribute("data-region-search") || "").includes(query);
        });
      });
      return;
    }
    var detail = productDetailsCache[cacheKey] || readPersistentCache("products:" + cacheKey);
    if (detail && !productDetailsCache[cacheKey]) productDetailsCache[cacheKey] = detail;
    if (!detail) {
      parts.details.innerHTML = header() + '<div class="sag-loading"><span class="sag-spinner"></span><span>Loading this brand’s countries and products…</span></div>';
      try {
        detail = await ensureGameDetails(game, gameId, true);
      } catch (error) {
        parts.details.innerHTML = header() + '<div class="sag-empty sag-error">Could not load this brand’s options just now. The other brands remain available. Please try again shortly.</div>';
        setStatus(mode, error && error.message ? error.message : "Supplier product details are temporarily unavailable.", "error");
        return;
      }
    }

    var lines = categoryLines(detail, mode);
    if (!lines.length) {
      parts.details.innerHTML = header() + '<div class="sag-empty">' +
        (mode === "giftCards"
          ? 'ReSellCodes returned no gift-card products for this brand. It may be a top-up-only brand, not a gift card.'
          : 'ReSellCodes returned no top-up products for this brand.') +
        '</div>';
      return;
    }
    parts.details.innerHTML = header() + lines.map(function (line) { return renderProductLine(mode, detail, line); }).join("");
  }

  function showCatalogueItemRemoved(mode) {
    var parts = getPageParts(mode);
    selectedDetails[mode] = null;
    if (parts.details) parts.details.hidden = true;
    if (parts.list) parts.list.hidden = false;
    if (parts.search) {
      var searchWrap = parts.search.closest(".sag-search-wrap");
      if (searchWrap) searchWrap.hidden = false;
    }
    renderBrandCards(mode);
    setStatus(mode, "The supplier removed this service or region. The catalogue has been updated.", "warning");
  }

  async function refreshActiveCatalogue(mode) {
    var parts = getPageParts(mode);
    var page = document.getElementById(mode + "Page");
    if (automaticRefreshInProgress || !parts.list || !page || !page.classList.contains("active")) return false;
    if (document.visibilityState === "hidden" || parts.list.dataset.loading === "true") return false;

    var currentSelection = String(selectedDetails[mode] || "");
    var wasShowingDetails = !!(parts.details && !parts.details.hidden);
    var preserveState = null;
    if (wasShowingDetails && currentSelection.indexOf("::") !== -1) {
      var detailState = parts.details.__sagDenomState || parts.details.__sagTopupState || {};
      preserveState = {
        selectedProductId: detailState.selectedProductId || "",
        quantity: detailState.quantity,
        fieldValues: detailState.fieldValues || null
      };
      var activeElement = document.activeElement;
      if (activeElement && parts.details.contains(activeElement) && /^(INPUT|TEXTAREA|SELECT)$/.test(activeElement.tagName)) return false;
    }

    automaticRefreshInProgress = true;
    setStatus(mode, "Checking the supplier for new services, prices and stock…", "info");
    try {
      await loadCatalogue(true, mode);
      lastCatalogueAutoRefreshAt = Date.now();
      if (!page.classList.contains("active") || String(selectedDetails[mode] || "") !== currentSelection) return false;
      renderBrandCards(mode);
      parts.list.dataset.loaded = "true";

      if (!wasShowingDetails) {
        if (parts.details) parts.details.hidden = true;
        parts.list.hidden = false;
        return true;
      }

      if (currentSelection.indexOf("::") !== -1) {
        var selectionParts = currentSelection.split("::");
        var brandId = selectionParts[0];
        var regionId = selectionParts[1];
        var brand = catalogueCache && catalogueCache.games.find(function (item) {
          return String(item.gameID) === brandId;
        });
        var group = resellCategoryIndex[brandId];
        var region = group && Array.isArray(group.regions) ? group.regions.find(function (item) {
          return String(item.id) === regionId;
        }) : null;
        if (!brand || !region) {
          showCatalogueItemRemoved(mode);
          return true;
        }
        if (mode === "giftCards") await openGiftRegion(brandId, regionId, preserveState);
        else await openTopupRegion(brandId, regionId, preserveState);
        return true;
      }

      var selectedBrand = catalogueCache && catalogueCache.games.find(function (item) {
        return String(item.gameID) === currentSelection;
      });
      if (!selectedBrand) {
        showCatalogueItemRemoved(mode);
        return true;
      }
      await openGameDetails(mode, currentSelection);
      return true;
    } catch (error) {
      setStatus(mode, "Automatic catalogue update failed. The last displayed catalogue is being kept. " +
        (error && error.message ? error.message : "Please try again later."), "warning");
      return false;
    } finally {
      automaticRefreshInProgress = false;
    }
  }

  function checkAutomaticCatalogueRefresh() {
    if (document.visibilityState === "hidden" || automaticRefreshInProgress) return;
    if (Date.now() - lastCatalogueAutoRefreshAt < AUTO_REFRESH_INTERVAL_MS) return;
    var activePage = document.querySelector("#dashboard .page.active");
    if (!activePage) return;
    if (activePage.id === "giftCardsPage") refreshActiveCatalogue("giftCards");
    else if (activePage.id === "gamesTopupPage") refreshActiveCatalogue("gamesTopup");
  }

  function startAutomaticCatalogueRefresh() {
    if (window.__sparkleGiftGameAutoRefreshStarted) return;
    window.__sparkleGiftGameAutoRefreshStarted = true;
    window.setInterval(checkAutomaticCatalogueRefresh, 30000);
    document.addEventListener("visibilitychange", checkAutomaticCatalogueRefresh);
  }

  async function openCatalogue(mode, force) {
    var parts = getPageParts(mode);
    if (!parts.list || parts.list.dataset.loading === "true") return;
    if (parts.list.dataset.loaded === "true" && !force && catalogueCache &&
        Date.now() - catalogueCache.loadedAt < CACHE_TTL_MS) {
      if (mode === "giftCards") preloadGiftCardProducts();

      return;
    }
    parts.list.dataset.loading = "true";
    var refreshButton = document.getElementById(mode === "giftCards" ? "sagGiftRefresh" : "sagGamesRefresh");
    if (refreshButton) refreshButton.disabled = true;
    parts.list.innerHTML = '<div class="sag-loading"><span class="sag-spinner"></span><span>Loading digital catalogue…</span></div>';
    setStatus(mode, "Refreshing supplier availability. Catalogue checks do not make purchases or deduct money.", "info");
    try {
      await loadCatalogue(!!force, mode);
      renderBrandCards(mode);
      parts.list.dataset.loaded = "true";
      classifyCatalogueProducts(mode);
      // Gift Cards are warmed progressively in the background so the page
      // appears immediately while its complete supplier product lists load.
      if (mode === "giftCards") preloadGiftCardProducts();

    } catch (error) {
      parts.list.innerHTML = '<div class="sag-empty sag-error">Could not load the ReSellCodes catalogue. Please refresh and try again.</div>';
      setStatus(mode, error && error.message ? error.message : "ReSellCodes catalogue is temporarily unavailable.", "error");
    } finally {
      parts.list.dataset.loading = "false";
      lastCatalogueAutoRefreshAt = Date.now();
      if (refreshButton) refreshButton.disabled = false;
    }
  }

  function buildPages() {
    var dashboard = document.getElementById("dashboard");
    if (!dashboard) return;
    // Dynamic service screens belong inside the dashboard's main content area,
    // before the social footer, not as siblings after the footer.
    var contentRoot = dashboard.querySelector(".dashbody > .wrap") || dashboard;

    // Keep the approved Quick Services grid unchanged. Digital top-ups and
    // Gift Cards are distinct destinations inside the Market hub.
    var marketGrid = dashboard.querySelector("#marketPage .sparkle-market-hub-grid");
    if (marketGrid) {
      var tiles = [
        {
          id: "sagGamesTopupTile",
          service: "gamesTopup",
          icon: "🎮",
          eyebrow: "DIGITAL TOP-UPS",
          title: "Games & App Top Up",
          description: "Browse game and app top-ups by brand, region and account requirements."
        },
        {
          id: "sagGiftCardsTile",
          service: "giftCards",
          icon: "🎁",
          eyebrow: "DIGITAL GIFT CARDS",
          title: "Gift Cards & Telegram",
          description: "Explore gift cards by country and region, plus Telegram Stars and Premium."
        }
      ];
      tiles.forEach(function (item) {
        if (document.getElementById(item.id)) return;
        var card = document.createElement("article");
        card.id = item.id;
        card.className = "sparkle-market-hub-card sag-market-hub-card";

        var art = document.createElement("div");
        art.className = "sparkle-market-hub-art sag-market-hub-art";
        art.setAttribute("aria-hidden", "true");
        art.textContent = item.icon;

        var eyebrow = document.createElement("div");
        eyebrow.className = "sparkle-digital-eyebrow";
        eyebrow.textContent = item.eyebrow;

        var title = document.createElement("h2");
        title.textContent = item.title;

        var description = document.createElement("p");
        description.textContent = item.description;

        var button = document.createElement("button");
        button.type = "button";
        button.className = "btn primary full";
        button.textContent = item.service === "giftCards" ? "Explore Gift Cards →" : "Browse Games & Apps →";
        button.addEventListener("click", function () { window.openServicePage(item.service); });

        card.appendChild(art);
        card.appendChild(eyebrow);
        card.appendChild(title);
        card.appendChild(description);
        card.appendChild(button);

        // Inserting in order keeps Gift Cards first, then Games & App Top Up.
        marketGrid.appendChild(card);
      });
      var giftTile = document.getElementById("sagGiftCardsTile");
      var gamesTile = document.getElementById("sagGamesTopupTile");
      if (giftTile) marketGrid.insertBefore(giftTile, marketGrid.firstChild);
      if (giftTile && gamesTile) marketGrid.insertBefore(gamesTile, giftTile.nextSibling);
    }

    var pagesHtml = [
      '<section class="page" id="gamesTopupPage"><div class="service-page sag-page"><div class="data-topbar"><button class="data-back" type="button" data-sag-page-back="gamesTopup">‹</button><h1>Games &amp; App Top Up</h1></div><div class="sag-toolbar sag-gift-toolbar"><div class="sag-search-wrap sag-gift-search-wrap"><span class="sag-gift-search-icon" aria-hidden="true">⌕</span><input id="sagGamesSearch" class="sag-search" type="search" placeholder="Search a game or app" autocomplete="off" aria-label="Search games and apps"></div><button type="button" class="sag-refresh" id="sagGamesRefresh" aria-label="Refresh catalogue"><svg class="sag-refresh-icon" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M20 7v5h-5"/><path d="M19.1 12a7.2 7.2 0 1 1-1.8-5.1L20 9"/></svg></button></div><div id="sagGamesStatus" class="sag-status" aria-live="polite"></div><div id="sagGamesList"><div class="sag-loading"><span class="sag-spinner"></span><span>Loading catalogue…</span></div></div><div id="sagGamesDetails" hidden></div><div class="sag-catalogue-foot">Catalogue checks are read-only. No wallet money is deducted while browsing.</div></div></section>',
      '<section class="page" id="giftCardsPage"><div class="service-page sag-page"><div class="data-topbar"><button class="data-back" type="button" data-sag-page-back="giftCards">‹</button><h1>Gift cards</h1></div><div class="sag-toolbar sag-gift-toolbar"><div class="sag-search-wrap sag-gift-search-wrap"><span class="sag-gift-search-icon" aria-hidden="true">⌕</span><input id="sagGiftSearch" class="sag-search" type="search" placeholder="Search a brand" autocomplete="off" aria-label="Search a gift card brand"></div></div><div id="sagGiftStatus" class="sag-status" aria-live="polite"></div><div id="sagGiftList"><div class="sag-loading"><span class="sag-spinner"></span><span>Loading catalogue…</span></div></div><div id="sagGiftDetails" hidden></div><div class="sag-catalogue-foot">Country and denomination availability is confirmed by the supplier. Browsing does not deduct wallet money.</div></div></section>'
    ];
    pagesHtml.forEach(function (html) {
      var holder = document.createElement("div");
      holder.innerHTML = html;
      var page = holder.firstElementChild;
      if (page && !document.getElementById(page.id)) contentRoot.appendChild(page);
    });

    if (!document.getElementById("sparkle-games-app-gift-cards-style")) {
      var style = document.createElement("style");
      style.id = "sparkle-games-app-gift-cards-style";
      style.textContent = [
        "#dashboard .sag-market-hub-card .sag-market-hub-art{font-size:44px;color:#fff;text-shadow:0 8px 20px rgba(5,40,125,.2)}",
        "#dashboard #sagGiftCardsTile .sag-market-hub-art{background:radial-gradient(circle at 70% 18%,#ffdca1,transparent 33%),linear-gradient(135deg,#9b4d08,#f39a21 72%,#ffd06a)}",
        "#dashboard #sagGamesTopupTile .sag-market-hub-art{background:radial-gradient(circle at 70% 18%,#c7baff,transparent 33%),linear-gradient(135deg,#3820bb,#6f56ee 72%,#9aa8ff)}",
        "#dashboard .sag-page{width:100%;max-width:860px;min-width:0;box-sizing:border-box;margin:0 auto;padding:0 0 24px;overflow-x:hidden}",
        "#dashboard #giftCardsPage,#dashboard #gamesTopupPage{width:100%;max-width:100%;min-width:0;box-sizing:border-box;overflow-x:hidden}",
        "#dashboard #giftCardsPage .sag-page,#dashboard #gamesTopupPage .sag-page{width:100%;max-width:860px;min-width:0;box-sizing:border-box;padding-left:0;padding-right:0}",
        "#dashboard #giftCardsPage .sag-brand-grid,#dashboard #gamesTopupPage .sag-brand-grid,#dashboard #giftCardsPage .sag-region-grid,#dashboard #gamesTopupPage .sag-region-grid,#dashboard #giftCardsPage .sag-product-grid,#dashboard #gamesTopupPage .sag-product-grid{grid-template-columns:repeat(2,minmax(0,1fr));min-width:0;width:100%}",
        "#dashboard #giftCardsPage .sag-brand-card,#dashboard #gamesTopupPage .sag-brand-card,#dashboard #giftCardsPage .sag-region-choice,#dashboard #gamesTopupPage .sag-region-choice,#dashboard #giftCardsPage .sag-product-card,#dashboard #gamesTopupPage .sag-product-card{min-width:0;max-width:100%;box-sizing:border-box;overflow:hidden}",
        "#dashboard #giftCardsPage img,#dashboard #gamesTopupPage img{max-width:100%}",
        "#dashboard .sag-page-intro{font-size:12px;line-height:1.55;color:#667085;margin:0 0 12px;font-weight:600}",
        "#dashboard .sag-toolbar{display:flex;gap:8px;align-items:center;margin:8px 0 4px}",
        "#dashboard .sag-search-wrap{flex:1;min-width:0}",
        "#dashboard .sag-search{width:100%;height:42px;border:1px solid #e1e6ee;border-radius:11px;padding:0 12px;font-size:13px;background:#fff;color:#17233c;box-sizing:border-box}",
        "#dashboard .sag-refresh,#dashboard .sag-back-button{border:1px solid #e1e6ee;border-radius:10px;background:#fff;color:#1558c8;padding:9px 10px;font-weight:800;font-size:10px;cursor:pointer;white-space:nowrap}",

        "#dashboard .sag-region-backbar,#dashboard .sag-denom-backbar{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",

        "#dashboard .sag-status{font-size:11px;color:#667085;min-height:18px;margin:6px 0 10px;line-height:1.5}",
        "#dashboard .sag-status.is-success{color:#087443}#dashboard .sag-status.is-error{color:#b42318}#dashboard .sag-status.is-info{color:#536987}",
        "#dashboard .sag-brand-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px}",
        "#dashboard .sag-brand-card{display:flex;align-items:center;gap:10px;border:1px solid #e3e8ef;border-radius:13px;background:#fff;padding:10px;min-width:0;box-shadow:0 2px 8px rgba(15,23,42,.025)}",
        "#dashboard .sag-brand-mark{width:48px;height:48px;flex:0 0 48px;border-radius:11px;background:#f7f9fc;display:grid;place-items:center;overflow:hidden}",
        "#dashboard .sag-brand-image{width:100%;height:100%;object-fit:contain;background:#fff}",
        "#dashboard .sag-brand-mark>span{font-size:17px;font-weight:900;color:#1558c8}",
        "#dashboard .sag-gift-brand-copy{display:flex;flex:1;min-width:0;flex-direction:column;align-items:flex-start;gap:5px}",
        "#dashboard .sag-gift-brand-title{font-size:12px;color:#111827;font-weight:650;line-height:1.3;min-width:0;overflow-wrap:anywhere}",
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
        "#dashboard .sag-region-brand-visual{display:flex;justify-content:center;align-items:center;margin:0 0 12px;padding:10px;border:1px solid #e5eaf2;border-radius:14px;background:#fff;min-height:112px}",
        "#dashboard .sag-region-brand-visual img{display:block;max-width:100%;width:100%;height:112px;object-fit:contain;border-radius:9px}",
        "#dashboard .sag-region-brand-fallback span{font-size:42px}",
        "#dashboard .sag-region-instruction{font-size:11px;color:#667085;line-height:1.5;margin:0 0 10px}",
        "#dashboard .sag-region-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}",
        "#dashboard .sag-region-choice{display:flex;flex-direction:column;align-items:flex-start;gap:7px;text-align:left;border:1px solid #dfe7f2;border-radius:12px;background:#fff;padding:10px;color:#19365e;font-size:12px;font-weight:850;cursor:pointer;overflow:hidden}",
        "#dashboard .sag-region-choice img{display:block;width:100%;height:76px;object-fit:contain;border-radius:8px;background:#f7f9fc}",
        "#dashboard .sag-region-choice-icon{height:76px;width:100%;display:grid;place-items:center;font-size:32px;background:#f7f9fc;border-radius:8px}",
        "#dashboard .sag-region-choice small{font-size:9px;color:#2462c2;font-weight:750}",
        "#dashboard .sag-line-card{border:1px solid #e1e6ee;border-radius:13px;background:#fff;padding:12px;margin:0 0 10px}",
        "#dashboard .sag-line-heading{display:flex;justify-content:space-between;gap:8px;align-items:center;margin-bottom:9px}",
        "#dashboard .sag-line-heading h3{font-size:13px;color:#172b4d;margin:3px 0}",
        "#dashboard .sag-line-heading p{font-size:9px;color:#8390a5;margin:0}",
        "#dashboard .sag-region-pill{background:#edf4ff;color:#2057ac;padding:6px 8px;border-radius:18px;font-size:9px;font-weight:850}",
        "#dashboard .sag-requirements{font-size:10px;color:#536783;background:#f6f9ff;padding:8px 9px;border-radius:9px;margin-bottom:9px}",
        "#dashboard .sag-product-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}",
        "#dashboard .sag-product-card{border:1px solid #e4eaf3;border-radius:11px;padding:9px;min-width:0;background:#fff}",
        "#dashboard .sag-product-image-wrap{height:68px;width:100%;border-radius:8px;background:#f7f9fc;display:grid;place-items:center;overflow:hidden;margin-bottom:8px;color:#7a8ba5;font-size:25px}",
        "#dashboard .sag-product-image{width:100%;height:100%;object-fit:contain;background:#fff}",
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
        "#dashboard #giftCardsPage .sag-page{max-width:760px;padding:0 2px 24px;background:#f8f9fa}",
        "#dashboard #giftCardsPage .data-topbar{margin-bottom:16px}",
        "#dashboard #giftCardsPage .data-topbar h1{font-size:22px;font-weight:750;letter-spacing:-.03em;color:#111827}",
        "#dashboard #giftCardsPage .sag-region-backbar{margin:2px 0 15px}",
        "#dashboard #giftCardsPage .sag-region-back{border:0;background:transparent;color:#111827;padding:7px 2px;font:500 14px/1.3 inherit;cursor:pointer}",
        "#dashboard #giftCardsPage .sag-region-context{display:flex;align-items:center;gap:12px;margin:0 0 15px}",
        "#dashboard #giftCardsPage .sag-region-brand-thumb{width:48px;height:48px;flex:0 0 48px;display:grid;place-items:center;overflow:hidden;border:1px solid #e5e7eb;border-radius:9px;background:#fff}",
        "#dashboard #giftCardsPage .sag-region-brand-thumb img{display:block;width:100%;height:100%;object-fit:contain}",
        "#dashboard #giftCardsPage .sag-region-brand-thumb-fallback{font-size:24px}",
        "#dashboard #giftCardsPage .sag-region-context-copy{min-width:0}",
        "#dashboard #giftCardsPage .sag-region-context-copy h2{margin:0 0 3px;color:#111827;font-size:18px;line-height:1.25;font-weight:700}",
        "#dashboard #giftCardsPage .sag-region-context-copy p{margin:0;color:#6b7280;font-size:12px;font-weight:400}",
        "#dashboard #giftCardsPage .sag-region-search-wrap{position:relative;margin:0 0 15px}",
        "#dashboard #giftCardsPage .sag-region-search-wrap>span{position:absolute;left:13px;top:50%;transform:translateY(-50%);font-size:22px;line-height:1;color:#9ca3af;pointer-events:none}",
        "#dashboard #giftCardsPage .sag-region-search-wrap .sag-search{padding-left:42px}",
        "#dashboard #giftCardsPage .sag-region-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}",
        "#dashboard #giftCardsPage .sag-region-choice{display:flex;flex-direction:column;align-items:stretch;gap:10px;min-width:0;padding:12px;border:1px solid #e5e7eb;border-radius:12px;background:#fff;color:#111827;box-shadow:none;text-align:left;cursor:pointer;font:inherit}",
        "#dashboard #giftCardsPage .sag-region-art{display:grid;place-items:center;width:100%;aspect-ratio:1/1;overflow:hidden;border-radius:9px;background:#f8f9fa}",
        "#dashboard #giftCardsPage .sag-region-art img{display:block;width:100%;height:100%;object-fit:contain;background:transparent}",
        "#dashboard #giftCardsPage .sag-region-choice-icon{font-size:34px;color:#9ca3af}",
        "#dashboard #giftCardsPage .sag-region-label{display:flex;align-items:center;gap:7px;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:#111827;font-size:13px;font-weight:550;line-height:1.35}",
        "#dashboard #giftCardsPage .sag-region-label{gap:7px}",
        "#dashboard #giftCardsPage .sag-region-flag{display:inline-grid;place-items:center;flex:0 0 21px;width:21px;height:15px;overflow:hidden;border-radius:3px;font-size:17px;line-height:1}",
        "#dashboard #giftCardsPage .sag-region-label strong{flex:0 0 auto;font-size:13px;font-weight:750;color:#111827}",
        "#dashboard #giftCardsPage .sag-region-name{min-width:0;overflow:hidden;text-overflow:ellipsis}",
        "#dashboard #giftCardsPage .sag-region-choice[hidden]{display:none}",
        "body.dark-mode #dashboard #giftCardsPage .sag-region-back,body.dark-mode #dashboard #giftCardsPage .sag-region-context-copy h2,body.dark-mode #dashboard #giftCardsPage .sag-region-label,body.dark-mode #dashboard #giftCardsPage .sag-region-label strong{color:#111827}",
        "body.dark-mode #dashboard #giftCardsPage .sag-region-choice{background:#fff;border-color:#e5e7eb}",
        "body.dark-mode #dashboard #giftCardsPage .sag-region-art{background:#f8f9fa}",
        "@media(max-width:360px){#dashboard #giftCardsPage .sag-region-grid{gap:10px}#dashboard #giftCardsPage .sag-region-choice{padding:9px}#dashboard #giftCardsPage .sag-region-label{font-size:12px}}",
        "#dashboard #giftCardsPage .sag-denom-backbar{margin:1px 0 12px}",
        "#dashboard #giftCardsPage .sag-denom-back{border:0;background:transparent;color:#6b7280;padding:6px 2px;font:500 14px/1.3 inherit;cursor:pointer}",
        "#dashboard #giftCardsPage .sag-denom-context{display:flex;align-items:center;gap:11px;margin:0 0 16px}",
        "#dashboard #giftCardsPage .sag-denom-context-copy{min-width:0}",
        "#dashboard #giftCardsPage .sag-denom-context-copy h2{margin:0 0 3px;color:#111827;font-size:18px;line-height:1.25;font-weight:700}",
        "#dashboard #giftCardsPage .sag-denom-context-copy p{margin:0;color:#6b7280;font-size:12px}",
        "#dashboard #giftCardsPage .sag-denom-card,#dashboard #giftCardsPage .sag-order-card{width:100%;max-width:100%;min-width:0;box-sizing:border-box;padding:14px;border:1px solid #e5e7eb;border-radius:14px;background:#fff;box-shadow:none}",
        "#dashboard #giftCardsPage .sag-denom-card{margin-bottom:14px}",
        "#dashboard #giftCardsPage .sag-denom-card-head{display:flex;justify-content:space-between;gap:10px;margin:0 1px 10px;color:#6b7280;font-size:11px;font-weight:700;letter-spacing:.06em}",
        "#dashboard #giftCardsPage .sag-denom-search-wrap{position:relative;display:block;margin-bottom:9px}",
        "#dashboard #giftCardsPage .sag-denom-search-wrap>span{position:absolute;left:12px;top:50%;transform:translateY(-50%);color:#9ca3af;font-size:21px;pointer-events:none}",
        "#dashboard #giftCardsPage .sag-denom-search-wrap input{box-sizing:border-box;width:100%;height:42px;padding:0 12px 0 38px;border:1px solid #e5e7eb;border-radius:9px;background:#fff;color:#111827;font-size:13px;outline:none}",
        "#dashboard #giftCardsPage .sag-denom-list{max-height:330px;overflow-y:auto;overscroll-behavior:contain}",
        "#dashboard #giftCardsPage .sag-denom-row{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;padding:11px 10px;border:0;border-bottom:1px solid #f3f4f6;border-radius:7px;background:#fff;color:#111827;text-align:left;cursor:pointer;font:inherit}",
        "#dashboard #giftCardsPage .sag-denom-row[hidden]{display:none}",
        "#dashboard #giftCardsPage .sag-denom-row.is-selected{background:#eef2ff}",
        "#dashboard #giftCardsPage .sag-denom-row.is-unavailable{background:#fafafa;color:#9ca3af;cursor:not-allowed}",
        "#dashboard #giftCardsPage .sag-denom-stock{flex:0 0 auto;color:#6b7280;font-size:9px;font-weight:650;white-space:nowrap}",
        "#dashboard #giftCardsPage .sag-denom-stock.is-unavailable{color:#b42318}",
        "#dashboard #giftCardsPage .sag-denom-name{min-width:0;font-size:13px;font-weight:650;overflow-wrap:anywhere}",
        "#dashboard #giftCardsPage .sag-denom-price{flex:0 0 auto;padding:5px 9px;border-radius:7px;background:#f3f4f6;color:#4b5563;font-size:12px;font-weight:650;font-variant-numeric:tabular-nums}",
        "#dashboard #giftCardsPage .sag-denom-row.is-selected .sag-denom-price{background:#e0e7ff;color:#5b5ad0}",
        "#dashboard #giftCardsPage .sag-denom-no-results{padding:14px 5px;color:#6b7280;font-size:12px;text-align:center}",
        "#dashboard #giftCardsPage .sag-denom-section-label{color:#6b7280;font-size:11px;font-weight:700;letter-spacing:.06em;margin:0 0 8px}",
        "#dashboard #giftCardsPage .sag-order-notice{padding:12px;border-radius:9px;background:#f3f4f6;color:#4b5563;font-size:12px;line-height:1.5}",
        "#dashboard #giftCardsPage .sag-quantity-label{margin-top:15px}",
        "#dashboard #giftCardsPage .sag-quantity-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:10px}",
        "#dashboard #giftCardsPage .sag-quantity-stepper,#dashboard #giftCardsPage .sag-stock-count{display:flex;align-items:center;justify-content:space-between;min-width:0;min-height:44px;border:1px solid #e5e7eb;border-radius:9px;background:#fff;overflow:hidden}",
        "#dashboard #giftCardsPage .sag-quantity-stepper button{align-self:stretch;width:38px;flex:0 0 38px;border:0;background:#fff;color:#111827;font-size:20px;cursor:pointer}",
        "#dashboard #giftCardsPage .sag-quantity-stepper button+strong{flex:1;text-align:center;font-size:14px;color:#111827}",
        "#dashboard #giftCardsPage .sag-quantity-stepper button:disabled{color:#c4c8d0;cursor:not-allowed}",
        "#dashboard #giftCardsPage .sag-quantity-stepper button:first-child{border-right:1px solid #e5e7eb}",
        "#dashboard #giftCardsPage .sag-quantity-stepper button:last-child{border-left:1px solid #e5e7eb}",
        "#dashboard #giftCardsPage .sag-stock-count{padding:0 10px;gap:6px;font-size:11px}",
        "#dashboard #giftCardsPage .sag-stock-count span{color:#6b7280}",
        "#dashboard #giftCardsPage .sag-stock-count strong{color:#111827;font-size:12px;text-align:right}",
        "#dashboard #giftCardsPage .sag-order-summary{margin-top:13px}",
        "#dashboard #giftCardsPage .sag-order-summary-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 0;border-bottom:1px solid #f3f4f6;font-size:12px}",
        "#dashboard #giftCardsPage .sag-order-summary-row>span{display:flex;align-items:center;gap:8px;color:#6b7280}",
        "#dashboard #giftCardsPage .sag-order-summary-row i{display:grid;place-items:center;width:27px;height:27px;border-radius:7px;background:#f3f4f6;font-style:normal}",
        "#dashboard #giftCardsPage .sag-order-summary-row strong{color:#111827;font-size:12px;text-align:right;overflow-wrap:anywhere}",
        "#dashboard #giftCardsPage .sag-order-summary-row.sag-order-total{border-bottom:0;font-weight:700}",
        "#dashboard #giftCardsPage .sag-order-total>span,#dashboard #giftCardsPage .sag-order-total strong{color:#111827}",
        "#dashboard #giftCardsPage .sag-denom-footnote{margin:10px 0 0;color:#9ca3af;font-size:10px;line-height:1.45}",
        "#dashboard .sag-digital-checkout{margin-top:12px;padding:12px;border:1px solid #dfe6f1;border-radius:12px;background:#fff}",
        "#dashboard .sag-digital-pin-label{display:block;margin:8px 0 10px;color:#344054;font-size:11px;font-weight:700}",
        "#dashboard .sag-digital-pin-label input{display:block;width:100%;height:42px;box-sizing:border-box;margin-top:6px;padding:0 12px;border:1px solid #d0d5dd;border-radius:9px;background:#fff;color:#111827;font-size:16px;letter-spacing:.18em}",
        "#dashboard .sag-digital-purchase-button{display:block;width:100%;min-height:42px;margin-top:10px;border:0;border-radius:9px;background:#1768ed;color:#fff;font-size:12px;font-weight:800;cursor:pointer}",
        "#dashboard .sag-digital-purchase-button:disabled{opacity:.5;cursor:not-allowed}",
        "#dashboard .sag-digital-check-button{display:block;width:100%;min-height:38px;margin-top:8px;border:1px solid #d0d5dd;border-radius:9px;background:#fff;color:#344054;font-size:11px;font-weight:750}",
        "#dashboard .sag-digital-check-button[hidden]{display:none}",
        "#dashboard .sag-digital-purchase-status{margin-top:9px;color:#667085;font-size:10px;line-height:1.45;overflow-wrap:anywhere}",
        "#dashboard .sag-digital-purchase-status.is-success{color:#087443}#dashboard .sag-digital-purchase-status.is-error{color:#b42318}#dashboard .sag-digital-purchase-status.is-warning{color:#946200}",
        "#dashboard .sag-digital-codes{margin-top:10px;padding:10px;border-radius:9px;background:#f0fdf4;color:#166534;font-size:11px}",
        "#dashboard .sag-digital-code{margin-top:6px;padding:8px;border:1px solid #bbf7d0;border-radius:7px;background:#fff;color:#111827;font-family:ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere;user-select:all}",
        "@media(max-width:360px){#dashboard #giftCardsPage .sag-denom-card,#dashboard #giftCardsPage .sag-order-card{padding:11px}#dashboard #giftCardsPage .sag-quantity-row{gap:7px}#dashboard #giftCardsPage .sag-stock-count{padding:0 7px;font-size:10px}}",
        "#dashboard #giftCardsPage .sag-gift-toolbar{display:block;margin:0 0 14px}",
        "#dashboard #giftCardsPage .sag-gift-search-wrap{position:relative;width:100%}",
        "#dashboard #giftCardsPage .sag-gift-search-icon{position:absolute;left:13px;top:50%;transform:translateY(-50%);font-size:22px;line-height:1;color:#9ca3af;pointer-events:none}",
        "#dashboard #giftCardsPage .sag-search{height:44px;border:1px solid #e5e7eb;border-radius:10px;padding:0 13px 0 42px;background:#fff;color:#111827;font-size:14px;font-weight:400;box-shadow:none}",
        "#dashboard #giftCardsPage .sag-search::placeholder{color:#9ca3af;opacity:1}",
        "#dashboard #giftCardsPage .sag-status.is-success{display:none}",
        "#dashboard #giftCardsPage .sag-brand-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}",
        "#dashboard #giftCardsPage .sag-brand-card.sag-gift-brand-card{display:flex;flex-direction:column;align-items:stretch;justify-content:flex-start;gap:10px;width:100%;min-width:0;padding:12px;border:1px solid #e5e7eb;border-radius:12px;background:#fff;box-shadow:none;color:#111827;text-align:left;cursor:pointer;font:inherit}",
        "#dashboard #giftCardsPage .sag-brand-card.sag-gift-brand-card:active{background:#f9fafb}",
        "#dashboard #giftCardsPage .sag-brand-mark.sag-gift-brand-art{display:grid;place-items:center;width:100%;height:auto;aspect-ratio:1/1;flex:0 0 auto;overflow:hidden;border-radius:9px;background:#f8f9fa}",
        "#dashboard #giftCardsPage .sag-brand-mark.sag-gift-brand-art .sag-brand-image{display:block;width:100%;height:100%;object-fit:contain;background:transparent}",
        "#dashboard #giftCardsPage .sag-brand-mark.sag-gift-brand-art>span{font-size:34px;font-weight:700;color:#6b7280}",
        "#dashboard #giftCardsPage .sag-gift-brand-copy{display:block;width:100%;min-width:0;max-width:100%;box-sizing:border-box;overflow:hidden}",
        "#dashboard #giftCardsPage .sag-gift-brand-title{display:-webkit-box;width:100%;min-width:0;max-width:100%;box-sizing:border-box;overflow:hidden;color:#111827;font-size:13px;font-weight:650;line-height:1.35;overflow-wrap:anywhere;word-break:normal;text-overflow:ellipsis;white-space:normal;-webkit-box-orient:vertical;-webkit-line-clamp:2}",

        "#dashboard #giftCardsPage .sag-catalogue-foot{margin-top:14px;background:transparent;padding:0;color:#9ca3af}",
        "@media(max-width:360px){#dashboard #giftCardsPage .sag-brand-grid{gap:10px}#dashboard #giftCardsPage .sag-brand-card.sag-gift-brand-card{padding:9px}#dashboard #giftCardsPage .sag-gift-brand-title{font-size:13px}}",
        "body.dark-mode #dashboard #giftCardsPage .sag-page{background:transparent}",
        "body.dark-mode #dashboard #giftCardsPage .sag-brand-card.sag-gift-brand-card{background:#fff;border-color:#e5e7eb;color:#111827}",
        "body.dark-mode #dashboard #giftCardsPage .sag-gift-brand-title{color:#111827}",
        "body.dark-mode #dashboard #giftCardsPage .sag-brand-mark.sag-gift-brand-art{background:#f8f9fa}",

        "#dashboard #gamesTopupPage .sag-page{max-width:760px;padding:0 2px 24px;background:#f8f9fa}",
        "#dashboard #gamesTopupPage .data-topbar{margin-bottom:16px}",
        "#dashboard #gamesTopupPage .data-topbar h1{font-size:22px;font-weight:750;letter-spacing:-.03em;color:#111827}",
        "#dashboard #gamesTopupPage .sag-gift-toolbar{display:flex;align-items:center;gap:8px;margin:0 0 14px}",
        "#dashboard #gamesTopupPage .sag-gift-toolbar[hidden]{display:none!important}",
        "#dashboard #gamesTopupPage .sag-gift-search-wrap{position:relative;flex:1;width:100%;min-width:0}",
        "#dashboard #gamesTopupPage .sag-gift-search-icon{position:absolute;left:13px;top:50%;transform:translateY(-50%);font-size:22px;line-height:1;color:#9ca3af;pointer-events:none}",
        "#dashboard #gamesTopupPage .sag-search{height:44px;border:1px solid #e5e7eb;border-radius:10px;padding:0 13px 0 42px;background:#fff;color:#111827;font-size:14px;font-weight:400;box-shadow:none}",
        "#dashboard #gamesTopupPage .sag-search::placeholder{color:#9ca3af;opacity:1}",
        "#dashboard #gamesTopupPage .sag-refresh{display:inline-flex;align-items:center;justify-content:center;align-self:center;position:relative;top:0;width:44px;height:44px;min-width:44px;flex:0 0 44px;margin:0;padding:0;line-height:0;vertical-align:middle;border:1px solid #e5e7eb;border-radius:10px;background:#fff;color:#6b7280;font-size:0;box-shadow:none;overflow:hidden}",
        "#dashboard #gamesTopupPage .sag-refresh .sag-refresh-icon{display:block;width:18px;height:18px;flex:0 0 18px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round;transform:none;}",
        "#dashboard #gamesTopupPage .sag-refresh:active{background:#f3f6fb}",
        "#dashboard #gamesTopupPage .sag-refresh:disabled{opacity:.55;cursor:wait}",
        "#dashboard #gamesTopupPage .sag-status.is-success{display:none}",
        "#dashboard #gamesTopupPage .sag-brand-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}",
        "#dashboard #gamesTopupPage .sag-brand-card.sag-gift-brand-card{display:flex;flex-direction:column;align-items:stretch;justify-content:flex-start;gap:10px;width:100%;min-width:0;padding:12px;border:1px solid #e5e7eb;border-radius:12px;background:#fff;box-shadow:none;color:#111827;text-align:left;cursor:pointer;font:inherit}",
        "#dashboard #gamesTopupPage .sag-brand-card.sag-gift-brand-card:active{background:#f9fafb}",
        "#dashboard #gamesTopupPage .sag-brand-mark.sag-gift-brand-art{display:grid;place-items:center;width:100%;height:auto;aspect-ratio:1/1;flex:0 0 auto;overflow:hidden;border-radius:9px;background:#f8f9fa}",
        "#dashboard #gamesTopupPage .sag-brand-mark.sag-gift-brand-art .sag-brand-image{display:block;width:100%;height:100%;object-fit:contain;background:transparent}",
        "#dashboard #gamesTopupPage .sag-brand-mark.sag-gift-brand-art>span{font-size:34px;font-weight:700;color:#6b7280}",
        "#dashboard #gamesTopupPage .sag-gift-brand-copy{display:block;width:100%;min-width:0;max-width:100%;box-sizing:border-box;overflow:hidden}",
        "#dashboard #gamesTopupPage .sag-gift-brand-title{display:-webkit-box;width:100%;min-width:0;max-width:100%;box-sizing:border-box;overflow:hidden;color:#111827;font-size:13px;font-weight:650;line-height:1.35;overflow-wrap:anywhere;word-break:normal;text-overflow:ellipsis;white-space:normal;-webkit-box-orient:vertical;-webkit-line-clamp:2}",
        "#dashboard #gamesTopupPage .sag-region-backbar{display:flex;align-items:center;justify-content:flex-start;margin:2px 0 15px}",
        "#dashboard #gamesTopupPage .sag-region-back{display:inline-flex;align-items:center;justify-content:center;gap:9px;min-height:42px;padding:0 14px;border:1px solid #dce7f7;border-radius:13px;background:linear-gradient(180deg,#fff 0%,#f6f9ff 100%);color:#17366d;font:700 13px/1 system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;letter-spacing:-.1px;cursor:pointer;box-shadow:0 2px 7px rgba(20,55,110,.07);transition:background .16s ease,border-color .16s ease,transform .16s ease}",
        "#dashboard #gamesTopupPage .sag-region-back:active{transform:translateY(1px);background:#edf4ff;border-color:#c7d9f5}",
        "#dashboard #gamesTopupPage .sag-region-back:focus-visible{outline:3px solid rgba(23,104,245,.2);outline-offset:2px}",
        "#dashboard #gamesTopupPage .sag-region-back-icon{display:grid;place-items:center;width:23px;height:23px;flex:0 0 23px;border-radius:8px;background:#eaf2ff;color:#1768f5;font-size:22px;font-weight:500;line-height:1}",
        "#dashboard #giftCardsPage .sag-region-backbar{display:flex;align-items:center;justify-content:flex-start;margin:2px 0 15px}",
        "#dashboard #giftCardsPage .sag-denom-backbar{display:flex;align-items:center;justify-content:flex-start;gap:10px;margin:1px 0 12px}",
        "#dashboard #giftCardsPage .sag-denom-back{display:inline-flex;align-items:center;justify-content:center;gap:9px;min-height:42px;padding:0 14px;border:1px solid #dce7f7;border-radius:13px;background:linear-gradient(180deg,#fff 0%,#f6f9ff 100%);color:#17366d;font:700 13px/1 system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;cursor:pointer;box-shadow:0 2px 7px rgba(20,55,110,.07)}",
        "#dashboard #giftCardsPage .sag-denom-back:active{transform:translateY(1px);background:#edf4ff;border-color:#c7d9f5}",
        "#dashboard #giftCardsPage .sag-denom-back:focus-visible{outline:3px solid rgba(23,104,245,.2);outline-offset:2px}",
        "#dashboard #giftCardsPage .sag-denom-back-icon{display:grid;place-items:center;width:23px;height:23px;flex:0 0 23px;border-radius:8px;background:#eaf2ff;color:#1768f5;font-size:22px;font-weight:500;line-height:1}",
        "#dashboard #giftCardsPage .sag-region-back{display:inline-flex;align-items:center;justify-content:center;gap:9px;min-height:42px;padding:0 14px;border:1px solid #dce7f7;border-radius:13px;background:linear-gradient(180deg,#fff 0%,#f6f9ff 100%);color:#17366d;font:700 13px/1 system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;letter-spacing:-.1px;cursor:pointer;box-shadow:0 2px 7px rgba(20,55,110,.07);transition:background .16s ease,border-color .16s ease,transform .16s ease}",
        "#dashboard #giftCardsPage .sag-region-back:active{transform:translateY(1px);background:#edf4ff;border-color:#c7d9f5}",
        "#dashboard #giftCardsPage .sag-region-back:focus-visible{outline:3px solid rgba(23,104,245,.2);outline-offset:2px}",
        "#dashboard #giftCardsPage .sag-region-back-icon{display:grid;place-items:center;width:23px;height:23px;flex:0 0 23px;border-radius:8px;background:#eaf2ff;color:#1768f5;font-size:22px;font-weight:500;line-height:1}",
        "#dashboard #gamesTopupPage .sag-region-context{display:flex;align-items:center;gap:12px;margin:0 0 15px}",
        "#dashboard #gamesTopupPage .sag-region-brand-thumb{width:48px;height:48px;flex:0 0 48px;display:grid;place-items:center;overflow:hidden;border:1px solid #e5e7eb;border-radius:9px;background:#fff}",
        "#dashboard #gamesTopupPage .sag-region-brand-thumb img{display:block;width:100%;height:100%;object-fit:contain}",
        "#dashboard #gamesTopupPage .sag-region-brand-thumb-fallback{font-size:24px}",
        "#dashboard #gamesTopupPage .sag-region-context-copy{min-width:0}",
        "#dashboard #gamesTopupPage .sag-region-context-copy h2{margin:0 0 3px;color:#111827;font-size:18px;line-height:1.25;font-weight:700}",
        "#dashboard #gamesTopupPage .sag-region-context-copy p{margin:0;color:#6b7280;font-size:12px;font-weight:400}",
        "#dashboard #gamesTopupPage .sag-region-search-wrap{position:relative;display:flex;align-items:center;gap:8px;margin:0 0 15px}",
        "#dashboard #gamesTopupPage .sag-region-search-wrap>span{position:absolute;left:13px;top:50%;transform:translateY(-50%);font-size:22px;line-height:1;color:#9ca3af;pointer-events:none}",
        "#dashboard #gamesTopupPage .sag-region-search-wrap .sag-search{flex:1;min-width:0;width:0;padding-left:42px}",
        "#dashboard #gamesTopupPage .sag-region-refresh,#dashboard #gamesTopupPage .sag-detail-refresh{display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px;min-width:44px;flex:0 0 44px;margin:0;padding:0;border:1px solid #dce7f7;border-radius:11px;background:#fff;color:#526b94;box-shadow:0 2px 7px rgba(20,55,110,.07)}",
        "#dashboard #gamesTopupPage .sag-region-refresh .sag-refresh-icon,#dashboard #gamesTopupPage .sag-detail-refresh .sag-refresh-icon{display:block;width:19px;height:19px;fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round}",
        "#dashboard #gamesTopupPage .sag-region-refresh:active,#dashboard #gamesTopupPage .sag-detail-refresh:active{background:#edf4ff;border-color:#c7d9f5}",
        "#dashboard #gamesTopupPage .sag-region-refresh:disabled,#dashboard #gamesTopupPage .sag-detail-refresh:disabled{opacity:.55;cursor:wait}",
        "#dashboard #gamesTopupPage .sag-region-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:16px}",
        "#dashboard #gamesTopupPage .sag-region-choice{display:flex;flex-direction:column;align-items:stretch;gap:10px;min-width:0;padding:12px;border:1px solid #e5e7eb;border-radius:12px;background:#fff;color:#111827;box-shadow:none;text-align:left;cursor:pointer;font:inherit}",
        "#dashboard #gamesTopupPage .sag-region-art{display:grid;place-items:center;width:100%;aspect-ratio:1/1;overflow:hidden;border-radius:9px;background:#f8f9fa}",
        "#dashboard #gamesTopupPage .sag-region-art img{display:block;width:100%;height:100%;object-fit:contain;background:transparent}",
        "#dashboard #gamesTopupPage .sag-region-choice-icon{font-size:34px;color:#9ca3af}",
        "#dashboard #gamesTopupPage .sag-region-label{display:flex;align-items:center;gap:7px;min-width:0;white-space:normal;overflow-wrap:anywhere;color:#111827;font-size:13px;font-weight:550;line-height:1.35}",
        "#dashboard #gamesTopupPage .sag-region-flag{display:inline-grid;place-items:center;flex:0 0 21px;width:21px;height:15px;overflow:hidden;border-radius:3px;font-size:17px;line-height:1}",
        "#dashboard #gamesTopupPage .sag-region-label strong{flex:0 0 auto;font-size:13px;font-weight:750;color:#111827}",
        "#dashboard #gamesTopupPage .sag-region-name{min-width:0;overflow-wrap:anywhere}",
        "#dashboard #gamesTopupPage .sag-region-choice[hidden]{display:none}",

        "#dashboard #gamesTopupPage .sag-denom-backbar{display:flex;align-items:center;justify-content:space-between;gap:10px;margin:1px 0 12px}",
        "#dashboard #gamesTopupPage .sag-denom-back{display:inline-flex;align-items:center;justify-content:center;gap:9px;min-height:42px;padding:0 14px;border:1px solid #dce7f7;border-radius:13px;background:linear-gradient(180deg,#fff 0%,#f6f9ff 100%);color:#17366d;font:700 13px/1 system-ui,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;cursor:pointer;box-shadow:0 2px 7px rgba(20,55,110,.07)}",
        "#dashboard #gamesTopupPage .sag-denom-back:active{transform:translateY(1px);background:#edf4ff;border-color:#c7d9f5}",
        "#dashboard #gamesTopupPage .sag-denom-back:focus-visible{outline:3px solid rgba(23,104,245,.2);outline-offset:2px}",
        "#dashboard #gamesTopupPage .sag-denom-back-icon{display:grid;place-items:center;width:23px;height:23px;flex:0 0 23px;border-radius:8px;background:#eaf2ff;color:#1768f5;font-size:22px;font-weight:500;line-height:1}",
        "#dashboard #gamesTopupPage .sag-denom-context{display:flex;align-items:center;gap:11px;margin:0 0 16px}",
        "#dashboard #gamesTopupPage .sag-denom-context-copy{min-width:0}",
        "#dashboard #gamesTopupPage .sag-denom-context-copy h2{margin:0 0 3px;color:#111827;font-size:18px;line-height:1.25;font-weight:700}",
        "#dashboard #gamesTopupPage .sag-denom-context-copy p{margin:0;color:#6b7280;font-size:12px}",
        "#dashboard #gamesTopupPage .sag-denom-card,#dashboard #gamesTopupPage .sag-order-card{width:100%;max-width:100%;min-width:0;box-sizing:border-box;padding:14px;border:1px solid #e5e7eb;border-radius:14px;background:#fff;box-shadow:none}",
        "#dashboard #gamesTopupPage .sag-denom-card{margin-bottom:14px}",
        "#dashboard #gamesTopupPage .sag-denom-card-head{display:flex;justify-content:space-between;gap:10px;margin:0 1px 10px;color:#6b7280;font-size:11px;font-weight:700;letter-spacing:.06em}",
        "#dashboard #gamesTopupPage .sag-denom-search-wrap{position:relative;display:block;margin-bottom:9px}",
        "#dashboard #gamesTopupPage .sag-denom-search-wrap>span{position:absolute;left:12px;top:50%;transform:translateY(-50%);color:#9ca3af;font-size:21px;pointer-events:none}",
        "#dashboard #gamesTopupPage .sag-denom-search-wrap input{box-sizing:border-box;width:100%;height:42px;padding:0 12px 0 38px;border:1px solid #e5e7eb;border-radius:9px;background:#fff;color:#111827;font-size:13px;outline:none}",
        "#dashboard #gamesTopupPage .sag-denom-list{max-height:330px;overflow-y:auto;overscroll-behavior:contain}",
        "#dashboard #gamesTopupPage .sag-denom-row{display:flex;align-items:center;justify-content:space-between;gap:10px;width:100%;padding:11px 10px;border:0;border-bottom:1px solid #f3f4f6;border-radius:7px;background:#fff;color:#111827;text-align:left;cursor:pointer;font:inherit}",
        "#dashboard #gamesTopupPage .sag-denom-row[hidden]{display:none}",
        "#dashboard #gamesTopupPage .sag-denom-row.is-selected{background:#eef2ff}",
        "#dashboard #gamesTopupPage .sag-denom-row.is-unavailable{background:#fafafa;color:#9ca3af;cursor:not-allowed}",
        "#dashboard #gamesTopupPage .sag-denom-stock{flex:0 0 auto;color:#6b7280;font-size:9px;font-weight:650;white-space:nowrap}",
        "#dashboard #gamesTopupPage .sag-denom-stock.is-unavailable{color:#b42318}",
        "#dashboard #gamesTopupPage .sag-denom-name{min-width:0;font-size:13px;font-weight:650;overflow-wrap:anywhere}",
        "#dashboard #gamesTopupPage .sag-denom-price{flex:0 0 auto;padding:5px 9px;border-radius:7px;background:#f3f4f6;color:#4b5563;font-size:12px;font-weight:650;font-variant-numeric:tabular-nums}",
        "#dashboard #gamesTopupPage .sag-denom-row.is-selected .sag-denom-price{background:#e0e7ff;color:#5b5ad0}",
        "#dashboard #gamesTopupPage .sag-denom-no-results{padding:14px 5px;color:#6b7280;font-size:12px;text-align:center}",
        "#dashboard #gamesTopupPage .sag-denom-section-label{color:#6b7280;font-size:11px;font-weight:700;letter-spacing:.06em;margin:0 0 8px}",
        "#dashboard #gamesTopupPage .sag-order-notice{padding:12px;border-radius:9px;background:#f3f4f6;color:#4b5563;font-size:12px;line-height:1.5}",
        "#dashboard #gamesTopupPage .sag-topup-requirements{margin-top:14px}",
        "#dashboard #gamesTopupPage .sag-topup-field{display:block;margin:0 0 10px;color:#4b5563;font-size:11px;font-weight:650}",
        "#dashboard #gamesTopupPage .sag-topup-field input{display:block;box-sizing:border-box;width:100%;height:42px;margin-top:6px;padding:0 12px;border:1px solid #e5e7eb;border-radius:9px;background:#fff;color:#111827;font-size:13px;outline:none}",
        "#dashboard #gamesTopupPage .sag-topup-field input:focus{border-color:#a5b4fc;box-shadow:0 0 0 3px rgba(99,102,241,.10)}",
        "#dashboard #gamesTopupPage .sag-quantity-label{margin-top:15px}",
        "#dashboard #gamesTopupPage .sag-quantity-row{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:10px}",
        "#dashboard #gamesTopupPage .sag-quantity-stepper,#dashboard #gamesTopupPage .sag-stock-count{display:flex;align-items:center;justify-content:space-between;min-width:0;min-height:44px;border:1px solid #e5e7eb;border-radius:9px;background:#fff;overflow:hidden}",
        "#dashboard #gamesTopupPage .sag-quantity-stepper button{align-self:stretch;width:38px;flex:0 0 38px;border:0;background:#fff;color:#111827;font-size:20px;cursor:pointer}",
        "#dashboard #gamesTopupPage .sag-quantity-stepper button+strong{flex:1;text-align:center;font-size:14px;color:#111827}",
        "#dashboard #gamesTopupPage .sag-quantity-stepper button:disabled{color:#c4c8d0;cursor:not-allowed}",
        "#dashboard #gamesTopupPage .sag-quantity-stepper button:first-child{border-right:1px solid #e5e7eb}",
        "#dashboard #gamesTopupPage .sag-quantity-stepper button:last-child{border-left:1px solid #e5e7eb}",
        "#dashboard #gamesTopupPage .sag-stock-count{padding:0 10px;gap:6px;font-size:11px}",
        "#dashboard #gamesTopupPage .sag-stock-count span{color:#6b7280}",
        "#dashboard #gamesTopupPage .sag-stock-count strong{color:#111827;font-size:12px;text-align:right}",
        "#dashboard #gamesTopupPage .sag-order-summary{margin-top:13px}",
        "#dashboard #gamesTopupPage .sag-order-summary-row{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 0;border-bottom:1px solid #f3f4f6;font-size:12px}",
        "#dashboard #gamesTopupPage .sag-order-summary-row>span{display:flex;align-items:center;gap:8px;color:#6b7280}",
        "#dashboard #gamesTopupPage .sag-order-summary-row i{display:grid;place-items:center;width:27px;height:27px;border-radius:7px;background:#f3f4f6;font-style:normal}",
        "#dashboard #gamesTopupPage .sag-order-summary-row strong{color:#111827;font-size:12px;text-align:right;overflow-wrap:anywhere}",
        "#dashboard #gamesTopupPage .sag-order-summary-row.sag-order-total{border-bottom:0;font-weight:700}",
        "#dashboard #gamesTopupPage .sag-order-total>span,#dashboard #gamesTopupPage .sag-order-total strong{color:#111827}",
        "#dashboard #gamesTopupPage .sag-denom-footnote{margin:10px 0 0;color:#9ca3af;font-size:10px;line-height:1.45}",
        "body.dark-mode #dashboard #gamesTopupPage .sag-denom-card,body.dark-mode #dashboard #gamesTopupPage .sag-order-card{background:#fff;border-color:#e5e7eb}",
        "body.dark-mode #dashboard #gamesTopupPage .sag-denom-context-copy h2,body.dark-mode #dashboard #gamesTopupPage .sag-denom-name,body.dark-mode #dashboard #gamesTopupPage .sag-order-summary-row strong{color:#111827}",
        "body.dark-mode #dashboard #gamesTopupPage .sag-denom-search-wrap input,body.dark-mode #dashboard #gamesTopupPage .sag-topup-field input,body.dark-mode #dashboard #gamesTopupPage .sag-quantity-stepper,body.dark-mode #dashboard #gamesTopupPage .sag-stock-count{background:#fff;color:#111827;border-color:#e5e7eb}",
        "@media(max-width:360px){#dashboard #gamesTopupPage .sag-denom-card,#dashboard #gamesTopupPage .sag-order-card{padding:11px}#dashboard #gamesTopupPage .sag-quantity-row{gap:7px}#dashboard #gamesTopupPage .sag-stock-count{padding:0 7px;font-size:10px}}",

        "body.dark-mode #dashboard #gamesTopupPage .sag-page{background:transparent}",
        "body.dark-mode #dashboard #gamesTopupPage .sag-brand-card.sag-gift-brand-card,body.dark-mode #dashboard #gamesTopupPage .sag-region-choice{background:#fff;border-color:#e5e7eb;color:#111827}",
        "body.dark-mode #dashboard #gamesTopupPage .sag-gift-brand-title,body.dark-mode #dashboard #gamesTopupPage .sag-region-label,body.dark-mode #dashboard #gamesTopupPage .sag-region-label strong,body.dark-mode #dashboard #gamesTopupPage .sag-region-context-copy h2{color:#111827}",
        "body.dark-mode #dashboard #gamesTopupPage .sag-region-art,body.dark-mode #dashboard #gamesTopupPage .sag-brand-mark.sag-gift-brand-art{background:#f8f9fa}",
        "@media(max-width:360px){#dashboard #gamesTopupPage .sag-brand-grid,#dashboard #gamesTopupPage .sag-region-grid{gap:10px}#dashboard #gamesTopupPage .sag-brand-card.sag-gift-brand-card,#dashboard #gamesTopupPage .sag-region-choice{padding:9px}#dashboard #gamesTopupPage .sag-gift-brand-title,#dashboard #gamesTopupPage .sag-region-label{font-size:12px}}",

        "body.dark-mode #dashboard #giftCardsPage .data-topbar h1{color:#111827}",
        "@media(max-width:600px){#dashboard #giftCardsPage .sag-page,#dashboard #gamesTopupPage .sag-page{padding-bottom:100px!important}}",
        "@media(max-width:430px){#dashboard .sag-brand-grid{grid-template-columns:repeat(2,minmax(0,1fr))}#dashboard .sag-brand-card{align-items:flex-start;flex-direction:column;gap:8px}#dashboard .sag-brand-mark{width:58px;height:58px;flex-basis:58px}#dashboard .sag-brand-copy{width:100%}#dashboard .sag-product-grid{grid-template-columns:1fr 1fr}#dashboard .sag-toolbar{gap:6px}#dashboard .sag-refresh{padding:9px;font-size:10px}}",
        "body.dark-mode #dashboard .sag-brand-card,body.dark-mode #dashboard .sag-line-card,body.dark-mode #dashboard .sag-product-card{background:#10213a;border-color:#273b59}",
        "body.dark-mode #dashboard .sag-brand-copy h3,body.dark-mode #dashboard .sag-line-heading h3,body.dark-mode #dashboard .sag-details-head h2,body.dark-mode #dashboard .sag-product-card h4{color:#e5edfc}",
        "body.dark-mode #dashboard .sag-brand-mark,body.dark-mode #dashboard .sag-brand-image,body.dark-mode #dashboard .sag-empty,body.dark-mode #dashboard .sag-loading,body.dark-mode #dashboard .sag-catalogue-foot{background:#0d1c30;color:#a8b7cc;border-color:#273b59}",
        "body.dark-mode #dashboard .sag-search{background:#0f2036;color:#e5edfc;border-color:#30445f}",

        "body.dark-mode #dashboard .sag-product-card.unavailable{background:#142238}body.dark-mode #dashboard .sag-product-card.unknown{background:#2a2618}"
      ].join("\n");
      document.head.appendChild(style);
    }
  }

  function bindEvents() {
    var gamesSearch = document.getElementById("sagGamesSearch");
    var giftSearch = document.getElementById("sagGiftSearch");
    var gamesRefresh = document.getElementById("sagGamesRefresh");
    var giftRefresh = document.getElementById("sagGiftRefresh");

    if (gamesSearch) gamesSearch.addEventListener("input", function () { renderBrandCards("gamesTopup"); });
    if (giftSearch) giftSearch.addEventListener("input", function () { renderBrandCards("giftCards"); });
    if (gamesRefresh) gamesRefresh.addEventListener("click", function () { refreshActiveCatalogue("gamesTopup"); });
    if (giftRefresh) giftRefresh.addEventListener("click", function () { refreshActiveCatalogue("giftCards"); });

    document.addEventListener("click", function (event) {
      var catalogueRefreshButton = event.target.closest("[data-sag-refresh-catalogue]");
      if (catalogueRefreshButton) {
        if (catalogueRefreshButton.disabled) return;
        catalogueRefreshButton.disabled = true;
        refreshActiveCatalogue(catalogueRefreshButton.getAttribute("data-sag-refresh-catalogue") || "gamesTopup")
          .finally(function () {
            if (catalogueRefreshButton.isConnected) catalogueRefreshButton.disabled = false;
          });
        return;
      }
      var pageBackButton = event.target.closest("[data-sag-page-back]");
      if (pageBackButton) {
        var backService = pageBackButton.getAttribute("data-sag-page-back");
        var destination = cataloguePageOrigin[backService] || "home";
        if (typeof window.showDashPage === "function") {
          window.showDashPage(destination, destination === "home" ? document.querySelector(".nav-item") : null);
        }
        return;
      }
      var openButton = event.target.closest("[data-sag-open]");
      if (openButton) {
        openGameDetails(openButton.getAttribute("data-sag-open"), openButton.getAttribute("data-game-id"));
        return;
      }
      var regionButton = event.target.closest("[data-sag-region]");
      if (regionButton) {
        var regionMode = regionButton.getAttribute("data-sag-region-mode") || "giftCards";
        if (regionMode === "gamesTopup") {
          openTopupRegion(regionButton.getAttribute("data-sag-brand"), regionButton.getAttribute("data-sag-region"));
        } else {
          openGiftRegion(regionButton.getAttribute("data-sag-brand"), regionButton.getAttribute("data-sag-region"));
        }
        return;
      }
      var backButton = event.target.closest("[data-sag-back]");
      if (backButton) {
        var mode = backButton.getAttribute("data-sag-back");
        var parts = getPageParts(mode);
        if ((mode === "giftCards" || mode === "gamesTopup") && selectedDetails[mode] && String(selectedDetails[mode]).indexOf("::") !== -1) {
          selectedDetails[mode] = selectedDetails[mode].split("::")[0];
          var selectedBrand = catalogueCache && catalogueCache.games.find(function (item) {
            return String(item.gameID) === selectedDetails[mode];
          });
          if (selectedBrand) openGameDetails(mode, selectedBrand.gameID);
          return;
        }
        if (parts.details) parts.details.hidden = true;
        if (parts.list) parts.list.hidden = false;

        if (parts.search) parts.search.closest(".sag-search-wrap").hidden = false;
        if (mode === "gamesTopup") {
          var gamesSearchField = document.getElementById("sagGamesSearch");
          var gamesToolbar = gamesSearchField && gamesSearchField.closest(".sag-toolbar");
          if (gamesToolbar) {
            gamesToolbar.hidden = false;
            gamesToolbar.style.removeProperty("display");
            gamesToolbar.removeAttribute("aria-hidden");
          }
        }
        selectedDetails[mode] = null;
      }
    });

    var originalOpenServicePage = window.openServicePage;
    if (typeof originalOpenServicePage === "function" && !originalOpenServicePage.__sagWrapped) {
      var wrappedOpenServicePage = function (service) {
        var serviceName = String(service || "");
        if (serviceName === "gamesTopup" || serviceName === "giftCards") {
          var activePage = document.querySelector("#dashboard .page.active");
          var activeId = activePage ? activePage.id : "home";
          if (activeId !== serviceName + "Page") cataloguePageOrigin[serviceName] = activeId || "home";
        }
        originalOpenServicePage.apply(this, arguments);
        var targetPage = document.getElementById(serviceName + "Page");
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
    startAutomaticCatalogueRefresh();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();