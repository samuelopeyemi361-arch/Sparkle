const https = require("https");
const crypto = require("crypto");

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ""));
  const right = Buffer.from(String(b || ""));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function postJson(url, key, body) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const payload = JSON.stringify(body);
    const req = https.request({
      hostname: target.hostname,
      path: target.pathname + target.search,
      method: "POST",
      headers: {
        "Authorization": "Bearer " + key,
        "Content-Type": "application/json",
        "Accept": "application/json",
        "Content-Length": Buffer.byteLength(payload)
      },
      timeout: 60000
    }, response => {
      let raw = "";
      response.setEncoding("utf8");
      response.on("data", chunk => raw += chunk);
      response.on("end", () => {
        let json;
        try { json = JSON.parse(raw); } catch (_) { return reject(new Error("Product detail provider returned unreadable data")); }
        if (response.statusCode < 200 || response.statusCode >= 300) {
          return reject(new Error("Product detail provider HTTP " + response.statusCode));
        }
        if (json && json.code !== undefined && Number(json.code) !== 0) {
          return reject(new Error("1688 provider rejected the product detail request."));
        }
        resolve(json && json.data !== undefined ? json.data : json);
      });
    });
    req.on("timeout", () => req.destroy(new Error("Product detail request timed out")));
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });
  const expected = process.env.MARKETPLACE_CATALOG_ADMIN_TOKEN;
  const authorization = String(req.headers.authorization || "");
  const supplied = authorization.toLowerCase().startsWith("bearer ") ? authorization.slice(7).trim() : "";
  if (!expected || !safeEqual(supplied, expected)) {
    return res.status(401).json({ error: "Marketplace admin access required." });
  }
  const apiKey = process.env.NEXSCOPE_API_KEY;
  if (!apiKey) return res.status(503).json({ error: "No 1688 data provider is configured. No paid API request was sent." });
  const offerId = String((req.body && req.body.offerId) || "").trim();
  if (!/^\d{5,20}$/.test(offerId)) return res.status(400).json({ error: "A valid 1688 offer ID is required." });
  try {
    const data = await postJson("https://api.nexscope.ai/alibaba1688/productDetail", apiKey, {
      offerId,
      currency: "CNY"
    });
    return res.status(200).json({ data });
  } catch (error) {
    return res.status(502).json({ error: error.message || "1688 product detail lookup failed." });
  }
};