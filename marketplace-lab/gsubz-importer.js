(function () {
  "use strict";
  const $ = id => document.getElementById(id);
  const money = value => new Intl.NumberFormat("en-NG", { style: "currency", currency: "NGN", maximumFractionDigits: 2 }).format(Number(value) || 0);
  const esc = value => String(value == null ? "" : value).replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  let page = 1;
  let hasMore = false;
  let scopeCache = "trending";
  let queryCache = "";
  let selectedProduct = null;
  let latestSearch = null;

  async function request(url, options) {
    const response = await fetch(url, options || {});
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.error || "GSubz catalogue request failed.");
    return result;
  }
  function status(message, type) {
    const node = $("gsubzStatus");
    if (!node) return;
    node.textContent = message;
    node.className = "status" + (type ? " " + type : "");
  }
  function reviewStatus(message, type) {
    const node = $("gsubzReviewStatus");
    if (!node) return;
    node.textContent = message;
    node.className = "status" + (type ? " " + type : "");
  }
  function updatePageButtons() {
    $("gsubzPrevPage").disabled = page <= 1;
    $("gsubzNextPage").disabled = !hasMore;
  }
  function productImage(item) {
    return String(item && (item.image || item.image_url) || "");
  }
  function renderResults(data) {
    const items = Array.isArray(data.items) ? data.items : [];
    $("gsubzResultCount").textContent = (data.count == null ? items.length : data.count) + " products" + (data.cached ? " · cached" : "");
    $("gsubzResults").innerHTML = items.length ? items.map(item => {
      const id = String(item.id || "");
      const image = productImage(item);
      const price = Number(item.priceNgn);
      return '<article class="gsubz-product-row"><img src="' + esc(image) + '" alt="" loading="lazy"><div><b>' + esc(item.fullTitle || item.title || "GSubz product") + '</b><small>' + esc(id) + ' · ' + (price > 0 ? esc(money(price)) : "Price not listed") + ' · Sold: ' + esc(item.sold == null ? 0 : item.sold) + '</small><div class="actions"><button type="button" class="secondary" data-gsubz-details="' + esc(id) + '">View full details</button></div></div></article>';
    }).join("") : '<div class="empty">No products found for this search.</div>';
    $("gsubzResults").querySelectorAll("[data-gsubz-details]").forEach(button => {
      button.addEventListener("click", () => openDetails(button.dataset.gsubzDetails));
    });
    hasMore = data.hasMore === true;
    updatePageButtons();
  }
  async function searchProducts(nextPage) {
    const selectedScope = $("gsubzScope").value;
    const query = $("gsubzQuery").value.trim();
    if (selectedScope === "market" && !query) {
      status("Enter a keyword before searching the full GSubz marketplace.", "error");
      return;
    }
    if (selectedScope === "market" && !window.confirm("GSubz charges ₦2 for this full-market search if it returns products. Cached results will not be charged again. Continue?")) return;
    if (selectedScope === "trending" && query) {
      status("Trending search does not filter by keyword. Choose Official Store or Full marketplace to search for a named product.", "error");
      return;
    }
    page = Number(nextPage) || 1;
    scopeCache = selectedScope;
    queryCache = query;
    const button = $("gsubzSearchButton");
    button.disabled = true;
    button.textContent = "Searching…";
    status("Loading GSubz catalogue. Paid searches are only sent after your confirmation.");
    try {
      const params = new URLSearchParams({ action: "search", scope: selectedScope, page: String(page) });
      if (query) params.set("q", query);
      if (selectedScope === "market") params.set("allow_paid", "1");
      const data = await request("/api/marketplace/gsubz?" + params.toString());
      latestSearch = data;
      renderResults(data);
      const paid = Number(data.amountPaid) || 0;
      const synced = await request("/api/marketplace/gsubz", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "sync_cached" })
      });
      status((data.cached ? "Loaded saved catalogue results; no repeat API search charge." : "GSubz search completed.") +
        (paid > 0 ? " GSubz charged " + money(paid) + "." : " No search charge reported.") +
        " " + Number(synced.published_count || 0) + " new product(s) published automatically from saved catalogue results. Page " + page + ".", "ok");
    } catch (error) {
      $("gsubzResults").innerHTML = '<div class="empty">' + esc(error.message) + '</div>';
      $("gsubzResultCount").textContent = "";
      hasMore = false;
      updatePageButtons();
      status(error.message, "error");
    } finally {
      button.disabled = false;
      button.textContent = "Search products";
    }
  }
  function flattenCategories(list, parent) {
    const rows = [];
    (Array.isArray(list) ? list : []).forEach(item => {
      if (!item || typeof item !== "object") return;
      const name = String(item.name || item.displayName || "").trim();
      const path = parent ? parent + " / " + name : name;
      if (name) rows.push({ name, path, image: item.image || "" });
      rows.push(...flattenCategories(item.children, path));
    });
    return rows;
  }
  async function loadCategories() {
    const button = $("gsubzCategoriesButton");
    button.disabled = true;
    button.textContent = "Loading…";
    try {
      const data = await request("/api/marketplace/gsubz?action=categories");
      const rows = flattenCategories(data.categories, "");
      $("gsubzCategories").innerHTML = rows.slice(0, 30).map(row =>
        '<button type="button" class="category-chip" data-gsubz-category="' + esc(row.path) + '">' + esc(row.name) + '</button>'
      ).join("") || '<small class="hint">No GSubz categories were returned.</small>';
      $("gsubzCategories").querySelectorAll("[data-gsubz-category]").forEach(button => {
        button.addEventListener("click", () => {
          $("gsubzScope").value = "market";
          $("gsubzQuery").value = button.dataset.gsubzCategory.split(" / ").pop();
          searchProducts(1);
        });
      });
      status("GSubz categories loaded. Category selection uses a ₦2 market search when you search products.", "ok");
    } catch (error) {
      status(error.message, "error");
    } finally {
      button.disabled = false;
      button.textContent = "Load categories";
    }
  }
  function renderMedia(product) {
    const media = Array.isArray(product.media) ? product.media : [];
    const visual = media.map(item => {
      if (!item || !item.url) return "";
      if (item.type === "image") return '<img src="' + esc(item.url) + '" alt="" loading="lazy">';
      if (item.type === "video") return '<video src="' + esc(item.url) + '" controls playsinline preload="metadata"></video>';
      if (item.type === "youtube" && item.videoId) return '<a class="secondary" href="https://www.youtube.com/watch?v=' + encodeURIComponent(item.videoId) + '" target="_blank" rel="noopener">Open product video on YouTube</a>';
      return "";
    }).join("");
    const skuImages = (Array.isArray(product.skus) ? product.skus : []).map(sku => {
      if (!sku || !sku.image) return "";
      return '<img src="' + esc(sku.image) + '" alt="' + esc(sku.label || "Variation photo") + '" loading="lazy">';
    }).join("");
    $("gsubzReviewMedia").innerHTML = visual + skuImages || '<small class="hint">No product media was supplied.</small>';
  }
  function updatePricePreview() {
    if (!selectedProduct) return;
    const markup = Math.max(0, Math.min(500, Number($("gsubzMarkup").value) || 0));
    const multiplier = 1 + markup / 100;
    const skus = Array.isArray(selectedProduct.skus) ? selectedProduct.skus : [];
    const prices = skus.map(sku => Number(sku && sku.priceNgn)).filter(value => Number.isFinite(value) && value > 0);
    const base = Number(selectedProduct.minPriceNgn) > 0 ? Number(selectedProduct.minPriceNgn) : (prices.length ? Math.min(...prices) : 0);
    const selling = base > 0 ? Math.round(base * multiplier * 100) / 100 : 0;
    $("gsubzSellingPrice").textContent = selling > 0 ? money(selling) : "Price not supplied";
    $("gsubzTierPricePreview").textContent = "Supplier reference: " + (base > 0 ? money(base) : "not supplied") + " · Sparkle adjustment: " + markup + "%";
    $("gsubzVariantPreview").innerHTML = skus.length ? skus.slice(0, 100).map(sku => {
      const supplier = Number(sku.priceNgn);
      const customer = supplier > 0 ? money(Math.round(supplier * multiplier * 100) / 100) : "Price not supplied";
      return '<div class="gsubz-sku"><strong>' + esc(sku.label || "Product variation") + '</strong><small>Customer price: ' + esc(customer) + ' · Stock: ' + esc(sku.stock == null ? "Not supplied" : sku.stock) + '</small><small>Supplier reference: ' + (supplier > 0 ? esc(money(supplier)) : "Not supplied") + ' · Weight: ' + (Number(sku.weightKg) > 0 ? esc(sku.weightKg) + " kg" : "Not supplied") + '</small></div>';
    }).join("") : '<div class="empty">GSubz did not return SKU variations for this product.</div>';
    const tiers = Array.isArray(selectedProduct.priceTiers) ? selectedProduct.priceTiers : [];
    $("gsubzTierPreview").innerHTML = tiers.length ? tiers.map(tier => {
      const supplier = Number(tier.priceNgn);
      const customer = supplier > 0 ? money(Math.round(supplier * multiplier * 100) / 100) : "—";
      return '<div class="detailcell"><small>Minimum quantity ' + esc(tier.minQty || "—") + '</small><b>' + esc(customer) + '</b><small>GSubz reference: ' + (supplier > 0 ? esc(money(supplier)) : "—") + '</small></div>';
    }).join("") : '<small class="hint">No quantity price tiers returned.</small>';
  }
  function openReview(product) {
    selectedProduct = product;
    const id = String(product.id || "");
    $("gsubzReviewId").textContent = id;
    $("gsubzReviewTitle").value = product.fullTitle || product.title || "";
    $("gsubzReviewDescription").value = product.description || "";
    $("gsubzReviewCategory").value = $("gsubzQuery").value.trim() || "Other";
    $("gsubzPackageWeight").value = "";
    $("gsubzPackageLength").value = "";
    $("gsubzPackageWidth").value = "";
    $("gsubzPackageHeight").value = "";
    $("gsubzWeightConfirmed").checked = false;
    $("gsubzQualityChecked").checked = false;
    $("gsubzQualityNotes").value = "";
    renderMedia(product);
    const specs = product.specs && typeof product.specs === "object" ? Object.entries(product.specs) : [];
    $("gsubzSpecsPreview").innerHTML = specs.length ? specs.map(([key, value]) =>
      '<div class="detailcell"><small>' + esc(key) + '</small><b>' + esc(value) + '</b></div>'
    ).join("") : '<small class="hint">No specification fields were returned.</small>';
    updatePricePreview();
    $("gsubzReviewPanel").hidden = false;
    $("gsubzReviewPanel").scrollIntoView({ behavior: "smooth", block: "start" });
    reviewStatus("Full product details loaded. GSubz shipping and fulfilment are not connected; TheSparkle will arrange procurement and delivery separately.", "ok");
  }
  async function openDetails(id) {
    if (!id) return;
    if (!String(id).startsWith("g") && !window.confirm("GSubz charges ₦2 for non-Official product details when the item is not already cached. If this item is cached there is no repeat charge. Continue?")) return;
    status("Loading complete product details for " + id + "…");
    try {
      const params = new URLSearchParams({ action: "details", id });
      if (!String(id).startsWith("g")) params.set("allow_paid", "1");
      const data = await request("/api/marketplace/gsubz?" + params.toString());
      if (!data.product) throw new Error("No full product details were returned.");
      openReview(data.product);
      status((data.cached ? "Loaded cached product details; no repeat charge." : "Full product details loaded.") + (Number(data.amountPaid) > 0 ? " GSubz charged " + money(data.amountPaid) + "." : ""), "ok");
    } catch (error) {
      status(error.message, "error");
    }
  }
  async function importProduct(publish) {
    if (!selectedProduct) return;
    const button = publish ? $("gsubzPublishButton") : $("gsubzImportDraftButton");
    const markup = Number($("gsubzMarkup").value) || 0;
    button.disabled = true;
    const original = button.textContent;
    button.textContent = publish ? "Publishing…" : "Importing…";
    reviewStatus(publish ? "Publishing product to the Marketplace catalogue…" : "Saving product details to the Marketplace catalogue…");
    try {
      const body = {
        action: "import",
        id: selectedProduct.id,
        title: $("gsubzReviewTitle").value.trim(),
        description: $("gsubzReviewDescription").value,
        category: $("gsubzReviewCategory").value.trim() || "Other",
        markup_percent: markup,
        publish: !!publish,
        package_weight_kg: $("gsubzPackageWeight").value || null,
        package_length_cm: $("gsubzPackageLength").value || null,
        package_width_cm: $("gsubzPackageWidth").value || null,
        package_height_cm: $("gsubzPackageHeight").value || null,
        package_weight_confirmed: $("gsubzWeightConfirmed").checked,
        package_weight_confirmation_note: $("gsubzWeightConfirmed").checked ? "Packed weight checked by TheSparkle admin for its own fulfilment." : "",
        quality_checked: $("gsubzQualityChecked").checked,
        product_quality_notes: $("gsubzQualityNotes").value.trim()
      };
      const result = await request("/api/marketplace/gsubz", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
      });
      const product = result.product || {};
      reviewStatus("Product imported successfully as " + result.imported_as + ". The GSubz supplier price, all returned SKU variations, media, specifications and Naira price tiers have been saved. " + (publish ? "It is published in the Marketplace. Shipping quotes remain unavailable until packed weight and carton dimensions are confirmed." : "It is private until you publish it."), "ok");
      status("Imported " + (product.title || selectedProduct.title) + " into the existing Marketplace.", "ok");
      if (publish && result.share_path) {
        const url = new URL(result.share_path, location.origin).href;
        reviewStatus("Published successfully. Product page: " + url, "ok");
      }
    } catch (error) {
      reviewStatus(error.message, "error");
    } finally {
      button.disabled = false;
      button.textContent = original;
    }
  }

  $("gsubzSearchButton").addEventListener("click", () => searchProducts(1));
  $("gsubzQuery").addEventListener("keydown", event => { if (event.key === "Enter") { event.preventDefault(); searchProducts(1); } });
  $("gsubzPrevPage").addEventListener("click", () => { if (page > 1) searchProducts(page - 1); });
  $("gsubzNextPage").addEventListener("click", () => { if (hasMore) searchProducts(page + 1); });
  $("gsubzCategoriesButton").addEventListener("click", loadCategories);
  $("gsubzMarkup").addEventListener("input", updatePricePreview);
  $("gsubzImportDraftButton").addEventListener("click", () => importProduct(false));
  $("gsubzPublishButton").addEventListener("click", () => importProduct(true));
  $("gsubzCloseReview").addEventListener("click", () => { $("gsubzReviewPanel").hidden = true; selectedProduct = null; });

  // On opening the protected importer, exhaust the FREE GSubz feeds only.
  // Trending and Official Store requests are free; this deliberately never
  // calls the paid Full Marketplace search or paid product-detail endpoint.
  async function harvestFreeCatalogues() {
    const scopes = ["trending", "official"];
    let pagesFetched = 0;
    let pagesWithItems = 0;
    const feedErrors = [];
    for (const scope of scopes) {
      for (let currentPage = 1; currentPage <= 80; currentPage++) {
        try {
          const params = new URLSearchParams({
            action: "search",
            scope,
            page: String(currentPage)
          });
          const data = await request("/api/marketplace/gsubz?" + params.toString());
          pagesFetched++;
          const items = Array.isArray(data.items) ? data.items : [];
          if (items.length) pagesWithItems++;
          if (!items.length) break;
          if (data.hasMore !== true) break;
        } catch (error) {
          feedErrors.push(scope + " page " + currentPage + ": " + error.message);
          break;
        }
      }
    }
    const synced = await request("/api/marketplace/gsubz", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "sync_cached" })
    });
    const added = Number(synced.published_count || 0);
    const already = Number(synced.already_published_count || 0);
    const skipped = Number(synced.skipped_count || 0);
    const summary = pagesFetched + " free catalogue page(s) checked (" +
      pagesWithItems + " contained products). " + added +
      " newly published; " + already + " already published.";
    if (feedErrors.length) {
      status(summary + " Some free pages could not be loaded: " + feedErrors.join(" | ") +
        ". No paid GSubz requests were made.", "error");
    } else {
      status(summary + (skipped ? " " + skipped + " incomplete listing(s) skipped." : "") +
        " No paid GSubz requests were made. Shipping quotes remain unavailable until packed weight and dimensions are confirmed.", "ok");
    }
  }

  harvestFreeCatalogues().catch(error => {
    status("Free GSubz catalogue sync could not complete: " + error.message +
      ". No paid GSubz requests were made.", "error");
  });
})();