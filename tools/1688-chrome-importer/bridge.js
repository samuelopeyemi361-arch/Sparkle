(() => {
  "use strict";
  window.addEventListener("sparkle1688:capture-result", event => {
    const payload = event.detail;
    if (!payload || typeof payload !== "object" || !payload.sourceUrl ||
        !/^(https?:\\/\\/)([^/]+\\.)?1688\\.com\\//i.test(payload.sourceUrl)) return;
    chrome.storage.local.set({ latest1688Capture: payload, latest1688CaptureSavedAt: Date.now() });
  });
})();