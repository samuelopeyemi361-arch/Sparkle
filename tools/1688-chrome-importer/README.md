# TheSparkle 1688 Product Capture — proof of concept

This is a private, local-only Chrome Extension (Manifest V3) to test whether product data visible in an administrator's logged-in 1688 browser can be captured.

## Install in desktop Chrome

1. Download this folder from the repository, or use the repository's ZIP download and extract it.
2. Open `chrome://extensions`.
3. Enable **Developer mode**.
4. Choose **Load unpacked** and select this `1688-chrome-importer` folder.
5. Open a 1688 product detail page while logged in.
6. Click **Capture for TheSparkle** near the bottom-right of the product page.
7. Open the extension popup to inspect, copy or download the JSON capture.

## What this first version does

- Reads a small set of possible page-state globals when present.
- Collects visible image and video URLs as a fallback.
- Records the page URL, title and offer ID when detectable.
- Stores the capture only in Chrome's local extension storage.
- Does not transmit browser cookies, credentials or product data to a server.
- Does not create or publish a Marketplace product.

## Important limitations

This is an extraction experiment, not a finished importer. 1688 page structures and internal state names can vary. The captured raw state may contain unrelated page data and must be reviewed before sharing. The extension does not claim to have extracted all SKU combinations, prices, videos or supplier information. The first test must compare its output against the actual 1688 page manually.

Use only data and media you are authorized to access and reuse, and follow 1688's applicable terms. Do not use this extension to bypass access controls or automate CAPTCHA solving.
