-- The low band of the security news: an item that scores below the digest
-- threshold is kept in it instead of dropped, because the owner chose the
-- groups and wants every message of theirs; the score only ranks it.
--
-- Expand-only: the previous binary never writes the low band.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE kb.intel_items DROP CONSTRAINT intel_items_band_check;
ALTER TABLE kb.intel_items ADD CONSTRAINT intel_items_band_check CHECK (band IN ('hot', 'digest', 'low'));

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- Going down never drops security news: it fails while a low item exists.
-- +goose StatementBegin
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM kb.intel_items WHERE band = 'low') THEN
		RAISE EXCEPTION 'kb: low security news exists; going down would drop it';
	END IF;
END
$$;
-- +goose StatementEnd

ALTER TABLE kb.intel_items DROP CONSTRAINT intel_items_band_check;
ALTER TABLE kb.intel_items ADD CONSTRAINT intel_items_band_check CHECK (band IN ('hot', 'digest'));
