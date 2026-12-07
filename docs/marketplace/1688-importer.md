# TheSparkle Marketplace — isolated 1688 catalogue build

This work remains on `feature/marketplace-1688-importer`. It is not merged into production and does not change the live Sparkle VTU app.

## Database and backup
- Marketplace data now lives in its own PostgreSQL schema, `marketplace`, inside **Project Hub** (`qndwsxfvjyolfpkrgvul`).
- Internal admin credentials live in the separate, non-exposed `marketplace_private` schema.
- Before adding the marketplace, a private snapshot was created in `project_hub_backup_20261128`.
- The snapshot captured all 20 existing `public` and `app_private` application tables, their column definitions, RLS-enabled flags and row data.
- The backup is inside the same Supabase project, not an off-site dump. Supabase Free does not provide downloadable daily database backups; periodically export an off-site copy.
- No Project Hub wallet, ledger, Luna, Alpha, auth or transaction rules were modified.

## Catalogue
- Primary supplier source: 1688. Manual product publishing remains optional.
- Live tables: `marketplace.products`, `marketplace.categories`, `marketplace.store_settings`.
- Product prices are shown in NGN; each product stores its supplier RMB cost and applied exchange-rate snapshot.
- The admin-controlled RMB/NGN rate is not prefilled with a made-up value.
- Product images use the public `marketplace-products` Storage bucket (5 MB each; JPEG, PNG or WebP). Product videos use `marketplace-product-videos` (25 MB each; MP4, WebM or MOV).
- Manual uploads use short-lived signed upload URLs issued by the authenticated `marketplace-media-sign` Edge Function. The service-role key stays inside Supabase; the browser receives only one-time upload tokens.
- Public product reads are restricted to published catalogue rows. Admin settings and writes require the independent Marketplace admin credential.
- The public preview/catalogue does not require customer login.

## Preview and product links
- Branch: `feature/marketplace-1688-importer`
- 1688 importer/admin panel: `/marketplace/admin/`
- Storefront: `/marketplace/`
- Each published product receives a stable slug-based share link: `/marketplace/product.html?slug=<slug>`.
- The connected catalogue and settings APIs were smoke-tested successfully (HTTP 200); the product list is currently empty and the admin RMB/NGN rate is intentionally unset.
- The importer supports 1688 keyword search, product detail review, paginated search, and manual upload from iPhone or desktop.
- Manual upload accepts up to 12 photos (5 MB each) and 3 videos (25 MB each), plus English product details, supplier RMB price, SKU variants, MOQ, supplier-confirmed packed weight and verified quality notes.
- A successful product submission is published immediately. There is no manual draft or approval queue. Publication is blocked if the direct 1688 offer link, confirmed packed weight or quality evidence is missing or invalid.
- Uploaded videos are displayed on the published product page. Product details retain the supplier source-check timestamp; public catalogue reads expose published rows only.
- Static JavaScript syntax checks passed for the Marketplace API routes and catalogue/product page scripts. Preview page and API route smoke checks passed; the protected POST signed-upload and full media upload/publish path still require a real authenticated browser upload test.
- The API reads/writes the dedicated `marketplace` schema. Preview-only Vercel variables are used; production environment and branch are unchanged.

## 1688 importer and provider access
- No real product listings are fabricated or scraped.
- The importer has a server-side Nexscope adapter for 1688 product search and product detail. It supports a temporary API key supplied from the protected preview page; the key is not written to local storage, the database, or repository files.
- Nexscope currently advertises a 1,000-credit trial for 3 days without a credit card. Its 1688 Product Search cost is variable (recently 10–19 credits per call); Product Detail is documented at 10 credits per call. Check the provider account's live estimate/usage before each request.
- No provider key is configured and no paid request or API subscription has been enabled. A permanent, free and authorised 1688 data feed has not been secured.
- The preview interface supports Chinese keyword search, pagination, offer detail, current supplier title/price/MOQ, SKU variants, and gallery import. Products are published immediately only after the server-side publication checks pass.
- The 1688 Open Platform's partner program is an alternative route, subject to its legal-entity/partner agreement and approval requirements.
- The supplier import still needs a first real product test using an authorised key. Imported rows use the same catalogue tables as optional manual entries.

## Business rules retained
- Customer preorder model: the owner places the 1688 order after the customer submits and pays.
- Sea freight only; freight is estimated until packed dimensions and a current Best Africa Logistics quote are available.
- Product cost, sea freight, customs/clearance and local delivery remain separate line items.
- Up to 5 distinct products per checkout, with per-product quantities.
- Product payments and shipping balances must remain separate stages.
- No marketplace checkout integration with the Project Hub central wallet, Sparkle VTU wallet or Paystack has been added.
- Keep Project Hub and Sparkle production deployments separate from this marketplace preview.

## Security and deployment
- Marketplace writes are protected by a separate admin credential checked by the API route and Supabase Edge Function against the private admin credential hash.
- The Project Hub service-role key remains inside Supabase Edge Functions and is never exposed to the browser or committed to the repository. The preview API uses the scoped anon key and the independent admin-token check.
- Do not merge this branch or deploy it to production without explicit approval.
- Do not pay for an API, subscription, credits or scraping service without explicit approval.
