const crypto = require("crypto");

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function slugify(value) {
  return String(value || "").normalize("NFKD").toLowerCase()
    .replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "").slice(0, 70);
}


function hasChinese(value) {
  if (value == null) return false;
  if (typeof value === "string") return /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(value);
  if (Array.isArray(value)) return value.some(hasChinese);
  if (typeof value === "object") return Object.values(value).some(hasChinese);
  return false;
}
function canonicalizeVariants(input) {
  const errors = [];
  if (!Array.isArray(input)) return { variants: [], errors: ["Product variants must be a list."] };
  const variants = input.slice(0, 100).map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push("Variant " + (index + 1) + " is not a valid option record.");
      return null;
    }
    const sourceAttributes = raw.attributes || raw.specAttributes || raw.skuAttributes || raw.properties || [];
    const attributes = (Array.isArray(sourceAttributes) ? sourceAttributes : []).map((attribute, attributeIndex) => {
      if (typeof attribute === "string") return { name: "Option " + (attributeIndex + 1), value: attribute.trim() };
      if (!attribute || typeof attribute !== "object") return null;
      return {
        name: String(attribute.name || attribute.attributeName || attribute.attrName || attribute.label || "Option " + (attributeIndex + 1)).trim(),
        value: String(attribute.value || attribute.attributeValue || attribute.valueName || "").trim()
      };
    }).filter(attribute => attribute && attribute.name && attribute.value);
    if (!attributes.length) errors.push("Variant " + (index + 1) + " needs at least one confirmed option such as colour or size.");

    const rawPrice = raw.price_rmb ?? raw.priceRmb ?? raw.price ?? raw.retailPrice ?? raw.offerPrice;
    const price = rawPrice === undefined || rawPrice === null || rawPrice === "" ? null : Number(rawPrice);
    if (price !== null && (!Number.isFinite(price) || price <= 0)) {
      errors.push("Variant " + (index + 1) + " has an invalid supplier price in RMB.");
    }
    const rawStock = raw.stock ?? raw.quantity ?? raw.amountOnSale ?? raw.canBookCount;
    const stock = rawStock === undefined || rawStock === null || rawStock === "" ? null : Number(rawStock);
    if (stock !== null && (!Number.isInteger(stock) || stock < 0)) {
      errors.push("Variant " + (index + 1) + " has invalid stock. Use a whole number of zero or more.");
    }
    const normalizedAttributes = attributes.map(attribute => ({
      name: attribute.name,
      value: attribute.value
    }));
    const suppliedId = String(raw.sku_id || raw.skuId || raw.specId || raw.id || "").trim();
    const stableKey = JSON.stringify(normalizedAttributes.map(a => [a.name.toLowerCase(), a.value.toLowerCase()]));
    const skuId = suppliedId || "sku-" + crypto.createHash("sha256").update(stableKey).digest("hex").slice(0, 20);
    return {
      ...raw,
      sku_id: skuId,
      attributes: normalizedAttributes,
      price_rmb: price !== null && Number.isFinite(price) && price > 0 ? price : null,
      stock: stock !== null && Number.isInteger(stock) && stock >= 0 ? stock : null
    };
  }).filter(Boolean);

  const identities = new Set();
  for (const [index, variant] of variants.entries()) {
    const identity = variant.sku_id;
    if (identities.has(identity)) errors.push("Duplicate supplier option found at variant " + (index + 1) + ". Each combination must have one unique SKU.");
    identities.add(identity);
    if (!(Number(variant.price_rmb) > 0)) {
      errors.push("Every colour/size combination needs its own confirmed supplier price in RMB. Add a Price to variant " + (index + 1) + ".");
    }
  }
  return { variants, errors: [...new Set(errors)] };
}


