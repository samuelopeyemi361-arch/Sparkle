const https = require("https");

function requestJson(url, apiKey, body) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const payload = JSON.stringify(body);
    const req = https.request({
      hostname: target.hostname,
      path: target.pathname + target.search,
      method: "POST",
      headers: {
        "Authorization": "Bearer " + apiKey,
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Content-Length": Buffer.byteLength(payload)
      },
      timeout: 60000
    }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        let parsed;
        try { parsed = JSON.parse(data); } catch (_) { return reject(new Error("1688 provider returned an unreadable response")); }
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error("1688 provider request failed with HTTP " + res.statusCode));
        }
        if (parsed && parsed.code !== undefined && Number(parsed.code) !== 0) {
          return reject(new Error("1688 provider rejected the search request."));
        }
        resolve(parsed && parsed.data !== undefined ? parsed.data : parsed);
      });
    });
    req.on("timeout", () => req.destroy(new Error("1688 provider request timed out")));
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  if (process.env.VERCEL_ENV !== "preview" || !process.env.MARKETPLACE_CATALOG_ADMIN_TOKEN) {
    return res.status(404).json({ error: "The private 1688 importer is available only on the protected preview." });
  }

  const apiKey = String(req.headers["x-nexscope-api-key"] || process.env.NEXSCOPE_API_KEY || "").trim();
  if (!apiKey || apiKey.length > 300) {
    return res.status(503).json({ error: "Paste your Nexscope API key in the private importer. No paid request was sent." });
  }
  const keyword = String((req.body && req.body.keyword) || "").trim();
  if (!keyword || keyword.length > 50) {
    return res.status(400).json({ error: "Enter a Simplified Chinese product keyword (maximum 50 characters)." });
  }
  const pageIndex = Math.max(1, Math.min(100, Number(req.body && req.body.pageIndex) || 1));
  const pageSize = Math.max(1, Math.min(20, Number(req.body && req.body.pageSize) || 20));

  try {
    const data = await requestJson("https://api.nexscope.ai/dl/productSearch", apiKey, {
      keyWord: keyword,
      pageIndex,
      pageSize,
      cycle: "30",
      searchType: 1,
      sortField: "orderCount30d"
    });
    return res.status(200).json({ data, pageIndex, pageSize });
  } catch (error) {
    return res.status(502).json({ error: error.message || "1688 search provider is temporarily unavailable." });
  }
};