const crypto = require("crypto");

function config() {
  const url = process.env.MARKETPLACE_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.MARKETPLACE_SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Marketplace storage upload is not configured with its private service credential.");
  return { url: url.replace(/\\/$/, ""), key };
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed." });
  }
  if (process.env.VERCEL_ENV !== "preview" || !process.env.MARKETPLACE_CATALOG_ADMIN_TOKEN) {
    return res.status(404).json({ error: "Manual media uploads are available only on the protected Marketplace preview." });
  }

  const p = req.body || {};
  const kind = p.kind === "video" ? "video" : "image";
  const type = String(p.type || "").toLowerCase();
  const size = Number(p.size);
  const allowed = kind === "video"
    ? ["video/mp4", "video/webm", "video/quicktime"]
    : ["image/jpeg", "image/png", "image/webp"];
  const maxSize = kind === "video" ? 25 * 1024 * 1024 : 5 * 1024 * 1024;
  if (!allowed.includes(type)) return res.status(400).json({ error: "This file type is not supported." });
  if (!Number.isFinite(size) || size <= 0 || size > maxSize) {
    return res.status(400).json({ error: kind === "video" ? "Each video must be 25 MB or smaller." : "Each photo must be 5 MB or smaller." });
  }

  try {
    const c = config();
    const bucket = kind === "video" ? "marketplace-product-videos" : "marketplace-products";
    const ext = ({ "image/jpeg":"jpg", "image/png":"png", "image/webp":"webp", "video/mp4":"mp4", "video/webm":"webm", "video/quicktime":"mov" })[type];
    const path = "manual/" + crypto.randomUUID() + "." + ext;
    const signed = await fetch(c.url + "/storage/v1/object/upload/sign/" + bucket + "/" + path, {
      method: "POST",
      headers: { apikey: c.key, Authorization: "Bearer " + c.key, "Content-Type": "application/json" },
      body: JSON.stringify({})
    });
    const data = await signed.json().catch(() => ({}));
    if (!signed.ok || !data.token) {
      return res.status(502).json({ error: "Could not prepare secure media upload. " + (data.message || data.error || "") });
    }
    return res.status(200).json({
      upload_url: c.url + "/storage/v1/object/upload/sign/" + bucket + "/" + path + "?token=" + encodeURIComponent(data.token),
      public_url: c.url + "/storage/v1/object/public/" + bucket + "/" + path,
      content_type: type
    });
  } catch (error) {
    return res.status(503).json({ error: error.message || "Media upload is temporarily unavailable." });
  }
};
