#!/usr/bin/env python3
"""Static validation for Sparkle's single-file frontend."""
from html.parser import HTMLParser
from pathlib import Path
import json
import subprocess
import tempfile
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
HTML = ROOT / "index.html"

class Scripts(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=False)
        self.current = None
        self.items = []
    def handle_starttag(self, tag, attrs):
        if tag.lower() != "script":
            return
        attrs = dict(attrs)
        if attrs.get("src"):
            self.current = None
            return
        kind = (attrs.get("type") or "").lower().strip()
        if kind in {"application/ld+json", "application/json", "importmap", "speculationrules"}:
            self.current = None
            return
        self.current = {"kind": kind, "text": ""}
        self.items.append(self.current)
    def handle_data(self, data):
        if self.current is not None:
            self.current["text"] += data
    def handle_endtag(self, tag):
        if tag.lower() == "script":
            self.current = None

def main():
    html = HTML.read_text(encoding="utf-8")
    checked = 0
    for html_path in (HTML, ROOT / "support-inbox.html"):
        if not html_path.is_file():
            raise SystemExit(f"Required HTML file is missing: {html_path.name}")
        parser = Scripts()
        parser.feed(html_path.read_text(encoding="utf-8"))
        for index, item in enumerate(parser.items, 1):
            code = item["text"].strip()
            if not code:
                continue
            suffix = ".mjs" if item["kind"] == "module" else ".js"
            with tempfile.NamedTemporaryFile("w", encoding="utf-8", suffix=suffix) as temp:
                temp.write(code)
                temp.flush()
                result = subprocess.run(["node", "--check", temp.name], text=True, capture_output=True)
            if result.returncode:
                raise SystemExit(f"{html_path.name} inline script {index} failed syntax check:\n{result.stderr}")
            checked += 1

    # Validate the separately loaded GSubz catalogue script too. It contains
    # the live Gift Cards and Games catalogue logic and is not an inline script.
    catalogue_script = ROOT / "games-app-gift-cards.js"
    if not catalogue_script.is_file():
        raise SystemExit("GSubz games and gift-card catalogue script is missing")
    result = subprocess.run(
        ["node", "--check", str(catalogue_script)],
        text=True,
        capture_output=True,
    )
    if result.returncode:
        raise SystemExit(f"games-app-gift-cards.js failed syntax check:\\n{result.stderr}")
    checked += 1

    telegram_script = ROOT / "telegram-quick-service.js"
    if not telegram_script.is_file():
        raise SystemExit("Telegram top-up script is missing")
    result = subprocess.run(
        ["node", "--check", str(telegram_script)],
        text=True,
        capture_output=True,
    )
    if result.returncode:
        raise SystemExit(f"telegram-quick-service.js failed syntax check:\\n{result.stderr}")
    checked += 1

    live_chat_script = ROOT / "sparkle-live-chat.js"
    if not live_chat_script.is_file():
        raise SystemExit("The human Live Chat script is missing")
    result = subprocess.run(
        ["node", "--check", str(live_chat_script)],
        text=True,
        capture_output=True,
    )
    if result.returncode:
        raise SystemExit(f"sparkle-live-chat.js failed syntax check:\\n{result.stderr}")
    checked += 1

    live_chat_source = live_chat_script.read_text(encoding="utf-8")
    live_chat_edge = ROOT / "supabase/functions/sparkle-live-chat/index.ts"
    if not live_chat_edge.is_file():
        raise SystemExit("The secure Live Chat Edge Function source is missing")
    live_chat_edge_source = live_chat_edge.read_text(encoding="utf-8")
    for forbidden in ("OPENAI_API_KEY", "api.openai.com", "AI assistant is available",
                      "AI assistant setup is still pending", "AI support with a real support team",
                      "support assistant or a human agent", "The AI assistant can help"):
        if forbidden in live_chat_source or forbidden in live_chat_edge_source:
            raise SystemExit(f"Customer Live Chat must remain human-only; found legacy AI text/configuration: {forbidden}")
    support_html = (ROOT / "support-inbox.html").read_text(encoding="utf-8")
    if 'name="robots" content="noindex, nofollow"' not in support_html:
        raise SystemExit("The private staff support inbox must be excluded from search indexing")
    if '?"AI assistant":"Support notice"' in support_html:
        raise SystemExit("The staff support inbox must not label legacy messages as AI assistant")

    catalogue_source = catalogue_script.read_text(encoding="utf-8")
    telegram_source = telegram_script.read_text(encoding="utf-8")
    required_catalogue_markers = (
        'resellCall("gift_card_brands")',
        'resellCall("topup_brands")',
        "function classifyCatalogueProducts(mode)",
    )
    if any(marker not in catalogue_source for marker in required_catalogue_markers):
        raise SystemExit("ReSellCodes gift-card and game catalogues must classify supplier products from their details")
    forbidden_share_markers = (
        "catalogueShareButton",
        "shareCatalogueLink",
        "restoreSharedCatalogueRoute",
        "data-sag-share",
        "sag-share-button",
    )
    if any(marker in catalogue_source for marker in forbidden_share_markers):
        raise SystemExit("Gift Cards and Game Top Up must not expose share-page or share-link controls")
    forbidden_telegram_share_markers = (
        "shareTelegramLink",
        "restoreTelegramSharedSelection",
        "data-telegram-share",
        "tqs-share",
    )
    if any(marker in telegram_source for marker in forbidden_telegram_share_markers):
        raise SystemExit("Telegram must not expose share-page or share-link controls")

    # The three new digital purchase services must be wired to a server quote
    # and purchase handler, with no preview-only checkout placeholders.
    digital_purchase = ROOT / "supabase/functions/sparkle-resellcodes-purchase/index.ts"
    if not digital_purchase.is_file():
        raise SystemExit("Secure ReSellCodes purchase function is missing")
    digital_purchase_source = digital_purchase.read_text(encoding="utf-8")
    required_digital_purchase_markers = (
        'admin.rpc("sparkle_digital_wallet_action"',
        'getBybitRate(',
        'p2p_rate_internal',
        'sparkle-transaction-pin',
        '/gift-cards/order',
        '/top-ups/order',
        'private").from("resellcodes_order_secrets")',
        'action === "check"',
    )
    if any(marker not in digital_purchase_source for marker in required_digital_purchase_markers):
        raise SystemExit("Secure Gift Card and Game Top Up purchase flow is incomplete")
    if any(marker in catalogue_source for marker in (
        "Checkout coming soon",
        "checkout is not enabled yet",
        "Checkout not enabled",
    )):
        raise SystemExit("Gift Card and Game Top Up must not remain preview-only")

    digital_wallet_migration = ROOT / "supabase/migrations/20261211224243_private_resellcodes_order_records.sql"
    if not digital_wallet_migration.is_file():
        raise SystemExit("Digital-only wallet migration is missing")
    digital_wallet_source = digital_wallet_migration.read_text(encoding="utf-8")
    for marker in (
        "create or replace function public.sparkle_digital_wallet_action",
        "for update",
        "grant execute on function public.sparkle_digital_wallet_action",
        "resellcodes_order_secrets",
    ):
        if marker not in digital_wallet_source:
            raise SystemExit("Digital-only wallet safeguards are incomplete")
    telegram_purchase_source = (ROOT / "supabase/functions/sparkle-telegram-purchase/index.ts").read_text(encoding="utf-8")
    if 'admin.rpc("sparkle_digital_wallet_action"' not in telegram_purchase_source:
        raise SystemExit("Telegram must use the isolated digital wallet actions")

    with (ROOT / "vercel.json").open(encoding="utf-8") as f:
        json.load(f)
    ET.parse(ROOT / "sitemap.xml")
    for required in ("robots.txt", "favicon.svg"):
        if not (ROOT / required).is_file():
            raise SystemExit(f"Required public asset missing: {required}")

    # Data availability must be checked from the supplier's active-service list
    # in the UI and again on the server before PIN verification or wallet reserve.
    gsubz_availability = ROOT / "supabase/functions/gsubz/index.ts"
    data_purchase = ROOT / "supabase/functions/sparkle-data-purchase/index.ts"
    if not gsubz_availability.is_file() or not data_purchase.is_file():
        raise SystemExit("Data availability Edge Function sources are missing")
    gsubz_availability_source = gsubz_availability.read_text(encoding="utf-8")
    data_purchase_source = data_purchase.read_text(encoding="utf-8")
    for marker in ('action === "service_status"', 'https://api.gsubz.com/api/category/'):
        if marker not in gsubz_availability_source:
            raise SystemExit(f"Supplier data availability check is missing: {marker}")
    if "service_status" not in data_purchase_source:
        raise SystemExit("Data purchases must verify supplier availability before checkout")
    if "sparkleCheckDataServiceAvailability" not in html or "temporarily unavailable" not in html:
        raise SystemExit("Data plan lists must hide unavailable services and explain the status")

    # Guard the most important Sparkle production invariants against regressions.
    checks = {
        "compact welcome modal": 'id="sparkle-login-welcome-modal"' in html,
        "WhatsApp channel action": 'id="sparkle-login-welcome-channel"' in html or 'id="sparkle-support-channel"' in html,
        "welcome close action": 'id="sparkle-login-welcome-later"' in html,
        "welcome group invitation removed": 'id="sparkle-login-welcome-group"' not in html and "GROUP_INVITE_REQUEST_URL" not in html,
        "Sparkle-branded receipt provider": '<span>Provider</span><strong>TheSparkle.com.ng</strong>' in html,
        "receipt plan label": 'isDataReceipt?"Plan Purchased"' in html,
        "no service-role key in browser code": "SUPABASE_SERVICE_ROLE_KEY" not in html and "SERVICE_ROLE_KEY" not in html,
        "canonical production domain": 'https://thesparkle.com.ng/' in html,
    }
    for label, passed in checks.items():
        if not passed:
            raise SystemExit(f"Regression check failed: {label}")

    sitemap_root = ET.parse(ROOT / "sitemap.xml").getroot()
    sitemap_ns = {"sm": "http://www.sitemaps.org/schemas/sitemap/0.9"}
    sitemap_urls = [node.text or "" for node in sitemap_root.findall("sm:url/sm:loc", sitemap_ns)]
    if not sitemap_urls:
        raise SystemExit("sitemap.xml must contain at least one URL")
    if any(not url.startswith("https://thesparkle.com.ng/") for url in sitemap_urls):
        raise SystemExit("sitemap.xml contains a URL outside the canonical production domain")

    webhook = ROOT / "supabase/functions/paystack-webhook/index.ts"
    if not webhook.is_file():
        raise SystemExit("Paystack webhook source is missing")
    webhook_source = webhook.read_text(encoding="utf-8")
    for marker in ("x-paystack-signature", "constantTimeEqual", "PAYSTACK_SECRET_KEY"):
        if marker not in webhook_source:
            raise SystemExit(f"Paystack webhook security check failed: missing {marker}")

    # Keep the tracked SQL files aligned with the production migration-history snapshot.
    migration_dir = ROOT / "supabase" / "migrations"
    manifest_path = migration_dir / "production-history.json"
    if not manifest_path.is_file():
        raise SystemExit("Production migration-history manifest is missing")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    expected_files = {
        f"{item['version']}_{item['name']}.sql"
        for item in manifest.get("migrations", [])
    }
    actual_files = {p.name for p in migration_dir.glob("*.sql") if p.is_file()}
    if manifest.get("applied_count") != len(expected_files) or actual_files != expected_files:
        missing = sorted(expected_files - actual_files)
        extra = sorted(actual_files - expected_files)
        raise SystemExit(f"Migration files are out of sync with the production manifest; missing={missing}, extra={extra}")
    versions = [p.name[:14] for p in migration_dir.glob("*.sql")]
    if any(len(v) != 14 or not v.isdigit() for v in versions) or len(versions) != len(set(versions)):
        raise SystemExit("Migration filenames must have unique 14-digit timestamps")
    all_migration_sql = "\n".join(p.read_text(encoding="utf-8") for p in migration_dir.glob("*.sql"))
    for private_value in ("5e79aedb-7797-4346-b9a0-c8214e1a3be9",
                          "100004261010090630173828614031",
                          "100004261015031641174305327805"):
        if private_value in all_migration_sql:
            raise SystemExit("Customer-specific Paystack repair values must not appear in replayable migrations")
    if "SELECT public.sparkle_credit_paystack_deposit(" in all_migration_sql:
        raise SystemExit("A one-time Paystack credit must not replay from migration SQL")
    migration_count = len(actual_files)

    print(f"PASS: {checked} inline and catalogue JavaScript checks, {migration_count} production-aligned migrations, production invariants, Paystack webhook guardrails, sitemap.xml ({len(sitemap_urls)} URLs), vercel.json, robots.txt, favicon.svg")

if __name__ == "__main__":
    main()
