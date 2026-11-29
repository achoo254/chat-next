-- When the user last turned "Xếp hộp thư bằng AI" on (null while it is off):
-- the heartbeat tells the sorting machine, which weighs the messages written
-- since then, also those that came before it heard of the switch, and none
-- written while it was off. A switch already on counts from the profile's
-- last change, the latest it can have been turned on.
--
-- Expand-only: a new nullable column; the previous binary neither reads nor writes it.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE advisor_profiles ADD COLUMN inbox_triage_at timestamptz;

UPDATE advisor_profiles SET inbox_triage_at = updated_at WHERE inbox_triage;

-- +goose Down

SET LOCAL lock_timeout = '5s';

ALTER TABLE advisor_profiles DROP COLUMN inbox_triage_at;
