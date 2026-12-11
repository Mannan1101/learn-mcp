-- Migration 006: Grant USAGE/SELECT on sequences in staging (needed when inserting
-- demo rows into staging.flat_sales under the least-privilege connector role).
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA staging TO stockroom_app;