function canonicalizeNgnVariants(input) {
  const errors = [];
  if (!Array.isArray(input)) return { variants: [], errors: ["Product variations must be a list."] };
  const variants = input.slice(0, 100).map((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      errors.push("Variation " + (index + 1) + " is invalid.");
      return null;
    }
    const sourceAttributes = raw.attributes || [];
    const attributes = (Array.isArray(sourceAttributes) ? sourceAttributes : []).map((attribute, attributeIndex) => {
      if (typeof attribute === "string") return { name: "Option " + (attributeIndex + 1), value: attribute.trim() };
      if (!attribute || typeof attribute !== "object") return null;
      return {
        name: String(attribute.name || attribute.attributeName || "Option " + (attributeIndex + 1)).trim(),
        value: String(attribute.value || attribute.attributeValue || "").trim()
      };
    }).filter(attribute => attribute && attribute.name && attribute.value);
    if (!attributes.length) errors.push("Variation " + (index + 1) + " needs a name and value.");
    const price = Number(raw.price_ngn ?? raw.priceNgn);
    if (!Number.isFinite(price) || price <= 0) errors.push("Variation " + (index + 1) + " needs a positive Naira selling price.");
    const stock = raw.stock == null || raw.stock === "" ? null : Number(raw.stock);
    if (stock !== null && (!Number.isInteger(stock) || stock < 0)) errors.push("Variation " + (index + 1) + " has invalid stock.");
    const identity = String(raw.sku_id || raw.skuId || "gsubz-variant-" + (index + 1)).trim();
    return {
      ...raw,
      sku_id: identity,
      attributes,
      price_ngn: Number.isFinite(price) && price > 0 ? Math.round(price * 100) / 100 : null,
      stock: stock !== null && Number.isInteger(stock) && stock >= 0 ? stock : null
    };
  }).filter(Boolean);
  const seen = new Set();
  variants.forEach((variant, index) => {
    if (seen.has(variant.sku_id)) errors.push("Duplicate product variation at row " + (index + 1) + ".");
    seen.add(variant.sku_id);
  });
  return { variants, errors: [...new Set(errors)] };
}

function withVariantStartingPrice(product) {
  if (!product || typeof product !== "object") return product;
  const rate = Number(product.exchange_rate_ngn_per_rmb);
  const directPrices = (Array.isArray(product.variants) ? product.variants : [])
    .filter(variant => variant && (variant.stock == null || Number(variant.stock) > 0))
    .map(variant => Number(variant.price_ngn))
    .filter(price => Number.isFinite(price) && price > 0);
  const rmbPrices = (Array.isArray(product.variants) ? product.variants : [])
    .filter(variant => variant && (variant.stock == null || Number(variant.stock) > 0))
    .map(variant => Number(variant.price_rmb ?? variant.priceRmb ?? variant.price ?? 0))
    .filter(price => Number.isFinite(price) && price > 0);
  const supplierRmb = rmbPrices.length ? Math.min(...rmbPrices) : Number(product.supplier_price_rmb);
  const derivedPrice = directPrices.length
    ? Math.round(Math.min(...directPrices) * 100) / 100
    : (supplierRmb > 0 && rate > 0
      ? Math.round(supplierRmb * rate * 100) / 100
      : Number(product.product_price_ngn) || null);
  return { ...product, product_price_ngn: derivedPrice };
}

function publicationBlockers(product) {
  const errors = [];
  if (!["1688", "manual", "gsubz"].includes(product.source)) errors.push("Choose a supported supplier source.");
  if (product.source === "gsubz" && !String(product.supplier_product_id || "").trim()) errors.push("A GSubz product ID is required.");
  if (product.source === "1688") {
    let supplierUrl;
    try { supplierUrl = new URL(String(product.supplier_url || "")); } catch (_) {}
    if (!supplierUrl || supplierUrl.protocol !== "https:" ||
        !(supplierUrl.hostname === "1688.com" || supplierUrl.hostname.endsWith(".1688.com")) ||
        !/\/offer\/\d+\.html?/i.test(supplierUrl.pathname)) {
      errors.push("A verified 1688 offer link is required for automatic 1688 imports.");
    }
  }
  // GSubz catalogue entries may publish without an admin review. Their shipping
  // quote remains unavailable until TheSparkle records packed weight/dimensions.
  // Keep the stricter checks for 1688 and manual supplier products.
  if (product.source !== "gsubz") {
    if (!(Number(product.package_weight_kg) > 0) || product.package_weight_confirmed !== true ||
        (product.source !== "manual" && String(product.package_weight_confirmation_note || "").trim().length < 8)) {
      errors.push("Packed weight must be entered and personally confirmed with the supplier, with a confirmation note.");
    }
    if (product.quality_checked !== true ||
        (product.source !== "manual" && String(product.product_quality_notes || "").trim().length < 12)) {
      errors.push("Product quality must be checked and recorded in English before publishing.");
    }
  }
  if (Array.isArray(product.variants) && product.variants.length) {
    const checkedVariants = product.source === "gsubz"
      ? canonicalizeNgnVariants(product.variants)
      : canonicalizeVariants(product.variants);
    errors.push(...checkedVariants.errors);
  }
  if (hasChinese(product.title) || hasChinese(product.description) ||
      hasChinese(product.category) || hasChinese(product.variants) ||
      hasChinese(product.product_quality_notes) || hasChinese(product.package_weight_confirmation_note)) {
    errors.push("All customer-facing product information and options must be in English.");
  }
  return errors;
}

