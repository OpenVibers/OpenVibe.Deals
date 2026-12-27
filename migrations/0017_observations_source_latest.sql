-- phase: expand
-- no-transaction
-- The source clock, including corrections and deletion of its last observation.
CREATE INDEX CONCURRENTLY IF NOT EXISTS deal_observations_source_latest
    ON deal_price_observations (source_id, observed_at DESC);
