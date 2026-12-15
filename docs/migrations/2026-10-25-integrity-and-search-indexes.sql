-- OPTIONAL, NON-DESTRUCTIVE: database-level guarantees and search indexes.
-- The application already prevents these problems with row locks inside transactions; this adds a
-- second safety net in the database itself. It creates indexes only: no rows, columns or types change.
--
-- Run manually against the Neon database AFTER taking a branch/backup, using psql:
--   psql "$DATABASE_URL" -f docs/migrations/2026-10-25-integrity-and-search-indexes.sql
-- CREATE INDEX CONCURRENTLY cannot run inside a transaction, so this file has no BEGIN/COMMIT.
-- Rollback: DROP INDEX CONCURRENTLY IF EXISTS <name>; for each index below.

-- 1. Pre-check: must return zero rows. If it returns rows, two STORED parcels share a compartment;
--    fix those records first (the unique index below would fail to build).
SELECT compartment_id, COUNT(*) AS stored_parcels
  FROM parcels WHERE parcel_status = 'STORED' AND compartment_id IS NOT NULL
 GROUP BY compartment_id HAVING COUNT(*) > 1;

-- 2. At most one STORED parcel per compartment, enforced by the database.
CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS parcels_one_stored_per_compartment
  ON parcels (compartment_id) WHERE parcel_status = 'STORED';

-- 3. Indexes for the dashboard and parcel search.
CREATE INDEX CONCURRENTLY IF NOT EXISTS parcels_status_created_idx ON parcels (parcel_status, created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS parcels_created_idx ON parcels (created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS students_registration_upper_idx ON students (UPPER(registration_no));
