const PAGE_HOSTS = ["1688.com"];
function allowedHost(host) {
  const h = String(host || "").toLowerCase();
  return PAGE_HOSTS.some(root => h === root || h.endsWith("." + root));
}
function decodeHtml(value) {
  return String(value || "")
    .replace(/&amp;/gi, "&").replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'").replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n) || 0))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16) || 0))
    .replace(/\\u0026/gi, "&").replace(/\\\//g, "/");
}
function cleanText(value) {
  return decodeHtml(String(value || "").replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ").trim();
}
function normalizePageUrl(value) {
  let u;
  try { u = new URL(String(value || "").trim()); } catch (_) { throw new Error("Paste a valid 1688 product link."); }
  if (!["http:", "https:"].includes(u.protocol) || (u.port && u.port !== "80" && u.port !== "443") || !allowedHost(u.hostname)) {
    throw new Error("Paste a valid 1688 product or share link.");
  }
  // QR share links use an opaque code rather than an offerId. Fetch the
  // trusted 1688 short link first and identify the offer from its final redirect.
  const pathMatch = u.pathname.match(/\/offer\/(\d+)\.html?/i);
  const offerId = (pathMatch && pathMatch[1]) ||
    u.searchParams.get("offerId") ||
    u.searchParams.get("offerid") ||
    u.searchParams.get("id") || "";
  u.protocol = "https:";
  u.port = "";
  u.hash = "";
  if (/^\d{8,20}$/.test(String(offerId))) {
    u.hostname = "detail.1688.com";
    u.pathname = "/offer/" + offerId + ".html";
    u.search = "";
    return { url: u.href, offerId: String(offerId) };
  }
  if (u.hostname.toLowerCase() === "qr.1688.com" && /^\/s\/[a-z0-9]+\/?$/i.test(u.pathname)) {
    return { url: u.href, offerId: "" };
  }
  throw new Error("This 1688 link does not contain a valid product offer ID or recognised QR share code.");
}
function metaTags(html) {
  const out = {};
  const tags = html.match(/<meta\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const key = (tag.match(/\b(?:property|name|itemprop)\s*=\s*["']([^"']+)["']/i) || [])[1];
    const val = (tag.match(/\bcontent\s*=\s*["']([^"']*)["']/i) || [])[1];
    if (key && val && !out[key.toLowerCase()]) out[key.toLowerCase()] = decodeHtml(val);
  }
  return out;
}
function safeImage(value) {
  let raw = decodeHtml(String(value || "").trim()).replace(/^\/\//, "https://");
  if (raw.startsWith("http://")) raw = "https://" + raw.slice(7);
  try {
    const u = new URL(raw);
    const host = u.hostname.toLowerCase();
    const trustedImageHost = allowedHost(host) || host === "alicdn.com" || host.endsWith(".alicdn.com");
    if (u.protocol !== "https:" || !trustedImageHost) return "";
    if (!/(?:alicdn|1688)\.com$/i.test(host)) return "";
    if (!/(?:\/img\/|\/ibank\/|\/image\/|\/pic\/|\.(?:jpe?g|png|webp)(?:$|\?))/i.test(u.pathname + u.search)) return "";
    const fullSizePath = u.pathname.replace(/(\.(?:jpe?g|png|gif|webp))(?:[_~].*)?$/i, "$1");
    u.pathname = fullSizePath;
    return u.href;
  } catch (_) { return ""; }
}

function safeVideo(value) {
  let raw = decodeHtml(String(value || "").trim())
    .replace(/\\u002f/gi, "/").replace(/\\u003a/gi, ":")
    .replace(/\\\//g, "/").replace(/^\/\//, "https://");
  if (raw.startsWith("http://")) raw = "https://" + raw.slice(7);
  try {
    const u = new URL(raw), host = u.hostname.toLowerCase();
    const trusted = host === "1688.com" || host.endsWith(".1688.com") ||
      host === "taobao.com" || host.endsWith(".taobao.com") ||
      host === "alicdn.com" || host.endsWith(".alicdn.com");
    if (u.protocol !== "https:" || !trusted) return "";
    if (!(/\.(?:mp4|m3u8|webm)(?:$|\?)/i.test(u.pathname + u.search) ||
          (host === "cloud.video.taobao.com" && /\/play\//i.test(u.pathname)))) return "";
    return u.href;
  } catch (_) { return ""; }
}
function collectVideos(roots, html) {
  const videos = [];
  const add = value => {
    if (Array.isArray(value)) { value.forEach(add); return; }
    if (typeof value === "string") {
      const url = safeVideo(value);
      if (url && !videos.includes(url)) videos.push(url);
      return;
    }
    if (value && typeof value === "object") {
      for (const [key, nested] of Object.entries(value)) {
        if (/video|playurl|mediaurl/i.test(key)) add(nested);
        else if (nested && typeof nested === "object") add(nested);
      }
    }
  };
  for (const root of roots) {
    walk(root, node => {
      if (!node || typeof node !== "object" || Array.isArray(node)) return;
      for (const [key, value] of Object.entries(node)) {
        if (/video|playurl|mediaurl/i.test(key)) add(value);
      }
    });
  }
  const decoded = decodeHtml(html).replace(/\\u002f/gi, "/").replace(/\\u003a/gi, ":").replace(/\\\//g, "/");
  const tags = decoded.match(/<(?:video|source)\\b[^>]*>/gi) || [];
  for (const tag of tags) {
    const attrs = tag.matchAll(/\\b(?:src|data-src|data-video-src|data-url)\\s*=\\s*(["'])(.*?)\\1/gi);
    for (const match of attrs) add(match[2]);
  }
  const urls = decoded.match(/https?:\\?\/\\?\/(?:cloud\\.video\\.taobao\\.com|[a-z0-9.-]*alicdn\\.com|[a-z0-9.-]*1688\\.com)\\?[^"'<>\\s]*/gi) || [];
  urls.forEach(add);
  return videos.slice(0, 5);
}

function hasChinese(value) {
  return /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(String(value || ""));
}
const translationCache = new Map();
let activeTranslations = 0;
const translationWaiters = [];
async function withTranslationLimit(task) {
  if (activeTranslations >= 4) await new Promise(resolve => translationWaiters.push(resolve));
  activeTranslations++;
  try { return await task(); }
  finally {
    activeTranslations--;
    const next = translationWaiters.shift();
    if (next) next();
  }
}
async function translateTextToEnglish(value) {
  const input = String(value || "").trim();
  if (!input || !hasChinese(input)) return input;
  if (translationCache.has(input)) return translationCache.get(input);
  const pending = withTranslationLimit(async () => {
    const chunks = [];
    for (let i = 0; i < input.length; i += 700) chunks.push(input.slice(i, i + 700));
    const output = [];
    for (const chunk of chunks) {
      const query = new URLSearchParams({ client: "dict-chrome-ex", sl: "auto", tl: "en", q: chunk });
      const endpoints = [
        "https://clients5.google.com/translate_a/t?" + query.toString(),
        "https://translate.googleapis.com/translate_a/single?" + new URLSearchParams({ client: "gtx", sl: "auto", tl: "en", dt: "t", q: chunk }).toString()
      ];
      let translated = "";
      for (const endpoint of endpoints) {
        try {
          const response = await fetch(endpoint, {
            method: "GET",
            redirect: "error",
            signal: AbortSignal.timeout(7000),
            headers: { "Accept": "application/json", "User-Agent": "Mozilla/5.0 TheSparkleMarketplace/1.0" }
          });
          if (!response.ok) continue;
          const data = await response.json();
          if (Array.isArray(data) && Array.isArray(data[0])) {
            if (typeof data[0][0] === "string") translated = String(data[0][0] || "");
            else translated = data[0].map(part => Array.isArray(part) ? String(part[0] || "") : "").join("");
          } else if (data && Array.isArray(data.sentences)) {
            translated = data.sentences.map(part => String(part.trans || "")).join("");
          } else if (Array.isArray(data) && typeof data[0] === "string") {
            translated = data[0];
          }
          if (translated.trim() && !hasChinese(translated)) break;
          translated = "";
        } catch (_) {}
      }
      if (!translated.trim() || hasChinese(translated)) {
        throw new Error("English translation could not be confirmed. The product was not imported; try again or enter the product details in English.");
      }
      output.push(translated.trim());
    }
    return output.join(" ").replace(/\s+/g, " ").trim();
  });
  translationCache.set(input, pending);
  try { return await pending; }
  catch (error) { translationCache.delete(input); throw error; }
}
async function translateOptionalToEnglish(value) {
  try {
    const translated = await translateTextToEnglish(value);
    return hasChinese(translated) ? "" : translated;
  } catch (_) {
    // Translation is optional for extraction: leave this one field blank
    // rather than discarding photos, price, stock or other readable data.
    return "";
  }
}
async function translateTreeToEnglish(value, depth = 0) {
  if (depth > 10 || value == null) return null;
  if (typeof value === "string") return translateOptionalToEnglish(value);
  if (Array.isArray(value)) {
    const items = await Promise.all(value.slice(0, 150).map(item => translateTreeToEnglish(item, depth + 1)));
    return items.filter(item => item !== "" && item != null);
  }
  if (typeof value === "object") {
    const result = {};
    for (const [rawKey, nested] of Object.entries(value).slice(0, 150)) {
      const key = hasChinese(rawKey) ? await translateOptionalToEnglish(rawKey) : rawKey;
      if (!key) continue;
      const translated = await translateTreeToEnglish(nested, depth + 1);
      if (translated === "" || translated == null) continue;
      result[key] = translated;
    }
    return result;
  }
  return value;
}
function firstArrayForKeys(roots, keys) {
  for (const value of valuesForKeys(roots, keys)) {
    if (Array.isArray(value) && value.length) return value;
  }
  return [];
}
function firstObjectForKeys(roots, keys) {
  for (const value of valuesForKeys(roots, keys)) {
    if (value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length) return value;
  }
  return null;
}
function skuRowsFrom(roots) {
  const sourceRows = firstArrayForKeys(roots, ["skuList", "skuMapOriginal", "skuMap"]) ||
    Object.values(firstObjectForKeys(roots, ["skuMapOriginal", "skuMap"]) || {});
  const rawRows = sourceRows.length ? sourceRows : Object.entries(firstObjectForKeys(roots, ["skuMapOriginal", "skuMap"]) || {}).map(([id, row]) => ({ ...row, skuId: row && (row.skuId || row.sku_id || id) }));
  if (!rawRows.length) return variantsFrom(roots);
  const properties = firstArrayForKeys(roots, ["skuProps", "skuPropertyList", "skuSpecList", "productSkuProps"]);
  const propertyNames = properties.map((item, index) => {
    if (typeof item === "string") return item;
    if (!item || typeof item !== "object") return "Option " + (index + 1);
    return String(item.prop || item.name || item.propertyName || item.attrName || item.attributeName || item.label || "Option " + (index + 1));
  });
  const imageMap = firstObjectForKeys(roots, ["skuImageMap"]) || {};
  return rawRows.slice(0, 100).map(row => {
    if (!row || typeof row !== "object") return null;
    let rawAttributes = row.attributes || row.specAttributes || row.specAttrs || row.propsName || row.properties || [];
    if (typeof rawAttributes === "string") {
      rawAttributes = rawAttributes.replace(/&gt;/gi, ">").split(">").map(part => {
        const split = part.match(/^\s*([^:：=]+)\s*[:：=]\s*(.+?)\s*$/);
        return split ? { name: split[1].trim(), value: split[2].trim() } : part.trim();
      });
    }
    if (!Array.isArray(rawAttributes)) rawAttributes = [];
    const attributes = rawAttributes.map((attribute, index) => {
      if (attribute && typeof attribute === "object") {
        return {
          name: String(attribute.attributeName || attribute.attrName || attribute.name || attribute.label || propertyNames[index] || "Option " + (index + 1)),
          value: String(attribute.value || attribute.attributeValue || attribute.valueName || attribute.nameValue || "")
        };
      }
      return { name: propertyNames[index] || "Option " + (index + 1), value: String(attribute || "").trim() };
    }).filter(attribute => attribute.value);
    const skuId = String(row.skuId || row.sku_id || row.specId || row.id || "");
    const rawImage = row.skuImageUrl || row.imageUrl || row.image || imageMap[row.specId] || imageMap[skuId] || "";
    const imageUrl = safeImage(rawImage);
    const price = numericValue(row.skuPrice || row.price || row.consignPrice || row.retailPrice || row.offerPrice);
    const stock = countValue(row.canBookCount ?? row.amountOnSale ?? row.stock ?? row.quantity);
    if (!attributes.length) return null;
    return { sku_id: skuId || null, attributes, price_rmb: price, stock, image_url: imageUrl || null };
  }).filter(Boolean);
}
function qualityEvidenceFrom(roots) {
  const keys = [
    "shopScore", "serviceScore", "descriptionScore", "logisticsScore", "repeatPurchaseRate",
    "repurchaseRate", "tradeCount", "transactionCount", "sellerLevel", "supplierLevel",
    "companyYears", "factoryCertification", "qualification", "qualityReport", "qualityInfo",
    "productAttributes", "attributeList", "isFactory", "isCertified"
  ];
  const found = {};
  for (const key of keys) {
    const values = valuesForKeys(roots, [key]);
    if (values.length) found[key] = values.slice(0, 5);
  }
  return found;
}

function walk(root, visit, depth = 0) {
  if (root == null || depth > 12) return;
  visit(root);
  if (Array.isArray(root)) {
    for (const value of root) walk(value, visit, depth + 1);
  } else if (typeof root === "object") {
    for (const value of Object.values(root)) walk(value, visit, depth + 1);
  }
}
function valuesForKeys(roots, keys) {
  const wanted = new Set(keys.map(k => k.toLowerCase()));
  const found = [];
  for (const root of roots) {
    walk(root, node => {
      if (!node || typeof node !== "object" || Array.isArray(node)) return;
      for (const [key, value] of Object.entries(node)) {
        if (wanted.has(key.toLowerCase()) && value != null && value !== "") found.push(value);
      }
    });
  }
  return found;
}
function firstText(values) {
  for (const value of values) {
    if (typeof value === "string" || typeof value === "number") {
      const text = cleanText(value);
      if (text && text.length < 12000) return text;
    }
  }
  return "";
}
function numericValue(value) {
  if (value == null) return null;
  const match = String(value).replace(/,/g, "").match(/\d+(?:\.\d+)?/);
  if (!match) return null;
  const n = Number(match[0]);
  return Number.isFinite(n) && n > 0 ? n : null;
}
function countValue(value) {
  if (value == null || value === "") return null;
  const match = String(value).replace(/,/g, "").match(/\d+(?:\.\d+)?/);
  if (!match) return null;
  const n = Number(match[0]);
  return Number.isFinite(n) && n >= 0 ? n : null;
}
function firstPrice(roots, html) {
  const values = valuesForKeys(roots, ["price", "retailPrice", "minPrice", "offerPrice", "salePrice", "priceValue"]);
  for (const value of values) {
    const candidate = value && typeof value === "object" ? (value.price || value.value || value.minPrice) : value;
    const parsed = numericValue(candidate);
    if (parsed != null && parsed < 100000000) return parsed;
  }
  const match = html.match(/["'](?:retailPrice|offerPrice|minPrice|price)["']\s*:\s*["']?(\d+(?:\.\d+)?)/i);
  return match ? numericValue(match[1]) : null;
}
function measure(value, dimension) {
  if (value == null) return null;
  if (typeof value === "object") {
    const amount = value.value ?? value.amount ?? value.weight ?? value.size;
    const unit = value.unit ?? value.measureUnit ?? value.unitName ?? "";
    if (amount != null) value = String(amount) + " " + String(unit);
  }
  const match = String(value).replace(/,/g, "").match(/(\d+(?:\.\d+)?)\s*(kg|公斤|千克|g|克|cm|厘米|mm|毫米|m|米)/i);
  if (!match) return null;
  const n = Number(match[1]), unit = match[2].toLowerCase();
  if (dimension === "weight") {
    if (unit === "kg" || unit === "公斤" || unit === "千克") return n;
    if (unit === "g" || unit === "克") return n / 1000;
    return null;
  }
  if (unit === "cm" || unit === "厘米") return n;
  if (unit === "mm" || unit === "毫米") return n / 10;
  if (unit === "m" || unit === "米") return n * 100;
  return null;
}
function firstMeasure(roots, keys, kind) {
  for (const value of valuesForKeys(roots, keys)) {
    const parsed = measure(value, kind);
    if (parsed != null && parsed > 0 && parsed < (kind === "weight" ? 10000 : 100000)) return parsed;
  }
  return null;
}
function variantsFrom(roots) {
  const values = valuesForKeys(roots, ["skuList", "skuProps", "skuPropertyList", "productAttributes", "skuSpecList", "skuMap"]);
  for (const value of values) {
    if (Array.isArray(value) && value.length) return value.slice(0, 100);
    if (value && typeof value === "object") return Object.entries(value).slice(0, 100).map(([key, val]) => ({ name: key, value: val }));
  }
  return [];
}
function categoryGuess(text) {
  const s = String(text || "").toLowerCase();
  const match = (terms) => terms.some(term => s.includes(term));
  if (match(["玩具","积木","毛绒","拼图","toy","building block","doll"])) return "Toys & kids";
  if (match(["家用电器","小家电","电饭煲","吸尘器","风扇","空气炸锅","appliance","home appliance"])) return "Home appliances";
  if (match(["厨房","餐具","锅","刀具","收纳盒","kitchen","cookware"])) return "Kitchen & dining";
  if (match(["手机","数码","电子","蓝牙","耳机","充电器","数据线","phone","gadget","electronic"])) return "Gadgets & electronics";
  if (match(["女包","男包","服装","鞋","帽","饰品","fashion","bag","clothing"])) return "Fashion";
  if (match(["美妆","化妆","护肤","美容","makeup","beauty"])) return "Beauty & personal care";
  if (match(["婴儿","儿童","宝宝","母婴","baby","kids"])) return "Baby & kids";
  if (match(["汽车","车载","汽车用品","car accessory","automotive"])) return "Automotive";
  if (match(["运动","健身","瑜伽","露营","sports","fitness"])) return "Sports & outdoors";
  if (match(["工具","五金","螺丝","hardware","tool"])) return "Tools & hardware";
  if (match(["办公","文具","笔","office","stationery"])) return "Office supplies";
  if (match(["家居","日用品","灯","清洁","home","household"])) return "Home essentials";
  return "Other";
}
function parseJsonRoots(html) {
  const roots = [];
  const scripts = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
  const seen = new Set();
  for (const script of scripts) {
    if (!/(application\/ld\+json|__|offer|product|sku|detail|context)/i.test(script.slice(0, 800))) continue;
    const body = script.replace(/^<script\b[^>]*>/i, "").replace(/<\/script>$/i, "").trim();
    const addJson = candidate => {
      if (!candidate || candidate.length > 1500000 || seen.has(candidate)) return;
      seen.add(candidate);
      try { roots.push(JSON.parse(candidate)); } catch (_) {}
    };
    addJson(body);
    const assigned = body.match(/(?:window\.)?(?:context|__INIT_DATA__|__OFFER_DATA__|__PAGE_DATA__|offerData)\s*=\s*/i);
    const scanStarts = [];
    if (assigned) {
      const start = body.indexOf("{", assigned.index + assigned[0].length);
      if (start >= 0) scanStarts.push(start);
    }
    for (let i = 0; i < body.length && scanStarts.length < 20; i++) {
      if (body[i] === "{") scanStarts.push(i);
    }
    for (const start of [...new Set(scanStarts)]) {
      let depth = 0, quoted = false, escaped = false;
      for (let i = start; i < body.length && i - start <= 1500000; i++) {
        const ch = body[i];
        if (quoted) {
          if (escaped) escaped = false;
          else if (ch === "\\") escaped = true;
          else if (ch === '"') quoted = false;
          continue;
        }
        if (ch === '"') { quoted = true; continue; }
        if (ch === "{") depth++;
        else if (ch === "}") {
          depth--;
          if (depth === 0) { addJson(body.slice(start, i + 1)); break; }
        }
      }
      if (roots.length >= 12) break;
    }
    if (roots.length >= 12) break;
  }
  return roots;
}
function collectImages(roots, html, meta) {
  const images = [];
  const add = value => {
    if (Array.isArray(value)) {
      value.forEach(add);
      return;
    }
    if (typeof value === "string") {
      let candidate = decodeHtml(value).trim()
        .replace(/\\u002f/gi, "/")
        .replace(/\\u003a/gi, ":")
        .replace(/\\\//g, "/")
        .replace(/\\u0026/gi, "&")
        .replace(/^[\s"']+|[\s"']+$/g, "");
      if (/^(?:img\/ibank\/|\/img\/ibank\/)/i.test(candidate)) {
        candidate = "https://cbu01.alicdn.com/" + candidate.replace(/^\//, "");
      }
      const url = safeImage(candidate);
      if (url && !images.includes(url)) images.push(url);
      return;
    }
    if (value && typeof value === "object") {
      for (const [key, nested] of Object.entries(value)) {
        if (/image|img|pic|photo|picture|url|src/i.test(key)) add(nested);
      }
    }
  };

  add(meta["og:image"]);
  add(meta["twitter:image"]);
  add(meta["image"]);

  for (const root of roots) {
    for (const value of valuesForKeys([root], [
      "images", "image", "offerPicUrl", "offerPicURL", "offerPicUrlList",
      "offerPics", "imageList", "productImages", "picUrl", "imageUrl",
      "mainImage", "gallery", "skuImageMap", "skuImageUrl", "pic"
    ])) add(value);
  }

  // 1688 often stores pictures in lazy-loaded attributes or escaped JSON URLs.
  const decoded = decodeHtml(html)
    .replace(/\\u002f/gi, "/")
    .replace(/\\u003a/gi, ":")
    .replace(/\\\//g, "/")
    .replace(/\\u0026/gi, "&");
  const imageTags = decoded.match(/<img\b[^>]*>/gi) || [];
  for (const tag of imageTags) {
    const attrs = tag.matchAll(/\b(?:src|srcset|data-src|data-lazy-src|data-original|data-ks-lazyload|data-zoom-image|data-img|data-img-src|data-big|data-url)\s*=\s*(["'])(.*?)\1/gi);
    for (const match of attrs) {
      if (match[0].toLowerCase().includes("srcset")) {
        match[2].split(",").forEach(part => add(part.trim().split(/\s+/)[0]));
      } else {
        add(match[2]);
      }
    }
  }

  const matches = decoded.match(/(?:https?:)?\/\/[a-z0-9.-]*alicdn\.com\/[^"'<>\\\s]+/gi) || [];
  matches.forEach(add);
  return images.slice(0, 12);
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed." });
  if (process.env.VERCEL_ENV !== "preview" || !process.env.MARKETPLACE_CATALOG_ADMIN_TOKEN) {
    return res.status(404).json({ error: "The private Marketplace link importer is only available in the protected preview." });
  }
  let target;
  try { target = normalizePageUrl(req.body && req.body.url); }
  catch (error) { return res.status(400).json({ error: error.message }); }

  try {
    const response = await fetch(target.url, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(25000),
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9,zh-CN;q=0.4",
        "Referer": "https://www.1688.com/"
      }
    });
    const finalUrl = new URL(response.url || target.url);
    if (finalUrl.protocol !== "https:" || (finalUrl.port && finalUrl.port !== "443") || !allowedHost(finalUrl.hostname)) return res.status(400).json({ error: "The 1688 link redirected outside 1688. Import stopped for safety." });
    const finalOfferId = (finalUrl.pathname.match(/\/offer\/(\d+)\.html?/i) || [])[1];
    const offerId = target.offerId || finalOfferId || "";
    if (!offerId) return res.status(400).json({ error: "1688 did not redirect this share link to a product page. Copy the product's full 1688 link and try again." });
    const declaredLength = Number(response.headers.get("content-length") || 0);
    if (declaredLength > 12000000) return res.status(413).json({ error: "The supplier page is too large for the automatic reader." });
    if (!response.ok) return res.status(502).json({ error: "1688 did not allow the product page to be read right now (HTTP " + response.status + "). You can still enter the supplier details manually." });
    const html = await response.text();
    if (!html || html.length > 12000000) return res.status(502).json({ error: "The 1688 page was empty or too large to inspect." });
    const meta = metaTags(html);
    const roots = parseJsonRoots(html);
    const rawTitle = firstText(valuesForKeys(roots, ["subject", "title", "productTitle", "offerTitle", "name"])) ||
      cleanText(meta["og:title"] || meta["twitter:title"] || ((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || ""));
    const rawDescription = firstText(valuesForKeys(roots, ["description", "productDescription", "detail"])) ||
      cleanText(meta["og:description"] || meta["description"] || "");
    const imageUrls = collectImages(roots, html, meta);
    const videoUrls = collectVideos(roots, html);
    const supplierPrice = firstPrice(roots, html);
    const minQty = numericValue(firstText(valuesForKeys(roots, ["minOrderQuantity", "beginAmount", "batchNumber", "quantityBegin", "startQuantity"])));
    const weight = firstMeasure(roots, ["packageWeight", "packedWeight", "grossWeight", "logisticsWeight", "物流重量", "包装重量", "毛重"], "weight");
    const length = firstMeasure(roots, ["packageLength", "package_length", "packedLength", "包装长"], "length");
    const width = firstMeasure(roots, ["packageWidth", "package_width", "packedWidth", "包装宽"], "length");
    const height = firstMeasure(roots, ["packageHeight", "package_height", "packedHeight", "包装高"], "length");
    const rawShopName = firstText(valuesForKeys(roots, ["shopName", "sellerName", "companyName", "supplierName"]));
    const rawVariants = skuRowsFrom(roots);
    const rawQualityEvidence = qualityEvidenceFrom(roots);
    const [title, description, shopName, translatedVariants, supplierQualityData] = await Promise.all([
      translateOptionalToEnglish(rawTitle),
      translateOptionalToEnglish(rawDescription.slice(0, 5000)),
      translateOptionalToEnglish(rawShopName),
      translateTreeToEnglish(rawVariants),
      translateTreeToEnglish(rawQualityEvidence)
    ]);
    const variants = Array.isArray(translatedVariants) ? translatedVariants.filter(row =>
      row && typeof row === "object" &&
      (!Array.isArray(row.attributes) || row.attributes.some(attribute => attribute && attribute.value))
    ) : [];
    const categoryText = [rawTitle, title, description, firstText(valuesForKeys(roots, ["categoryName", "category", "productCategory"]))].filter(Boolean).join(" ");
    const category = categoryGuess(categoryText);
    const englishFieldsMissing = [];
    if (hasChinese(rawTitle) && !title) englishFieldsMissing.push("product title");
    if (hasChinese(rawDescription) && !description) englishFieldsMissing.push("description");
    if (hasChinese(rawShopName) && !shopName) englishFieldsMissing.push("supplier name");
    if (hasChinese(JSON.stringify(rawVariants)) && !variants.length) englishFieldsMissing.push("colour/size variants");
    if (hasChinese(JSON.stringify(rawQualityEvidence)) && !Object.keys(supplierQualityData || {}).length) englishFieldsMissing.push("supplier quality information");

    const challenge = /(验证码|访问验证|访问受限|安全验证|captcha|robot check|请登录)/i.test(html.slice(0, 150000));
    const anySourceData = Boolean(rawTitle || rawDescription || rawShopName || imageUrls.length || videoUrls.length ||
      supplierPrice != null || rawVariants.length || minQty != null);
    if (!anySourceData && challenge) {
      return res.status(422).json({ error: "1688 is showing a verification page instead of the product. Open the link yourself and try again later, or fill the product details manually." });
    }
    if (!anySourceData) {
      return res.status(422).json({ error: "1688 did not expose product information to the automatic reader. The link is valid, but the page needs manual entry." });
    }
    return res.status(200).json({
      product: {
        offerId,
        supplier_url: finalUrl.href,
        title: title || "",
        description: description || "",
        image_url: imageUrls[0] || "",
        gallery_urls: imageUrls.slice(1),
        video_url: videoUrls[0] || "",
        video_urls: videoUrls,
        supplier_price_rmb: supplierPrice,
        minimum_order_quantity: minQty,
        variants,
        supplier_shop_name: shopName || "",
        supplier_quality_data: supplierQualityData,
        package_weight_kg: weight,
        package_length_cm: length,
        package_width_cm: width,
        package_height_cm: height,
        package_weight_source: weight == null ? null : "1688 listing",
        category
      },
      extraction: {
        title: !!title,
        english_translation: englishFieldsMissing.length === 0,
        english_fields_missing: englishFieldsMissing,
        quality_evidence_items: Object.keys(supplierQualityData || {}).length,
        photos: imageUrls.length,
        videos: videoUrls.length,
        supplier_price: supplierPrice != null,
        variants: variants.length,
        minimum_order_quantity: minQty != null,
        weight: weight != null,
        dimensions: [length, width, height].filter(v => v != null).length
      }
    });
  } catch (error) {
    const timedOut = String(error && error.name) === "TimeoutError";
    const message = String(error && error.message || "");
    const translationError = /English translation could not be confirmed|Some supplier details could not be translated/i.test(message);
    return res.status(502).json({
      error: translationError ? message : (timedOut ? "1688 took too long to respond. Try the link again later." : "Could not read this 1688 product page. It may be blocked or require sign-in.")
    });
  }
};
