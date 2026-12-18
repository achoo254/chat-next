-- The news collection is being removed (owner decision 18/12/2026): no more
-- security or architecture news. Before the code goes, every Architecture
-- source is dropped as the owner's decision, so the KB housekeeping round
-- asks Chat Bridge to leave each Telegram channel joined for the feature
-- (retryArchLeaves; channels the owner was in before are never left), and
-- no machine reads anything more: the Architecture reader and the security
-- news reader are unset, so the machines read, scout and push nothing.
--
-- Down cannot know the earlier states; it changes nothing.

-- +goose Up

SET LOCAL lock_timeout = '5s';

UPDATE kb.arch_sources
SET state = 'dropped', decided_by = 'owner', decision_p = NULL,
	decision_reason = '', decided_at = now(), next_ask_at = NULL,
	read_state = 'ok', error = NULL, join_requested_at = NULL
WHERE state NOT IN ('rejected', 'dropped');

UPDATE kb.arch_settings SET machine_id = NULL, machine_name = '', chosen_at = NULL
WHERE machine_id IS NOT NULL;

DELETE FROM kb.intel_reader;

-- +goose Down

SELECT 1;
