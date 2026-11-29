const status = document.getElementById("status");
const summary = document.getElementById("summary");
const preview = document.getElementById("preview");
let latest = null;
async function load() {
  const result = await chrome.storage.local.get(["latest1688Capture"]);
  latest = result.latest1688Capture || null;
  if (!latest) return;
  status.textContent = "Capture saved locally";
  summary.textContent = [latest.title || "Untitled product", latest.offerId ? "Offer " + latest.offerId : "Offer ID not detected", (latest.supplierImages || []).length + " images", (latest.videos || []).length + " videos", latest.stateAvailable ? "Page state found" : "No known page state"].join(" • ");
  preview.textContent = JSON.stringify(latest, null, 2).slice(0, 18000);
}
document.getElementById("copy").addEventListener("click", async () => {
  if (!latest) return;
  await navigator.clipboard.writeText(JSON.stringify(latest, null, 2));
  status.textContent = "JSON copied";
});
document.getElementById("download").addEventListener("click", () => {
  if (!latest) return;
  const blob = new Blob([JSON.stringify(latest, null, 2)], {type:"application/json"});
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = "thesparkle-1688-capture-" + (latest.offerId || "product") + ".json";
  a.click(); URL.revokeObjectURL(url);
});
load();