function adminPreviewEnabled() {
  // This build is kept on Vercel Preview, which is protected by the project's
  // Vercel team SSO gate. Admin write routes are disabled outside Preview.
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
  if (!url || !key) throw new Error("Marketplace database is not configured on this preview.");
  return { url: url.replace(/\/$/, ""), key };
}

async function db(path, method, body, adminToken) {
  const c = config();
  const headers = {
    apikey: c.key,
    Authorization: "Bearer " + c.key,
    "Content-Type": "application/json",
    "Accept-Profile": "marketplace",
    "Content-Profile": "marketplace",
    Prefer: method === "POST" ? "resolution=merge-duplicates,return=representation" : "return=representation"
  };
  if (adminToken) headers["x-marketplace-admin-token"] = adminToken;
  const response = await fetch(c.url + "/rest/v1/" + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });
  const text = await response.text();
  if (!response.ok) throw new Error("Marketplace database request failed (" + response.status + ").");
  return text ? JSON.parse(text) : null;
}

function isMarketplaceStoredImage(value, base) {
  try {
    const candidate = new URL(value);
    const origin = new URL(base).origin;
    return candidate.origin === origin &&
      candidate.pathname.startsWith("/storage/v1/object/public/marketplace-products/");
  } catch (_) {
    return false;
  }
}
function isMarketplaceStoredVideo(value, base) {
  try {
    const candidate = new URL(value);
    const origin = new URL(base).origin;
    return candidate.origin === origin &&
      candidate.pathname.startsWith("/storage/v1/object/public/marketplace-product-videos/");
  } catch (_) {
    return false;
  }
}
function is1688ImageHost(value) {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    return url.protocol === "https:" &&
      (host === "1688.com" || host.endsWith(".1688.com") || host === "alicdn.com" || host.endsWith(".alicdn.com"));
  } catch (_) {
    return false;
  }
}

async function import1688Image(sourceUrl, adminToken, base) {
  if (isMarketplaceStoredImage(sourceUrl, base)) return sourceUrl;
  const response = await fetch(base + "/functions/v1/marketplace-image-import", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-marketplace-admin-token": adminToken
    },
    body: JSON.stringify({ image_url: sourceUrl })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || !result.image_url) {
    throw new Error("A supplier product image could not be saved to Marketplace storage.");
  }
  return result.image_url;
}

