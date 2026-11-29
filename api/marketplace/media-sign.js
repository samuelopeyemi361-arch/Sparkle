function config() {
  const url = process.env.MARKETPLACE_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.MARKETPLACE_SUPABASE_ANON_KEY;
  if (!url || !key) throw new Error("Marketplace upload gateway is not configured.");
  return { url: url.replace(/\/$/, ""), key };
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed." });
  }
  if (process.env.VERCEL_ENV !== "preview") {
    return res.status(404).json({ error: "Manual media uploads are available only on the protected Marketplace preview." });
  }
  const adminToken = process.env.MARKETPLACE_CATALOG_ADMIN_TOKEN;
  if (!adminToken) return res.status(503).json({ error: "Marketplace admin upload access is not configured." });

  try {
    const c = config();
    const response = await fetch(c.url + "/functions/v1/marketplace-media-sign", {
      method: "POST",
      headers: {
        apikey: c.key,
        Authorization: "Bearer " + c.key,
        "Content-Type": "application/json",
        "x-marketplace-admin-token": adminToken
      },
      body: JSON.stringify(req.body || {})
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) return res.status(response.status).json({ error: result.error || "Could not prepare the media upload." });
    return res.status(200).json(result);
  } catch (error) {
    return res.status(503).json({ error: error.message || "Media upload is temporarily unavailable." });
  }
};
