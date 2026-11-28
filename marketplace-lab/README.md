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
- Product images can be served from the public `marketplace-products` Storage bucket (5 MB per image; JPEG, PNG or WebP). Anonymous upload is disabled.
- Public product reads are restricted to published catalogue rows. Drafts, admin settings and writes require the independent marketplace admin token.
- The public preview/catalogue does not require customer login.

## Preview and product links
- Branch: `feature/marketplace-1688-importer`
- Preview lab: `/marketplace-lab/`
- Each published product receives a stable slug-based share link: `/marketplace-lab/product.html?slug=<slug>`.
- The connected catalogue and settings APIs were smoke-tested successfully (HTTP 200); the product list is currently empty and the admin RMB/NGN rate is intentionally unset.
- The importer supports 1688 keyword search, product detail review, paginated search, draft saving, gallery storage, manual fallback drafts, private draft preview, and explicit publish/unpublish.
- Manual draft editing updates the existing draft rather than creating a duplicate.
- Product details and images are stored with a source-check timestamp; customer catalogue reads expose published rows only.
- Static JavaScript checks passed for the Marketplace API routes and the catalogue/product page inline scripts. Preview route smoke tests passed; the protected POST supplier-import and image-storage paths still need a real API key and supplier image to test end to end.
- The API reads/writes the dedicated `marketplace` schema. Preview-only Vercel variables are used; production environment and branch are unchanged.

## 1688 importer and provider access
- No real product listings are fabricated or scraped.
- The importer has a server-side Nexscope adapter for 1688 product search and product detail. It supports a temporary API key supplied from the protected preview page; the key is not written to local storage, the database, or repository files.
- Nexscope currently advertises a 1,000-credit trial for 3 days without a credit card. Its 1688 Product Search cost is variable (recently 10–19 credits per call); Product Detail is documented at 10 credits per call. Check the provider account's live estimate/usage before each request.
- No provider key is configured and no paid request or API subscription has been enabled. A permanent, free and authorised 1688 data feed has not been secured.
- The preview interface supports Chinese keyword search, pagination, offer detail, current supplier title/price/MOQ, SKU variants, and gallery import. Only admin-approved drafts are published.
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
- Marketplace writes are protected by a separate token checked both by the API route and database RLS.
- The Project Hub service-role key is not exposed to the browser or committed to the repository. Preview currently uses the scoped anon key plus the independent admin-token check.
- Do not merge this branch or deploy it to production without explicit approval.
- Do not pay for an API, subscription, credits or scraping service without explicit approval.
