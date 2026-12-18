-- phase: expand
-- The size of a product variant behind a Sources item (server/domain/source-items.js): size variants of
-- one product fold into one deal and the deal lists its active sizes. Stored per source so the list
-- survives attaches, refreshes and removals, including a size present only in fields.url.
ALTER TABLE deal_offer_sources ADD COLUMN IF NOT EXISTS variant_size text;
