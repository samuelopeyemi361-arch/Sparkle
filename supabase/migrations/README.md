# Supabase migrations

This directory now contains the 70 timestamped SQL migrations recorded as
applied in the production `supabase_migrations.schema_migrations` table on
2026-12-19. The `production-history.json` file records the matching version
and migration name for every SQL file.

## Rules for future database changes

1. Create a new timestamped SQL migration for each new schema change.
2. Apply and verify the migration, then commit its SQL file and update
   `production-history.json` together.
3. Do not edit a migration already applied to production. Make a new migration
   for any later change.
4. Keep customer-specific wallet credits, debits, refunds, and other one-time
   production repairs out of replayable migration SQL.

Two historical Paystack customer-specific corrections are recorded as comments
in their original migrations. Their one-time SQL operations have deliberately
been excluded from replayable files so database rebuilds cannot duplicate real
customer wallet adjustments.

The timestamp-only draft files removed during reconciliation remain available
in Git's prior commit history; they were not part of the production migration
history and must not be reintroduced into this folder.
