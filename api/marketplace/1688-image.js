module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "public, max-age=1800, s-maxage=3600");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  if (req.method !== "GET") return res.status(405).end("Method not allowed");
  if (process.env.VERCEL_ENV !== "preview" || !process.env.MARKETPLACE_CATALOG_ADMIN_TOKEN) {
    return res.status(404).end("Not found");
  }

  let source;
  try {
    source = new URL(String(req.query && req.query.url || ""));
  } catch (_) {
    return res.status(400).end("Invalid image URL");
  }
  const host = source.hostname.toLowerCase();
  if (source.protocol !== "https:" || (source.port && source.port !== "443") ||
      !(host === "alicdn.com" || host.endsWith(".alicdn.com")) ||
      !(/(?:\/img(?:extra)?\/|\/ibank\/|\/image\/|\/pic\/|\/kf\/)/i.test(source.pathname) || /\.(?:jpe?g|png|webp)$/i.test(source.pathname))) {
    return res.status(400).end("Only 1688 product CDN images are allowed");
  }

  try {
    const upstream = await fetch(source.href, {
      method: "GET",
      redirect: "follow",
      signal: AbortSignal.timeout(15000),
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36",
        "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        "Referer": "https://detail.1688.com/",
        "Origin": "https://detail.1688.com"
      }
    });
    const finalUrl = new URL(upstream.url || source.href);
    const finalHost = finalUrl.hostname.toLowerCase();
    if (finalUrl.protocol !== "https:" ||
        !(finalHost === "alicdn.com" || finalHost.endsWith(".alicdn.com"))) {
      return res.status(502).end("Image host redirect was blocked");
    }
    if (!upstream.ok) return res.status(502).end("1688 image could not be fetched");
    const type = String(upstream.headers.get("content-type") || "").split(";")[0].toLowerCase();
    if (!["image/jpeg", "image/png", "image/webp"].includes(type)) {
      return res.status(415).end("Supplier URL did not return a supported image");
    }
    const bytes = Buffer.from(await upstream.arrayBuffer());
    if (!bytes.length || bytes.length > 8 * 1024 * 1024) {
      return res.status(413).end("Supplier image is empty or too large");
    }
    res.setHeader("Content-Type", type);
    res.setHeader("Content-Length", String(bytes.length));
    res.setHeader("Content-Disposition", "inline");
    return res.status(200).send(bytes);
  } catch (_) {
    return res.status(502).end("Could not load the 1688 product photo");
  }
};
