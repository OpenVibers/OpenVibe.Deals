-- phase: expand
-- no-transaction
-- Keep list membership and created_at/seq tiebreaks; filter by the stored price and time.
CREATE INDEX CONCURRENTLY IF NOT EXISTS deal_offers_latest_price_list
    ON deal_offers (status, latest_currency, latest_price_num, latest_observed_at, created_at DESC, seq DESC)
    WHERE merged_into IS NULL AND latest_price_ready AND latest_price_num IS NOT NULL;
