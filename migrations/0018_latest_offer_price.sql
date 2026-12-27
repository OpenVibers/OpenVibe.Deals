-- phase: expand
-- No heap rewrite or full-table fill under DDL locks. Old rows start pending; new empty
-- parents are already correct. Triggers also cover N-1 writers, corrections and deletions.
SET LOCAL lock_timeout = '3s';
ALTER TABLE deal_offers
    ADD COLUMN latest_price_id text COLLATE "C",
    ADD COLUMN latest_price_seq bigint,
    ADD COLUMN latest_price text COLLATE "C",
    ADD COLUMN latest_price_num double precision,
    ADD COLUMN latest_currency text COLLATE "C",
    ADD COLUMN latest_observed_at bigint,
    ADD COLUMN latest_price_ready boolean NOT NULL DEFAULT false;
ALTER TABLE deal_offers ALTER COLUMN latest_price_ready SET DEFAULT true;
ALTER TABLE deal_offer_sources
    ADD COLUMN latest_observed_at bigint,
    ADD COLUMN latest_price_ready boolean NOT NULL DEFAULT false;
ALTER TABLE deal_offer_sources ALTER COLUMN latest_price_ready SET DEFAULT true;

-- Lock the parent, then read its latest observation in a separate statement. NO KEY
-- UPDATE is compatible with the FK key-share lock from concurrent inserts. The read
-- is fresh after a wait at READ COMMITTED; a losing older insert cannot overwrite a
-- committed newer one. The ready flag distinguishes a known empty parent from unfilled.
CREATE FUNCTION deal_refresh_latest_price(offer text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE p record;
BEGIN
    PERFORM 1 FROM deal_offers WHERE id = offer FOR NO KEY UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT id, seq, price, price_num, currency, observed_at INTO p
        FROM deal_price_observations WHERE offer_id = offer
        ORDER BY observed_at DESC, seq DESC LIMIT 1;
    UPDATE deal_offers SET latest_price_id = p.id, latest_price_seq = p.seq,
        latest_price = p.price, latest_price_num = p.price_num, latest_currency = p.currency,
        latest_observed_at = p.observed_at, latest_price_ready = true
    WHERE id = offer AND (latest_price_id, latest_price_seq, latest_price, latest_price_num,
        latest_currency, latest_observed_at, latest_price_ready)
        IS DISTINCT FROM (p.id, p.seq, p.price, p.price_num, p.currency, p.observed_at, true);
END;
$$;
CREATE FUNCTION deal_refresh_latest_source(source text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE seen bigint;
BEGIN
    PERFORM 1 FROM deal_offer_sources WHERE id = source FOR NO KEY UPDATE;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT observed_at INTO seen FROM deal_price_observations WHERE source_id = source
        ORDER BY observed_at DESC LIMIT 1;
    UPDATE deal_offer_sources SET latest_observed_at = seen, latest_price_ready = true
        WHERE id = source AND (latest_observed_at, latest_price_ready) IS DISTINCT FROM (seen, true);
END;
$$;
CREATE FUNCTION deal_latest_observation_changed() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_offer text; new_offer text; old_source text; new_source text; parent text;
BEGIN
    IF TG_OP <> 'INSERT' THEN old_offer := OLD.offer_id; old_source := OLD.source_id; END IF;
    IF TG_OP <> 'DELETE' THEN new_offer := NEW.offer_id; new_source := NEW.source_id; END IF;
    -- A correction may move an observation between parents. Refresh both, in the
    -- same order; a reversible offer merge does not move observations or sources.
    FOR parent IN SELECT DISTINCT v FROM unnest(ARRAY[old_offer,new_offer]) AS a(v)
        WHERE v IS NOT NULL ORDER BY v LOOP
        PERFORM deal_refresh_latest_price(parent);
    END LOOP;
    FOR parent IN SELECT DISTINCT v FROM unnest(ARRAY[old_source,new_source]) AS a(v)
        WHERE v IS NOT NULL ORDER BY v LOOP
        PERFORM deal_refresh_latest_source(parent);
    END LOOP;
    RETURN NULL;
END;
$$;
CREATE TRIGGER deal_latest_observation_changed
    AFTER INSERT OR DELETE OR UPDATE OF id, offer_id, source_id, observed_at, seq, price, price_num, currency
    ON deal_price_observations FOR EACH ROW EXECUTE FUNCTION deal_latest_observation_changed();
