const crypto = require("crypto");

const API_BASE = "https://api.gsubz.com";

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
function adminPreviewEnabled() {
  return process.env.VERCEL_ENV === "preview";
}
function adminAuthorized(req) {
  const expected = process.env.MARKETPLACE_CATALOG_ADMIN_TOKEN;
  const supplied = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  return !!expected && (adminPreviewEnabled() || safeEqual(supplied, expected));
}
function config() {
  const url = process.env.MARKETPLACE_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.MARKETPLACE_SUPABASE_SERVICE_ROLE_KEY || process.env.MARKETPLACE_SUPABASE_ANON_KEY;
  if (!url || !key) throw new Error("Marketplace database is not configured.");
  return { url: url.replace(/\/$/, ""), key };
}
async function db(path, method, body, token) {
  const c = config();
  const headers = {
    apikey: c.key,
    Authorization: "Bearer " + c.key,
    "Content-Type": "application/json",
    "Accept-Profile": "marketplace",
    "Content-Profile": "marketplace",
    Prefer: method === "POST" ? "resolution=merge-duplicates,return=representation" : "return=representation"
  };
  if (token) headers["x-marketplace-admin-token"] = token;
  const response = await fetch(c.url + "/rest/v1/" + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000)
  });
  const raw = await response.text();
  if (!response.ok) {
    let detail = "";
    try { detail = JSON.parse(raw).message || JSON.parse(raw).details || ""; } catch (_) {}
    throw new Error("Marketplace database request failed (" + response.status + ")" + (detail ? ": " + detail : "."));
  }
  return raw ? JSON.parse(raw) : null;
}
function sparkleProxyConfig() {
  const url = String(process.env.SPARKLE_SUPABASE_URL || "https://dcuvhtpqwyljsudzirxg.supabase.co").replace(/\/$/, "");
  const key = String(process.env.SPARKLE_SUPABASE_ANON_KEY || "").trim();
  if (!key) throw new Error("The protected Sparkle catalogue connection is not configured for this preview.");
  return { url, key };
}
async function upstream(path) {
  const c = sparkleProxyConfig();
  const endpoint = new URL(c.url + "/functions/v1/gsubz-store-catalog");
  endpoint.searchParams.set("path", path);
  const response = await fetch(endpoint.toString(), {
    method: "GET",
    headers: { apikey: c.key, Authorization: "Bearer " + c.key, Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(30000)
  });
  const raw = await response.text();
  let data;
  try { data = raw ? JSON.parse(raw) : {}; } catch (_) { throw new Error("Sparkle could not read the GSubz catalogue response."); }
  if (!response.ok || (data && data.status && String(data.status).toLowerCase() === "failed")) {
    const message = data.description || data.api_response || data.message || data.error || "GSubz product request failed.";
    const error = new Error("GSubz: " + String(message).slice(0, 220));
    error.statusCode = response.status;
    throw error;
  }
  return data;
}
function safeJson(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function slugify(value) {
  return String(value || "").normalize("NFKD").toLowerCase()
    .replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 70);
}
function numberOrNull(value) {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
function safeMediaUrl(value) {
  try {
    const u = new URL(String(value || "").trim());
    if (u.protocol !== "https:" || !u.hostname || u.username || u.password) return "";
    return u.href;
  } catch (_) { return ""; }
}
function attributesFromLabel(value) {
  const label = String(value || "").trim();
  if (!label) return [{ name: "Product variation", value: "Default" }];
  const named = label.split(/[;,]\s*/).map(part => {
    const match = part.match(/^([^:：]{1,50})[:：]\s*(.+)$/);
    return match ? { name: match[1].trim(), value: match[2].trim() } : null;
  }).filter(Boolean);
  if (named.length) return named;
  return [{ name: "Product variation", value: label }];
}
function formatDescription(product, specs) {
  const lines = [];
  const description = String(product.description || "").trim();
  if (description) lines.push(description);
  const entries = Object.entries(specs);
  if (entries.length) {
    if (lines.length) lines.push("");
    lines.push("Specifications:");
    entries.forEach(([key, value]) => {
      if (value !== null && value !== undefined && String(value).trim()) {
        lines.push(String(key) + ": " + String(value));
      }
    });
  }
  return lines.join("\n").slice(0, 20000);
}
async function getCachedSearch(cacheKey, token) {
  const rows = await db("gsubz_search_cache?select=response,amount_paid,call_id,cached_at&cache_key=eq." + encodeURIComponent(cacheKey) + "&limit=1", "GET", null, token);
  return rows && rows[0] ? rows[0] : null;
}
async function cacheSearch(cacheKey, scope, page, q, response, token) {
  await db("gsubz_search_cache?on_conflict=cache_key", "POST", {
    cache_key: cacheKey,
    scope,
    page,
    query_text: q || null,
    response,
    call_id: response.callID == null ? null : String(response.callID),
    amount_paid: numberOrNull(response.amountPaid) || 0,
    cached_at: new Date().toISOString()
  }, token);
}
async function getProductCache(id, token) {
  const rows = await db("gsubz_product_cache?select=product_data,amount_paid,call_id,fetched_at&product_id=eq." + encodeURIComponent(id) + "&limit=1", "GET", null, token);
  return rows && rows[0] ? rows[0] : null;
}
async function cacheProduct(id, response, token) {
  const product = safeJson(response.product);
  await db("gsubz_product_cache?on_conflict=product_id", "POST", {
    product_id: id,
    product_data: product,
    call_id: response.callID == null ? null : String(response.callID),
    amount_paid: numberOrNull(response.amountPaid) || 0,
    fetched_at: new Date().toISOString()
  }, token);
  return product;
}
async function listCategories(token, refresh) {
  if (!refresh) {
    const cached = await db("gsubz_categories_cache?select=response,fetched_at&id=eq.1&limit=1", "GET", null, token);
    if (cached && cached[0]) return { data: cached[0].response, cached: true, fetched_at: cached[0].fetched_at };
  }
  const response = await upstream("/api/store/categories/");
  await db("gsubz_categories_cache?on_conflict=id", "POST", {
    id: 1, response, fetched_at: new Date().toISOString()
  }, token);
  return { data: response, cached: false, fetched_at: new Date().toISOString() };
}
async function searchProducts(query, token) {
  const scope = String(query.scope || "trending").toLowerCase();
  const page = Math.max(1, Math.min(80, Number(query.page) || 1));
  const q = String(query.q || "").trim().slice(0, 100);
  if (!["trending", "official", "market"].includes(scope)) throw new Error("Choose a valid GSubz catalogue search.");
  if (scope === "market" && !q) throw new Error("Enter a keyword to search the full GSubz marketplace.");
  const params = new URLSearchParams();
  params.set("scope", scope);
  params.set("page", String(page));
  if (scope === "market" || (scope === "official" && q)) params.set("q", q);
  if (query.brand) params.set("brand", String(query.brand).slice(0, 80));
  if (query.sort) params.set("sort", String(query.sort).slice(0, 40));
  if (query.start_price) params.set("start_price", String(query.start_price));
  if (query.end_price) params.set("end_price", String(query.end_price));
  if (query.moq) params.set("moq", String(query.moq));
  if (query.new_arrival === "true") params.set("new_arrival", "true");
  const keyPayload = { scope, page, q, brand: query.brand || "", sort: query.sort || "", start_price: query.start_price || "", end_price: query.end_price || "", moq: query.moq || "", new_arrival: query.new_arrival || "" };
  const cacheKey = crypto.createHash("sha256").update(JSON.stringify(keyPayload)).digest("hex");
  const cached = await getCachedSearch(cacheKey, token);
  if (cached) return { ...cached.response, cached: true, cached_at: cached.cached_at, cache_key: cacheKey };
  const paid = scope === "market";
  if (paid && query.allow_paid !== "1") {
    const error = new Error("This full-market search costs ₦2 when it returns products. Confirm the charge to continue.");
    error.statusCode = 402;
    throw error;
  }
  const response = await upstream("/api/store/search/?" + params.toString());
  await cacheSearch(cacheKey, scope, page, q, response, token);
  return { ...response, cached: false, cache_key: cacheKey };
}
async function getProductDetails(id, query, token) {
  const productId = String(id || "").trim();
  if (!/^[a-zA-Z0-9_-]{3,100}$/.test(productId)) throw new Error("Choose a valid GSubz product.");
  const cached = await getProductCache(productId, token);
  if (cached && query.refresh !== "1") return { code: 200, status: "successful", product: cached.product_data, cached: true, amountPaid: 0, fetched_at: cached.fetched_at };
  const paid = !productId.startsWith("g");
  if (paid && query.allow_paid !== "1") {
    const error = new Error("This product detail lookup costs ₦2 (official-store products beginning with “g” are free). Confirm the charge to continue.");
    error.statusCode = 402;
    throw error;
  }
  const response = await upstream("/api/store/product/?" + new URLSearchParams({ id: productId }).toString());
  if (!response.product || String(response.product.id || "") !== productId) throw new Error("GSubz did not return the requested product details.");
  const product = await cacheProduct(productId, response, token);
  return { ...response, product, cached: false };
}
async function ensureCategory(name, token) {
  const clean = String(name || "Other").trim().slice(0, 120) || "Other";
  const slug = slugify(clean) || "other";
  await db("categories?on_conflict=slug", "POST", {
    slug, name: clean, is_active: true, sort_order: 500
  }, token);
}

function inferGSubzCategory(title) {
  const value = String(title || "").toLowerCase();
  if (/\\b(watch|watches|jewell?ery|necklace|bracelet|earring|ring)\\b/.test(value)) return "Watches & jewellery";
  if (/\\b(baby|infant|newborn|toddler|diaper|nappy|stroller|crib)\\b/.test(value)) return "Baby products";
  if (/\\b(makeup|cosmetic|skin care|skincare|lipstick|perfume|beauty|hair care)\\b/.test(value)) return "Beauty";
  if (/\\b(solar|rechargeable|power bank|portable power|inverter)\\b/.test(value)) return "Solar & rechargeable";
  if (/\\b(washing machine|refrigerator|fridge|freezer|air fryer|microwave|blender|rice cooker|vacuum cleaner|electric kettle)\\b/.test(value)) return "Home appliances";
  if (/\\b(phone case|phone cover|screen protector|charger|charging cable|earphone|earbud|headphone|phone holder|mobile phone accessory)\\b/.test(value)) return "Phone accessories";
  if (/\\b(keyboard|computer mouse|computer bag|laptop stand|monitor|ssd|hard drive|usb hub|webcam|computer accessory)\\b/.test(value)) return "Computer accessories";
  if (/\\b(shirt|t-shirt|dress|jeans|trouser|shorts|sneaker|shoe|clothing|jacket|handbag|backpack|fashion|skirt|hoodie)\\b/.test(value)) return "Fashion";
  if (/\\b(phone|iphone|samsung|tablet|laptop|camera|speaker|television|tv|router|projector|electronic)\\b/.test(value)) return "Electronics";
  return "Other";
}
async function syncCachedProducts(token) {
  const cacheRows = await db("gsubz_search_cache?select=scope,page,response,cached_at&order=cached_at.desc&limit=500", "GET", null, token);
  const byId = new Map();
  let skipped = 0;
  (Array.isArray(cacheRows) ? cacheRows : []).forEach(row => {
    const items = row && row.response && Array.isArray(row.response.items) ? row.response.items : [];
    items.forEach(item => {
      const id = String(item && item.id || "").trim();
      const title = String(item && (item.fullTitle || item.title) || "").trim().slice(0, 240);
      const price = numberOrNull(item && item.priceNgn);
      const image = safeMediaUrl(item && item.image);
      if (!/^[a-zA-Z0-9_-]{3,100}$/.test(id) || !title || /[\\u3400-\\u4dbf\\u4e00-\\u9fff\\uf900-\\ufaff]/.test(title) || !(price > 0) || !image) {
        skipped++;
        return;
      }
      if (!byId.has(id)) byId.set(id, { item, id, title, price: Math.round(price * 100) / 100, image, cachedAt: row.cached_at });
    });
  });
  const entries = Array.from(byId.values());
  if (!entries.length) return { published_count: 0, already_published_count: 0, skipped_count: skipped, cached_products_found: 0 };

  const existingById = new Map();
  for (let i = 0; i < entries.length; i += 100) {
    const ids = entries.slice(i, i + 100).map(entry => entry.id);
    const filter = "in.(" + ids.join(",") + ")";
    const rows = await db("products?select=slug,supplier_product_id,status&source=eq.gsubz&supplier_product_id=" + filter + "&limit=1000", "GET", null, token);
    (Array.isArray(rows) ? rows : []).forEach(row => {
      if (row && row.supplier_product_id) existingById.set(String(row.supplier_product_id), row);
    });
  }

  let alreadyPublished = 0;
  let updatedDrafts = 0;
  const now = new Date().toISOString();
  for (const entry of entries) {
    const existing = existingById.get(entry.id);
    if (!existing) continue;
    if (existing.status === "draft") {
      await db("products?slug=eq." + encodeURIComponent(existing.slug), "PATCH", { status: "published", updated_at: now }, token);
      updatedDrafts++;
    } else {
      alreadyPublished++;
    }
  }

  const newRows = entries.filter(entry => !existingById.has(entry.id)).map(entry => {
    const idPart = entry.id.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(-55);
    const category = inferGSubzCategory(entry.title);
    const skuId = "gsubz-default-" + idPart;
    return {
      slug: "gsubz-" + idPart,
      source: "gsubz",
      supplier_url: null,
      supplier_offer_id: null,
      supplier_product_id: entry.id,
      title: entry.title,
      image_url: entry.image,
      gallery_urls: [],
      video_urls: [],
      description: String(entry.item.description || entry.item.fullTitle || entry.item.title || entry.title).trim().slice(0, 20000),
      category,
      variants: [{
        sku_id: skuId,
        attributes: [{ name: "Product variation", value: "Standard" }],
        price_ngn: entry.price,
        stock: null,
        image_url: entry.image,
        weight_kg: null,
        length_cm: null,
        width_cm: null,
        height_cm: null
      }],
      supplier_shop_name: null,
      minimum_order_quantity: Number.isInteger(Number(entry.item.moq)) && Number(entry.item.moq) > 0 ? Number(entry.item.moq) : null,
      package_weight_kg: null,
      package_length_cm: null,
      package_width_cm: null,
      package_height_cm: null,
      package_weight_source: null,
      package_weight_confirmed: false,
      package_weight_confirmed_at: null,
      package_weight_confirmation_note: null,
      quality_checked: false,
      quality_checked_at: null,
      product_quality_notes: null,
      supplier_quality_data: {},
      supplier_price_rmb: null,
      exchange_rate_ngn_per_rmb: null,
      supplier_price_ngn: entry.price,
      product_price_ngn: entry.price,
      currency: "NGN",
      specifications: {},
      price_tiers: [],
      source_payload: entry.item,
      gsubz_shipping_data: { supplier_listing_free_shipping: entry.item.freeShipping === true },
      status: "published",
      source_checked_at: entry.cachedAt || now,
      last_supplier_sync_at: entry.cachedAt || now
    };
  });

  const categories = [...new Set(newRows.map(row => row.category))];
  for (const category of categories) await ensureCategory(category, token);
  let created = 0;
  for (let i = 0; i < newRows.length; i += 50) {
    const saved = await db("products?on_conflict=slug", "POST", newRows.slice(i, i + 50), token);
    created += Array.isArray(saved) ? saved.length : 0;
  }
  return {
    published_count: created + updatedDrafts,
    newly_published_count: created,
    drafts_published_count: updatedDrafts,
    already_published_count: alreadyPublished,
    skipped_count: skipped,
    cached_products_found: entries.length
  };
}

async function importProduct(body, token) {
  const id = String(body.id || "").trim();
  if (!id) throw new Error("Choose a GSubz product before importing.");
  const cached = await getProductCache(id, token);
  if (!cached || !cached.product_data) {
    const error = new Error("Open the product details first. Details are cached before import to prevent another GSubz charge.");
    error.statusCode = 409;
    throw error;
  }
  const existing = await db("products?select=slug,status&source=eq.gsubz&supplier_product_id=eq." + encodeURIComponent(id) + "&limit=1", "GET", null, token);
  if (existing && existing[0]) {
    const error = new Error("This GSubz product is already imported as " + existing[0].slug + " (" + existing[0].status + ").");
    error.statusCode = 409;
    throw error;
  }
  const source = safeJson(cached.product_data);
  const title = String(body.title || source.fullTitle || source.title || "").trim().slice(0, 240);
  const idPart = id.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(-18);
  if (!title || !idPart) throw new Error("The GSubz product is missing a valid title or product ID.");
  const supplierPrice = numberOrNull(source.minPriceNgn);
  const skus = Array.isArray(source.skus) ? source.skus.slice(0, 100) : [];
  const rawSkuPrices = skus.map(sku => numberOrNull(sku && sku.priceNgn)).filter(value => value !== null && value > 0);
  const baseSupplierPrice = supplierPrice && supplierPrice > 0 ? supplierPrice : (rawSkuPrices.length ? Math.min(...rawSkuPrices) : null);
  if (!(baseSupplierPrice > 0)) throw new Error("GSubz did not return a usable Naira product price. This item was not imported.");
  const markupPercent = numberOrNull(body.markup_percent) || 0;
  if (markupPercent < 0 || markupPercent > 500) throw new Error("Sparkle price adjustment must be between 0% and 500%.");
  const uplift = 1 + (markupPercent / 100);
  const media = Array.isArray(source.media) ? source.media : [];
  const imageUrls = [];
  const videoUrls = [];
  media.forEach(item => {
    if (!item || typeof item !== "object") return;
    const url = safeMediaUrl(item.url);
    if (!url) return;
    if (item.type === "image" && !imageUrls.includes(url)) imageUrls.push(url);
    if (item.type === "video" && !videoUrls.includes(url)) videoUrls.push(url);
  });
  [source.image, source.imageUrl, source.image_url].forEach(value => {
    const url = safeMediaUrl(value);
    if (url && !imageUrls.includes(url)) imageUrls.unshift(url);
  });
  const variants = skus.map((sku, index) => {
    const skuPrice = numberOrNull(sku.priceNgn);
    const image = safeMediaUrl(sku.image);
    return {
      sku_id: String(sku.skuId || "gsubz-sku-" + (index + 1)).slice(0, 120),
      attributes: attributesFromLabel(sku.label),
      price_ngn: skuPrice !== null && skuPrice > 0 ? Math.round(skuPrice * uplift * 100) / 100 : null,
      stock: sku.stock !== null && sku.stock !== undefined && sku.stock !== "" && Number.isInteger(Number(sku.stock)) && Number(sku.stock) >= 0 ? Number(sku.stock) : null,
      image_url: image || null,
      weight_kg: numberOrNull(sku.weightKg),
      length_cm: numberOrNull(sku.lengthCm),
      width_cm: numberOrNull(sku.widthCm),
      height_cm: numberOrNull(sku.heightCm)
    };
  });
  if (!variants.length) {
    variants.push({
      sku_id: "gsubz-default-" + idPart,
      attributes: [{ name: "Product variation", value: "Default" }],
      price_ngn: Math.round(baseSupplierPrice * uplift * 100) / 100,
      stock: null,
      image_url: null,
      weight_kg: null,
      length_cm: null,
      width_cm: null,
      height_cm: null
    });
  }
  const priceTiers = (Array.isArray(source.priceTiers) ? source.priceTiers : []).slice(0, 50).map(tier => {
    const price = numberOrNull(tier.priceNgn);
    return {
      minQty: numberOrNull(tier.minQty),
      price_ngn: price !== null ? Math.round(price * uplift * 100) / 100 : null,
    };
  });
  const specs = safeJson(source.specs);
  const category = String(body.category || "Other").trim().slice(0, 120) || "Other";
  const imageUrl = imageUrls[0] || (variants.find(v => v.image_url) || {}).image_url || null;
  const gallery = imageUrls.filter(url => url !== imageUrl).slice(0, 11);
  const descriptionBase = String(body.description || "").trim()
    ? String(body.description).trim()
    : formatDescription(source, specs);
  const tierDescription = priceTiers
    .filter(tier => Number(tier.minQty) > 0 && Number(tier.price_ngn) > 0)
    .map(tier => "From " + tier.minQty + " unit(s): " + "NGN " + Number(tier.price_ngn).toLocaleString("en-NG", { maximumFractionDigits: 2 }));
  const newline = String.fromCharCode(10);
  const description = (descriptionBase + (tierDescription.length ? newline + newline + "Quantity price tiers:" + newline + tierDescription.join(newline) : "")).slice(0, 20000);
  const publish = body.publish === true;
  const weight = numberOrNull(body.package_weight_kg);
  const qualityNotes = String(body.product_quality_notes || "").trim().slice(0, 5000);
  if (!imageUrl) throw new Error("GSubz did not return a usable product image. This product needs a photo before import.");
  await ensureCategory(category, token);
  const now = new Date().toISOString();
  const slug = "gsubz-" + (slugify(title) || "product") + "-" + idPart;
  const minSellingPrice = variants.filter(v => v.stock == null || v.stock > 0).map(v => Number(v.price_ngn)).filter(v => v > 0);
  const productPrice = minSellingPrice.length ? Math.min(...minSellingPrice) : Math.round(baseSupplierPrice * uplift * 100) / 100;
  const row = {
    slug,
    source: "gsubz",
    supplier_url: null,
    supplier_offer_id: null,
    supplier_product_id: id,
    title,
    image_url: imageUrl,
    gallery_urls: gallery,
    video_urls: videoUrls.slice(0, 3),
    description,
    category,
    variants,
    supplier_shop_name: null,
    minimum_order_quantity: Number.isInteger(Number(source.moq)) && Number(source.moq) > 0 ? Number(source.moq) : null,
    package_weight_kg: weight > 0 ? weight : null,
    package_length_cm: numberOrNull(body.package_length_cm),
    package_width_cm: numberOrNull(body.package_width_cm),
    package_height_cm: numberOrNull(body.package_height_cm),
    package_weight_source: weight > 0 && body.package_weight_confirmed === true ? "Packed weight confirmed by TheSparkle admin" : null,
    package_weight_confirmed: weight > 0 && body.package_weight_confirmed === true,
    package_weight_confirmed_at: weight > 0 && body.package_weight_confirmed === true ? now : null,
    package_weight_confirmation_note: weight > 0 && body.package_weight_confirmed === true ? String(body.package_weight_confirmation_note || "").trim().slice(0, 2000) : null,
    quality_checked: body.quality_checked === true && qualityNotes.length >= 12,
    quality_checked_at: body.quality_checked === true && qualityNotes.length >= 12 ? now : null,
    product_quality_notes: body.quality_checked === true && qualityNotes.length >= 12 ? qualityNotes : null,
    supplier_quality_data: {},
    supplier_price_rmb: null,
    exchange_rate_ngn_per_rmb: null,
    supplier_price_ngn: baseSupplierPrice,
    product_price_ngn: productPrice,
    currency: "NGN",
    specifications: specs,
    price_tiers: priceTiers,
    source_payload: source,
    gsubz_shipping_data: safeJson(source.shipping),
    status: publish ? "published" : "draft",
    source_checked_at: now,
    last_supplier_sync_at: now
  };
  const rows = await db("products", "POST", row, token);
  if (!rows || !rows[0]) throw new Error("The GSubz product was not saved to the Marketplace catalogue.");
  return {
    product: rows[0],
    share_path: "/marketplace-lab/product.html?slug=" + encodeURIComponent(slug),
    imported_as: row.status,
    source_details_cached_at: cached.fetched_at
  };
}
module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  if (!adminAuthorized(req)) return res.status(401).json({ error: "Marketplace preview admin access is not configured or authorised." });
  const token = process.env.MARKETPLACE_CATALOG_ADMIN_TOKEN;
  try {
    if (req.method === "GET") {
      const action = String(req.query && req.query.action || "search");
      if (action === "categories") {
        const result = await listCategories(token, req.query && req.query.refresh === "1");
        return res.status(200).json({ ...safeJson(result.data), cached: result.cached, fetched_at: result.fetched_at });
      }
      if (action === "details") {
        const result = await getProductDetails(req.query && req.query.id, req.query || {}, token);
        return res.status(200).json(result);
      }
      if (action === "search") {
        const result = await searchProducts(req.query || {}, token);
        return res.status(200).json(result);
      }
      return res.status(400).json({ error: "Unknown GSubz catalogue action." });
    }
    if (req.method === "POST") {
      const body = req.body || {};
      if (body.action === "sync_cached") {
        const result = await syncCachedProducts(token);
        return res.status(200).json(result);
      }
      if (body.action !== "import") return res.status(400).json({ error: "Unknown Marketplace GSubz action." });
      const result = await importProduct(body, token);
      return res.status(201).json(result);
    }
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed." });
  } catch (error) {
    const status = Number(error && error.statusCode) || 503;
    return res.status(status).json({ error: error.message || "GSubz product catalogue is temporarily unavailable." });
  }
};
