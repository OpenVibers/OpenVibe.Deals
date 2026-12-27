-- phase: expand
-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS deal_sources_latest_price_pending
    ON deal_offer_sources (id) WHERE NOT latest_price_ready;
