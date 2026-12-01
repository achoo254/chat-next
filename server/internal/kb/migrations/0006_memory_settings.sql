-- How the AI uses one user's memory (ADR 0035): paused keeps AI from
-- writing or reading it, sensitive lets AI keep and read topics it judged
-- sensitive. No row reads as neither (memory on, sensitive topics off).
-- Pausing and turning sensitive topics off take something away from AI, so
-- both are in the privacy log and a restored copy is set back to them.
--
-- Expand-only: a new table that the previous binary never reads.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE kb.memory_settings (
	user_id bigint PRIMARY KEY REFERENCES public.users (id),
	paused boolean NOT NULL DEFAULT false,
	sensitive boolean NOT NULL DEFAULT false,
	updated_at timestamptz NOT NULL DEFAULT now()
);

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TABLE kb.memory_settings;
