-- Migration: Add composite index on order_logs (order_number, created_at DESC)
-- Target D1 database: emad-afandi-logs (wrangler.toml / workers/stats-api/wrangler.toml)
--
-- Eliminates full-table scans (SCAN order_logs + USE TEMP B-TREE FOR ORDER BY)
-- on /log/name, /log/ready, and /log/done fallback lookups when log_uuid is absent.
--
-- Apply (production):
--   npx wrangler d1 execute emad-afandi-logs --remote --file=workers/stats-api/migrations/0001_add_order_logs_order_created_index.sql
-- Apply (local):
--   npx wrangler d1 execute emad-afandi-logs --local --file=workers/stats-api/migrations/0001_add_order_logs_order_created_index.sql
-- Rollback:
--   DROP INDEX IF EXISTS idx_order_logs_order_created;

CREATE INDEX IF NOT EXISTS idx_order_logs_order_created ON order_logs (order_number, created_at DESC);
