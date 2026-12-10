-- Machines of one account reach each other end to end (ADR 0048): `ssh
-- <machine>.tunelo` logs in as the user tunelo runs as on the machine it
-- reaches, which each machine reports in its heartbeat. Empty until a
-- machine with a tunelo that reports it beats.
--
-- Contract: additive. Older servers ignore the column; older tunelo never
-- sends it and keeps it empty.

-- +goose Up
ALTER TABLE machines ADD COLUMN service_user text NOT NULL DEFAULT '' CHECK (char_length(service_user) <= 64);

-- +goose Down
ALTER TABLE machines DROP COLUMN service_user;
