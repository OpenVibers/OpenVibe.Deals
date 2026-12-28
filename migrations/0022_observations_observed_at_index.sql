-- phase: expand
-- no-transaction
-- Three reads filter observations by time alone: the home page's "prices seen today" count
-- (listings.seenSince, rebuilt by the warmer every 45 s), the worker's aged-into-stale pass every
-- tick (listings.agedInto) and a shop's own "seen today" line (listings.storeStats). The only
-- time index led with offer_id, so each read walked the whole table, which only grows.
-- (source_id, observed_at) is already indexed by 0017.
CREATE INDEX CONCURRENTLY IF NOT EXISTS deal_observations_observed_at
    ON deal_price_observations (observed_at);
