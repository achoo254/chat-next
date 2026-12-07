-- Several system bots per tenant, one per role: the assistant (migration
-- 0016) and the «Tình báo» bot, which delivers the owner's security and
-- architecture news in a chat. A system bot is told apart by its role; the
-- assistant's row gets the role 'assistant'.
--
-- The news bot keeps per-user settings (when its daily digest comes, how
-- many architecture items it lists, which digests are on) and the last day
-- each digest went out, so a restart never sends a day twice.
--
-- Expand-only: the previous binary ignores the new column and tables and
-- still finds its assistant by is_system while it is the only system bot.

-- +goose Up

SET LOCAL lock_timeout = '5s';

ALTER TABLE bots ADD COLUMN system_role text;
UPDATE bots SET system_role = 'assistant' WHERE is_system;
ALTER TABLE bots ADD CONSTRAINT bots_system_role_check CHECK (is_system = (system_role IS NOT NULL));
DROP INDEX bots_system_idx;
-- One system bot per role and tenant.
CREATE UNIQUE INDEX bots_system_role_idx ON bots (tenant_id, system_role) WHERE is_system;

CREATE TABLE intel_bot_settings (
	user_id bigint PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
	-- The hour (Asia/Saigon) the daily digests go out from.
	digest_hour smallint NOT NULL DEFAULT 8 CHECK (digest_hour BETWEEN 0 AND 23),
	-- How many architecture items the daily digest lists.
	arch_top smallint NOT NULL DEFAULT 5 CHECK (arch_top BETWEEN 1 AND 20),
	intel_digest boolean NOT NULL DEFAULT true,
	arch_digest boolean NOT NULL DEFAULT true,
	updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE intel_bot_digests (
	user_id bigint NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	-- intel: the security digest; arch: the architecture top list;
	-- arch_week: the Monday link to the weekly architecture digest.
	kind text NOT NULL CHECK (kind IN ('intel', 'arch', 'arch_week')),
	-- The last day (Asia/Saigon) this digest was sent or found empty.
	last_day date NOT NULL,
	PRIMARY KEY (user_id, kind)
);

-- +goose Down

SET LOCAL lock_timeout = '5s';

-- Going down never drops a system bot: it fails while one besides the
-- assistant exists (one per tenant was the rule before).
-- +goose StatementBegin
DO $$
BEGIN
	IF EXISTS (SELECT 1 FROM bots WHERE is_system AND system_role <> 'assistant') THEN
		RAISE EXCEPTION 'bots: a system bot besides the assistant exists; delete it before going down';
	END IF;
END
$$;
-- +goose StatementEnd

DROP TABLE intel_bot_digests;
DROP TABLE intel_bot_settings;
DROP INDEX bots_system_role_idx;
CREATE UNIQUE INDEX bots_system_idx ON bots (tenant_id) WHERE is_system;
ALTER TABLE bots DROP CONSTRAINT bots_system_role_check;
ALTER TABLE bots DROP COLUMN system_role;
