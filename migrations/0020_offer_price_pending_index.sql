-- phase: expand
-- no-transaction
CREATE INDEX CONCURRENTLY IF NOT EXISTS deal_offers_latest_price_pending
    ON deal_offers (id) WHERE NOT latest_price_ready;
