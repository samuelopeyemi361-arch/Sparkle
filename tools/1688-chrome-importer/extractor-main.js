(() => {
  "use strict";
  if (window.__sparkle1688CaptureInstalled) return;
  window.__sparkle1688CaptureInstalled = true;

  const unique = values => [...new Set(values.filter(Boolean))];
  const clean = value => String(value || "").trim();
  const absolute = value => {
    try { return new URL(value, location.href).href; } catch (_) { return ""; }
  };
  const collectStrings = (root, predicate, limit = 250) => {
    const found = [];
    const seen = new WeakSet();
    const visit = (value, depth) => {
      if (found.length >= limit || depth > 9 || value == null) return;
      if (typeof value === "string") {
        if (predicate(value)) found.push(value);
        return;
      }
      if (typeof value !== "object" || seen.has(value)) return;
      seen.add(value);
      if (Array.isArray(value)) value.slice(0, 500).forEach(v => visit(v, depth + 1));
      else Object.keys(value).slice(0, 500).forEach(k => visit(value[k], depth + 1));
    };
    visit(root, 0);
    return found;
  };
  const readState = () => {
    const candidates = [];
    for (const key of ["__INIT_DATA", "iDetailData", "__INITIAL_STATE__", "__GLOBAL_DATA__"]) {
      try { if (window[key] && typeof window[key] === "object") candidates.push({ key, value: window[key] }); } catch (_) {}
    }
    return candidates;
  };
  const capture = () => {
    const states = readState();
    const stateImages = states.flatMap(s => collectStrings(s.value, v => /https?:\\/\\//i.test(v) && /\\.(?:jpe?g|png|webp)(?:[?#]|$)/i.test(v)));
    const stateVideos = states.flatMap(s => collectStrings(s.value, v => /https?:\\/\\//i.test(v) && /\\.(?:mp4|m3u8)(?:[?#]|$)/i.test(v)));
    const domImages = [...document.querySelectorAll("img")]
      .map(img => img.currentSrc || img.src || img.getAttribute("data-src"))
      .filter(Boolean);
    const domVideos = [...document.querySelectorAll("video, video source")]
      .map(el => el.currentSrc || el.src || el.getAttribute("src"))
      .filter(Boolean);
    const imageUrls = unique([...stateImages, ...domImages].map(absolute))
      .filter(url => /alicdn\\.com|1688\\.com/i.test(url) && !/\\b(?:logo|icon|avatar)\\b/i.test(url))
      .slice(0, 80);
    const videoUrls = unique([...stateVideos, ...domVideos].map(absolute)).slice(0, 20);
    const title = clean(document.querySelector("h1")?.textContent) ||
      clean(document.querySelector('meta[property="og:title"]')?.content) ||
      clean(document.title);
    const offerMatch = location.href.match(/offer\\/(\\d+)/i) || location.href.match(/offerId=(\\d+)/i);
    const payload = {
      capturedAt: new Date().toISOString(),
      sourceUrl: location.href,
      offerId: offerMatch ? offerMatch[1] : null,
      title,
      pageLanguage: document.documentElement.lang || null,
      supplierImages: imageUrls,
      videos: videoUrls,
      stateSources: states.map(s => s.key),
      stateAvailable: states.length > 0,
      rawState: states.length ? states.map(s => ({ source: s.key, data: s.value })) : null,
      extractionNotes: [
        states.length ? "Page JavaScript state was found; inspect rawState for product/SKU fields." : "Known page-state globals were not found; DOM fallback was used.",
        "This proof of concept does not claim that every SKU, price, video or supplier field was extracted."
      ]
    };
    return payload;
  };

  const button = document.createElement("button");
  button.type = "button";
  button.textContent = "Capture for TheSparkle";
  Object.assign(button.style, {
    position: "fixed", right: "18px", bottom: "24px", zIndex: "2147483647",
    padding: "12px 16px", border: "0", borderRadius: "10px",
    background: "#17243c", color: "#fff", font: "600 13px Arial",
    boxShadow: "0 4px 18px #0003", cursor: "pointer"
  });
  button.addEventListener("click", () => {
    const data = capture();
    window.dispatchEvent(new CustomEvent("sparkle1688:capture-result", { detail: data }));
    button.textContent = "Captured — open extension";
    button.style.background = "#18794e";
    setTimeout(() => { button.textContent = "Capture for TheSparkle"; button.style.background = "#17243c"; }, 2500);
  });
  (document.body || document.documentElement).appendChild(button);
})();