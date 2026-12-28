-- phase: expand
-- no-transaction
-- The newest list (/new, GET /api/v1/offers?sort=new, the home page's new strip, the feed and the sitemap's
-- lastmod) and the active count that decorates those pages read only active, unmerged offers, newest first.
-- The only index for them, deal_offers_listing (status, merged_into, created_at), holds every status and
-- leaves the seq tiebreak to a sort: 35 ms a page and 39 ms a count on production (11-18 to 12-28).
-- This one holds just the listed rows in the list's own order, so a page (or a page after a key) reads
-- its rows and stops. Expand only: an older release's queries are unchanged and may use it too.
CREATE INDEX CONCURRENTLY IF NOT EXISTS deal_offers_active_newest
    ON deal_offers (created_at DESC, seq DESC)
    WHERE status = 'active' AND merged_into IS NULL;
