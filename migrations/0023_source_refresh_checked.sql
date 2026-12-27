-- phase: expand
-- When the worker's stale-deal refresh last asked Sources about this source's item, whatever the
-- answer (a new observation, unchanged, or gone). The refresh skips items it asked about within
-- half the freshness window and asks the longest-unasked first, so items that never change no
-- longer fill every batch. NULL (every row from before this column) means never asked: first in line.
-- Expand only: an older release neither reads nor writes it.
ALTER TABLE deal_offer_sources ADD COLUMN IF NOT EXISTS refresh_checked_at bigint;
