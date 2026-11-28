const crypto = require("crypto");

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed." });
  }
  const expected = process.env.MARKETPLACE_CATALOG_ADMIN_TOKEN;
  const authorization = String(req.headers.authorization || "");
  const supplied = authorization.toLowerCase().startsWith("bearer ") ? authorization.slice(7).trim() : authorization.trim();
  if (!expected || !safeEqual(supplied, expected)) {
    return res.status(401).json({ error: "Admin access required." });
  }
  const imageUrl = String((req.body || {}).image_url || "").trim();
  if (!imageUrl || imageUrl.length > 4096) {
    return res.status(400).json({ error: "A valid supplier image URL is required." });
  }
  let base = String(process.env.MARKETPLACE_SUPABASE_URL || "");
  if (base.endsWith("/")) base = base.slice(0, -1);
  if (!base) return res.status(503).json({ error: "Marketplace storage is not configured." });
  try {
    const response = await fetch(base + "/functions/v1/marketplace-image-import", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-marketplace-admin-token": expected },
      body: JSON.stringify({ image_url: imageUrl })
    });
    const payload = await response.json().catch(() => ({}));
    return res.status(response.status).json(payload);
  } catch (_) {
    return res.status(502).json({ error: "Marketplace image storage is temporarily unavailable." });
  }
};
