function config() {
  const url = process.env.MARKETPLACE_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.MARKETPLACE_SUPABASE_SERVICE_ROLE_KEY || process.env.MARKETPLACE_SUPABASE_ANON_KEY;
  if (!url || !key) throw new Error("Marketplace database is not configured.");
  return { url: url.replace(/\/$/, ""), key };
}

module.exports = async function handler(req, res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  res.setHeader("Cache-Control", "public, s-maxage=60, stale-while-revalidate=300");
  if (req.method !== "GET") {
    res.setHeader("Allow", "GET");
    return res.status(405).json({ error: "Method not allowed." });
  }
  try {
    const c = config();
    const response = await fetch(
      c.url + "/rest/v1/categories?select=id,slug,name,parent_id,sort_order&is_active=eq.true&order=sort_order.asc,name.asc&limit=200",
      {
        headers: {
          apikey: c.key,
          Authorization: "Bearer " + c.key,
          "Accept-Profile": "marketplace"
        }
      }
    );
    if (!response.ok) throw new Error("Marketplace categories are temporarily unavailable.");
    const categories = await response.json();
    return res.status(200).json({ categories: Array.isArray(categories) ? categories : [] });
  } catch (error) {
    return res.status(503).json({ error: error.message || "Marketplace categories are temporarily unavailable." });
  }
};
