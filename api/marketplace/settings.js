function config() {
  const url = process.env.MARKETPLACE_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.MARKETPLACE_SUPABASE_SERVICE_ROLE_KEY || process.env.MARKETPLACE_SUPABASE_ANON_KEY;
  if (!url || !key) throw new Error("Marketplace database is not configured on this preview.");
  return { url: url.replace(/\/$/, ""), key };
}

function isProtectedPreview() {
  return process.env.VERCEL_ENV === "preview" && !!process.env.MARKETPLACE_CATALOG_ADMIN_TOKEN;
}

async function request(path, method, body) {
  const c = config();
  const token = process.env.MARKETPLACE_CATALOG_ADMIN_TOKEN;
  const response = await fetch(c.url + "/rest/v1/" + path, {
    method,
    headers: {
      apikey: c.key,
      Authorization: "Bearer " + c.key,
      "Content-Type": "application/json",
      "Accept-Profile": "marketplace",
      "Content-Profile": "marketplace",
      "x-marketplace-admin-token": token,
      Prefer: method === "POST" ? "resolution=merge-duplicates,return=representation" : "return=representation"
    },
    body: body ? JSON.stringify(body) : undefined
  });
  const raw = await response.text();
  if (!response.ok) throw new Error("Marketplace settings request failed (" + response.status + ").");
  return raw ? JSON.parse(raw) : null;
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  if (!isProtectedPreview()) {
    return res.status(404).json({ error: "Marketplace admin settings are available only on the protected preview." });
  }
  try {
    if (req.method === "GET") {
      const rows = await request("store_settings?select=exchange_rate_ngn_per_rmb,updated_at&id=eq.1&limit=1", "GET");
      const rate = rows && rows[0] ? Number(rows[0].exchange_rate_ngn_per_rmb) : null;
      return res.status(200).json({ exchange_rate_ngn_per_rmb: Number.isFinite(rate) && rate > 0 ? rate : null });
    }
    if (req.method === "POST") {
      const rate = Number((req.body || {}).exchange_rate_ngn_per_rmb);
      if (!Number.isFinite(rate) || rate <= 0 || rate > 1000000) {
        return res.status(400).json({ error: "Enter a positive, valid RMB-to-NGN exchange rate." });
      }
      const rows = await request("store_settings?on_conflict=id", "POST", {
        id: 1,
        exchange_rate_ngn_per_rmb: rate,
        updated_at: new Date().toISOString()
      });
      return res.status(200).json({ exchange_rate_ngn_per_rmb: rows && rows[0] ? Number(rows[0].exchange_rate_ngn_per_rmb) : rate });
    }
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed." });
  } catch (error) {
    return res.status(503).json({ error: error.message || "Marketplace settings are temporarily unavailable." });
  }
};