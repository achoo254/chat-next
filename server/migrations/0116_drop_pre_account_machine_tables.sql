-- Machines trust devices through the account since 0037 (ADR 0013): tunelo
-- signs in with the account and the server hands each machine its owner's
-- live device keys. Install codes and the per-machine list of revoked
-- devices served only the tunelo binaries from before that change, which
-- the install script no longer offers, so both tables go. The erasure
-- function stops deleting install codes.
--
-- Contract: nothing in the server reads or writes either table.

-- +goose Up

SET LOCAL lock_timeout = '5s';

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION machines_user_erased() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	DELETE FROM machines WHERE user_id = NEW.id;
	DELETE FROM account_devices WHERE user_id = NEW.id;
	RETURN NULL;
END
$$;
-- +goose StatementEnd

DROP TABLE machine_revoked_devices;
DROP TABLE machine_install_codes;

-- +goose Down

SET LOCAL lock_timeout = '5s';

CREATE TABLE machine_install_codes (
	code_hash bytea PRIMARY KEY CHECK (octet_length(code_hash) = 32),
	tenant_id text NOT NULL REFERENCES tenants (id),
	user_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	created_at timestamptz NOT NULL DEFAULT now(),
	expires_at timestamptz NOT NULL,
	used_at timestamptz
);
CREATE INDEX machine_install_codes_user_idx ON machine_install_codes (tenant_id, user_id);

CREATE TABLE machine_revoked_devices (
	machine_id bigint NOT NULL REFERENCES machines (id) ON DELETE CASCADE,
	tenant_id text NOT NULL REFERENCES tenants (id),
	device_public_key bytea NOT NULL CHECK (octet_length(device_public_key) = 32),
	revoked_at timestamptz NOT NULL DEFAULT now(),
	PRIMARY KEY (machine_id, device_public_key)
);

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION machines_user_erased() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	DELETE FROM machines WHERE user_id = NEW.id;
	DELETE FROM machine_install_codes WHERE user_id = NEW.id;
	DELETE FROM account_devices WHERE user_id = NEW.id;
	RETURN NULL;
END
$$;
-- +goose StatementEnd