async function persist1688Images(p, adminToken) {
  const c = config();
  const supplied = [p.image_url, ...(Array.isArray(p.gallery_urls) ? p.gallery_urls : [])]
    .filter(value => typeof value === "string" && value.trim())
    .map(value => value.trim());
  const unique = [...new Set(supplied)].slice(0, 12);
  if (!unique.length) throw new Error("A 1688 product must include at least one supplier image.");

  const stored = [];
  for (const sourceUrl of unique) {
    stored.push(await import1688Image(sourceUrl, adminToken, c.url));
  }
  return { image_url: stored[0], gallery_urls: stored.slice(1) };
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  if (req.method === "GET") {
    const slug = String(req.query && req.query.slug || "").trim();
    const adminView = String(req.query && req.query.admin || "") === "1";
    if (adminView && (!adminPreviewEnabled() || !process.env.MARKETPLACE_CATALOG_ADMIN_TOKEN)) {
      return res.status(404).json({ error: "Admin catalogue is available only on the protected preview." });
    }
    try {
      const publicFields = "select=slug,title,image_url,gallery_urls,video_urls,description,category,variants,product_price_ngn,minimum_order_quantity,currency,status,updated_at,product_quality_notes,quality_checked,package_weight_kg,package_length_cm,package_width_cm,package_height_cm,source,specifications,price_tiers";
      const adminFields = "select=slug,title,image_url,gallery_urls,video_urls,description,category,variants,product_price_ngn,supplier_price_rmb,exchange_rate_ngn_per_rmb,supplier_price_ngn,currency,status,updated_at,supplier_shop_name,supplier_offer_id,supplier_product_id,minimum_order_quantity,package_weight_kg,package_length_cm,package_width_cm,package_height_cm,package_weight_source,package_weight_confirmed,package_weight_confirmation_note,quality_checked,product_quality_notes,supplier_quality_data,source,supplier_url,source_payload,specifications,price_tiers,gsubz_shipping_data";
      const fields = adminView ? adminFields : publicFields;
      const statusFilter = adminView ? "" : "&status=eq.published";
      if (!slug) {
        const rows = await db("products?" + fields + statusFilter + "&order=updated_at.desc&limit=100", "GET", null, adminView ? process.env.MARKETPLACE_CATALOG_ADMIN_TOKEN : null);
        return res.status(200).json({ products: (rows || []).map(withVariantStartingPrice) });
      }
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return res.status(400).json({ error: "A valid product link is required." });
      const rows = await db("products?" + fields + statusFilter + "&slug=eq." + encodeURIComponent(slug) + "&limit=1", "GET", null, adminView ? process.env.MARKETPLACE_CATALOG_ADMIN_TOKEN : null);
      if (!rows || !rows.length) return res.status(404).json({ error: "This product is unavailable or its link has changed." });
      return res.status(200).json({ product: withVariantStartingPrice(rows[0]) });
    } catch (error) { return res.status(503).json({ error: error.message }); }
  }
  if (req.method === "POST") {
    const expected = process.env.MARKETPLACE_CATALOG_ADMIN_TOKEN;
    if (!adminAuthorized(req)) return res.status(401).json({ error: "Admin access required." });
    const p = req.body || {};
    const title = String(p.title || "").trim();
    const rmb = Number(p.supplier_price_rmb), rate = Number(p.exchange_rate_ngn_per_rmb);
    const source = p.source === "manual" ? "manual" : "1688";
    const status = ["draft", "published", "archived"].includes(p.status) ? p.status : "draft";
    if (!title || title.length > 240 || !(rmb > 0) || !(rate > 0) || !Number.isFinite(rmb) || !Number.isFinite(rate))
      return res.status(400).json({ error: "Title, positive RMB price and positive admin exchange rate are required." });
    if (hasChinese(title) || hasChinese(p.description) || hasChinese(p.category) || hasChinese(p.variants)) {
      return res.status(400).json({ error: "Translate the product title, description, category and options into English before saving." });
    }
    const optionalNumber = (value, label) => {
      if (value === undefined || value === null || value === "") return null;
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) throw new Error(label + " must be zero or greater.");
      return n;
    };
    let minimumOrderQuantity, packageWeightKg, packageLengthCm, packageWidthCm, packageHeightCm;
    try {
      minimumOrderQuantity = optionalNumber(p.minimum_order_quantity, "Minimum order quantity");
      if (minimumOrderQuantity !== null && (!Number.isInteger(minimumOrderQuantity) || minimumOrderQuantity < 1)) {
        throw new Error("Minimum order quantity must be a whole number greater than zero.");
      }
      packageWeightKg = optionalNumber(p.package_weight_kg, "Packed weight");
      packageLengthCm = optionalNumber(p.package_length_cm, "Package length");
      packageWidthCm = optionalNumber(p.package_width_cm, "Package width");
      packageHeightCm = optionalNumber(p.package_height_cm, "Package height");
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }

    let images = {
      image_url: p.image_url || null,
      gallery_urls: Array.isArray(p.gallery_urls) ? p.gallery_urls.slice(0, 12) : []
    };
    let imagesSavedToStorage = false;
    const shouldStoreImages = source === "1688" ||
      (source === "manual" && (isMarketplaceStoredImage(p.image_url, config().url) || is1688ImageHost(p.image_url)));
    if (shouldStoreImages) {
      try {
        images = await persist1688Images(p, expected);
        imagesSavedToStorage = true;
      } catch (error) {
        return res.status(502).json({ error: error.message || "Product images could not be imported." });
      }
    }

    const packageWeightConfirmed = p.package_weight_confirmed === true && packageWeightKg > 0;
    const packageWeightConfirmationNote = String(p.package_weight_confirmation_note || "").trim().slice(0, 2000);
    const qualityChecked = p.quality_checked === true;
    const productQualityNotes = String(p.product_quality_notes || "").trim().slice(0, 5000);
    const supplierQualityData = p.supplier_quality_data && typeof p.supplier_quality_data === "object" && !Array.isArray(p.supplier_quality_data) ? p.supplier_quality_data : {};
    const videoUrls = Array.isArray(p.video_urls) ? p.video_urls.slice(0, 3) : [];
    if (videoUrls.some(url => !isMarketplaceStoredVideo(url, config().url))) {
      return res.status(400).json({ error: "Product videos must be uploaded to the Marketplace video library first." });
    }
    const offerId = String(p.supplier_offer_id || "").trim();
    if (source === "1688" && !/^\d{5,20}$/.test(offerId)) {
      return res.status(400).json({ error: "A valid 1688 offer ID is required for supplier products." });
    }
    const slugBase = slugify(p.slug || title) || "1688-product";
    const slugSuffix = source === "1688" ? offerId.toLowerCase() : crypto.randomBytes(3).toString("hex");
    const slug = slugBase + "-" + slugSuffix;
    const normalizedVariants = canonicalizeVariants(Array.isArray(p.variants) ? p.variants : []).variants;
    const variantStartingPrices = normalizedVariants.filter(variant => variant.stock == null || Number(variant.stock) > 0).map(variant => Number(variant.price_rmb)).filter(price => Number.isFinite(price) && price > 0);
    const row = {
      slug, source,
      supplier_url: p.supplier_url || null,
      supplier_offer_id: source === "1688" ? offerId : (offerId || null),
      title,
      image_url: images.image_url,
      gallery_urls: images.gallery_urls,
      video_urls: videoUrls,
      description: p.description || null,
      category: p.category || null,
      variants: normalizedVariants,
      supplier_shop_name: p.supplier_shop_name ? String(p.supplier_shop_name).slice(0, 300) : null,
      minimum_order_quantity: minimumOrderQuantity,
      package_weight_kg: packageWeightKg,
      package_length_cm: packageLengthCm,
      package_width_cm: packageWidthCm,
      package_height_cm: packageHeightCm,
      package_weight_source: p.package_weight_source ? String(p.package_weight_source).slice(0, 100) : (packageWeightKg === null ? null : "admin entered"),
      package_weight_confirmed: packageWeightConfirmed,
      package_weight_confirmed_at: packageWeightConfirmed ? new Date().toISOString() : null,
      package_weight_confirmation_note: packageWeightConfirmationNote || null,
      quality_checked: qualityChecked,
      quality_checked_at: qualityChecked ? new Date().toISOString() : null,
      product_quality_notes: productQualityNotes || null,
      supplier_quality_data: supplierQualityData,
      supplier_price_rmb: rmb,
      exchange_rate_ngn_per_rmb: rate,
      product_price_ngn: Math.round((variantStartingPrices.length ? Math.min(...variantStartingPrices) : rmb) * rate * 100) / 100,
      status,
      source_checked_at: p.source_checked_at || null,
      last_supplier_sync_at: p.last_supplier_sync_at || null
    };
    if (status === "published") {
      const blockers = publicationBlockers(row);
      if (blockers.length) return res.status(400).json({ error: blockers.join(" ") });
    }
    try {
      const rows = await db("products?on_conflict=slug", "POST", row, expected);
      return res.status(201).json({
        product: rows && rows[0],
        share_path: "/marketplace-lab/product.html?slug=" + encodeURIComponent(slug),
        images_saved_to_storage: imagesSavedToStorage ? images.gallery_urls.length + 1 : 0
      });
    } catch (error) { return res.status(503).json({ error: error.message }); }
  }
  if (req.method === "PATCH") {
    const expected = process.env.MARKETPLACE_CATALOG_ADMIN_TOKEN;
    if (!adminAuthorized(req)) return res.status(401).json({ error: "Admin access required." });
    if (!expected) return res.status(503).json({ error: "Marketplace admin storage credential is not configured." });
    const p = req.body || {};
    const slug = String(p.slug || "").trim();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
      return res.status(400).json({ error: "A valid product slug is required." });
    }

    try {
      const existing = await db(
        "products?select=source,supplier_url,supplier_offer_id,supplier_product_id,supplier_price_rmb,supplier_price_ngn,exchange_rate_ngn_per_rmb,product_price_ngn,image_url,gallery_urls,video_urls,minimum_order_quantity,package_weight_kg,package_length_cm,package_width_cm,package_height_cm,package_weight_source,package_weight_confirmed,package_weight_confirmation_note,quality_checked,product_quality_notes,title,description,category,variants,status&slug=eq." + encodeURIComponent(slug) + "&limit=1",
        "GET", null, expected
      );
      if (!existing || !existing.length) return res.status(404).json({ error: "Product not found." });

      const update = { updated_at: new Date().toISOString() };
      if (existing[0].source === "1688" && p.updates !== undefined && p.supplier_rechecked === true) {
        update.source_checked_at = update.updated_at;
        update.last_supplier_sync_at = update.updated_at;
      }
      if (p.status !== undefined) {
        const status = String(p.status);
        if (!["draft", "published", "archived"].includes(status)) {
          return res.status(400).json({ error: "Invalid product status." });
        }
        update.status = status;
      }

      if (p.updates !== undefined) {
        if (!p.updates || typeof p.updates !== "object" || Array.isArray(p.updates)) {
          return res.status(400).json({ error: "Product updates must be an object." });
        }
        if (existing[0].source === "1688" && p.supplier_rechecked !== true) {
          return res.status(400).json({ error: "Recheck this product against its current 1688 listing and confirm before saving edits." });
        }
        const u = p.updates;
        if (u.title !== undefined) {
          const title = String(u.title || "").trim();
          if (!title || title.length > 240) return res.status(400).json({ error: "Enter a valid product title." });
          update.title = title;
        }
        if (u.description !== undefined) {
          const description = String(u.description || "");
          if (description.length > 20000) return res.status(400).json({ error: "Product description is too long." });
          update.description = description || null;
        }
        if (u.category !== undefined) {
          const category = String(u.category || "").trim();
          if (category.length > 120) return res.status(400).json({ error: "Product category is too long." });
          update.category = category || null;
        }
        if (u.variants !== undefined) {
          if (!Array.isArray(u.variants) || u.variants.length > 100) return res.status(400).json({ error: "Product variants must be a list of up to 100 entries." });
          const normalized = existing[0].source === "gsubz"
            ? canonicalizeNgnVariants(u.variants)
            : canonicalizeVariants(u.variants);
          if (normalized.errors.length) return res.status(400).json({ error: normalized.errors.join(" ") });
          update.variants = normalized.variants;
        }
        if (u.supplier_url !== undefined) {
          const nextUrl = String(u.supplier_url || "").trim();
          if (nextUrl) {
            let parsed;
            try { parsed = new URL(nextUrl); } catch (_) {}
            if (!parsed || parsed.protocol !== "https:" || !(parsed.hostname === "1688.com" || parsed.hostname.endsWith(".1688.com")) || !/\/offer\/\d+\.html?/i.test(parsed.pathname)) {
              return res.status(400).json({ error: "Enter a valid verified 1688 product link." });
            }
            update.supplier_url = parsed.href;
          } else if (existing[0].source === "1688") {
            return res.status(400).json({ error: "A supplier product must keep its verified 1688 link." });
          } else update.supplier_url = null;
        }
        if (u.image_url !== undefined || u.gallery_urls !== undefined || u.video_urls !== undefined) {
          const database = config();
          if (u.image_url !== undefined) {
            const imageUrl = String(u.image_url || "").trim();
            if (!isMarketplaceStoredImage(imageUrl, database.url)) return res.status(400).json({ error: "The main product photo must be an existing image saved in Marketplace storage." });
            update.image_url = imageUrl;
          }
          if (u.gallery_urls !== undefined) {
            if (!Array.isArray(u.gallery_urls) || u.gallery_urls.length > 11) return res.status(400).json({ error: "Gallery photos must be a list of up to 11 saved images." });
            const gallery = u.gallery_urls.map(value => String(value || "").trim()).filter(Boolean);
            if (gallery.some(value => !isMarketplaceStoredImage(value, database.url))) return res.status(400).json({ error: "Every gallery photo must be an existing image saved in Marketplace storage." });
            update.gallery_urls = [...new Set(gallery)];
          }
          if (u.video_urls !== undefined) {
            if (!Array.isArray(u.video_urls) || u.video_urls.length > 3) return res.status(400).json({ error: "Product videos must be a list of up to 3 saved videos." });
            const videos = u.video_urls.map(value => String(value || "").trim()).filter(Boolean);
            if (videos.some(value => !isMarketplaceStoredVideo(value, database.url))) return res.status(400).json({ error: "Every product video must be an existing video saved in Marketplace storage." });
            update.video_urls = [...new Set(videos)];
          }
        }
        if (u.minimum_order_quantity !== undefined) {
          if (u.minimum_order_quantity === null || u.minimum_order_quantity === "") update.minimum_order_quantity = null;
          else {
            const n = Number(u.minimum_order_quantity);
            if (!Number.isInteger(n) || n < 1) return res.status(400).json({ error: "Minimum order quantity must be a whole number greater than zero." });
            update.minimum_order_quantity = n;
          }
        }
        for (const dimension of ["package_length_cm", "package_width_cm", "package_height_cm"]) {
          if (u[dimension] !== undefined) {
            if (u[dimension] === null || u[dimension] === "") update[dimension] = null;
            else {
              const n = Number(u[dimension]);
              if (!Number.isFinite(n) || n < 0) return res.status(400).json({ error: "Package dimensions must be zero or greater." });
              update[dimension] = n;
            }
          }
        }
        if (u.package_weight_source !== undefined) update.package_weight_source = String(u.package_weight_source || "").trim().slice(0, 100) || null;
        if (existing[0].source === "gsubz") {
          if (u.supplier_price_ngn !== undefined) {
            const supplierNgn = Number(u.supplier_price_ngn);
            if (!Number.isFinite(supplierNgn) || supplierNgn < 0) return res.status(400).json({ error: "Enter a valid supplier reference price in Naira." });
            update.supplier_price_ngn = supplierNgn;
          }
          if (u.product_price_ngn !== undefined) {
            const sellingNgn = Number(u.product_price_ngn);
            if (!Number.isFinite(sellingNgn) || sellingNgn <= 0) return res.status(400).json({ error: "Enter a positive Sparkle selling price in Naira." });
            update.product_price_ngn = Math.round(sellingNgn * 100) / 100;
          } else if (u.variants !== undefined) {
            const variants = Array.isArray(update.variants) ? update.variants : existing[0].variants;
            const variantPrices = (Array.isArray(variants) ? variants : [])
              .filter(variant => variant && (variant.stock == null || Number(variant.stock) > 0))
              .map(variant => Number(variant.price_ngn))
              .filter(price => Number.isFinite(price) && price > 0);
            if (variantPrices.length) update.product_price_ngn = Math.round(Math.min(...variantPrices) * 100) / 100;
          }
        } else {
          if (u.supplier_price_rmb !== undefined || u.exchange_rate_ngn_per_rmb !== undefined) {
            const rmb = u.supplier_price_rmb !== undefined ? Number(u.supplier_price_rmb) : Number(existing[0].supplier_price_rmb);
            const rate = u.exchange_rate_ngn_per_rmb !== undefined ? Number(u.exchange_rate_ngn_per_rmb) : Number(existing[0].exchange_rate_ngn_per_rmb);
            if (!Number.isFinite(rmb) || rmb <= 0 || !Number.isFinite(rate) || rate <= 0) {
              return res.status(400).json({ error: "Valid RMB price and positive exchange rate are required." });
            }
            update.supplier_price_rmb = rmb;
            update.exchange_rate_ngn_per_rmb = rate;
          }
          if (u.variants !== undefined || u.supplier_price_rmb !== undefined || u.exchange_rate_ngn_per_rmb !== undefined) {
            const rmb = Number(update.supplier_price_rmb ?? existing[0].supplier_price_rmb);
            const rate = Number(update.exchange_rate_ngn_per_rmb ?? existing[0].exchange_rate_ngn_per_rmb);
            const variants = Array.isArray(update.variants) ? update.variants : existing[0].variants;
            const variantPrices = (Array.isArray(variants) ? variants : [])
              .filter(variant => variant && (variant.stock == null || Number(variant.stock) > 0))
              .map(variant => Number(variant.price_rmb))
              .filter(price => Number.isFinite(price) && price > 0);
            const startingRmb = variantPrices.length ? Math.min(...variantPrices) : rmb;
            update.product_price_ngn = Math.round(startingRmb * rate * 100) / 100;
          }
        }
        if (u.package_weight_kg !== undefined) {
          const n = Number(u.package_weight_kg);
          if (!Number.isFinite(n) || n <= 0) return res.status(400).json({ error: "Enter a positive packed weight in kg." });
          update.package_weight_kg = n;
        }
        for (const field of ["package_length_cm", "package_width_cm", "package_height_cm"]) {
          if (u[field] === undefined) continue;
          if (u[field] === null || String(u[field]).trim() === "") {
            update[field] = null;
            continue;
          }
          const dimension = Number(u[field]);
          if (!Number.isFinite(dimension) || dimension <= 0) {
            return res.status(400).json({ error: "Enter positive package dimensions in centimetres, or leave all dimensions blank." });
          }
          update[field] = dimension;
        }
        if (u.package_weight_confirmed !== undefined) {
          update.package_weight_confirmed = u.package_weight_confirmed === true;
          update.package_weight_confirmed_at = update.package_weight_confirmed ? new Date().toISOString() : null;
        }
        if (u.package_weight_confirmation_note !== undefined) {
          const note = String(u.package_weight_confirmation_note || "").trim();
          if (hasChinese(note)) return res.status(400).json({ error: "Supplier weight confirmation record must be in English." });
          update.package_weight_confirmation_note = note.slice(0, 2000) || null;
        }
        if (u.quality_checked !== undefined) {
          update.quality_checked = u.quality_checked === true;
          update.quality_checked_at = update.quality_checked ? new Date().toISOString() : null;
        }
        if (u.product_quality_notes !== undefined) {
          const notes = String(u.product_quality_notes || "").trim();
          if (hasChinese(notes)) return res.status(400).json({ error: "Product quality notes must be in English." });
          if (notes.length > 5000) return res.status(400).json({ error: "Product quality notes are too long." });
          update.product_quality_notes = notes || null;
        }
        if (u.source_checked_at !== undefined) update.source_checked_at = u.source_checked_at || null;
      }

      const candidate = { ...existing[0], ...update };
      if (candidate.status === "published" || update.status === "published") {
        const blockers = publicationBlockers(candidate);
        if (blockers.length) return res.status(400).json({ error: blockers.join(" ") });
      }
      if (Object.keys(update).length === 1) {
        return res.status(400).json({ error: "No product changes were provided." });
      }
      const rows = await db("products?slug=eq." + encodeURIComponent(slug), "PATCH", update, expected);
      if (!rows || !rows.length) return res.status(404).json({ error: "Product not found." });
      return res.status(200).json({ product: rows[0] });
    } catch (error) {
      return res.status(503).json({ error: error.message });
    }
  }
  if (req.method === "DELETE") {
    const expected = process.env.MARKETPLACE_CATALOG_ADMIN_TOKEN;
    if (!adminAuthorized(req)) return res.status(401).json({ error: "Admin access required." });
    if (!expected) return res.status(503).json({ error: "Marketplace admin storage credential is not configured." });
    const slug = String(req.query && req.query.slug || "").trim();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) return res.status(400).json({ error: "A valid product slug is required." });
    try {
      const removed = await db("products?slug=eq." + encodeURIComponent(slug), "DELETE", null, expected);
      if (!Array.isArray(removed) || !removed.length) return res.status(404).json({ error: "Product not found or already deleted." });
      return res.status(200).json({ deleted: true, slug });
    } catch (error) {
      return res.status(503).json({ error: error.message });
    }
  }
  res.setHeader("Allow", "GET, POST, PATCH, DELETE");
  return res.status(405).json({ error: "Method not allowed." });
};