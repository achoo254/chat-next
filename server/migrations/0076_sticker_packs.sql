-- Sticker packs of the composer's picker (MessagesService.ListStickerPacks).
--
-- sticker_packs: owner_id 0 (account_id NULL) is a pack built into the server that
--   every user sees; any other owner is a pack that user installed in a synced app,
--   read through their account (account_id), and only they see it.
--   set_name: the pack's short name in its app (Telegram's sticker set short name).
--   app_hash: the app's version of the pack (Telegram's set hash); an unchanged pack
--     is not read again.
--   position: the order of the owner's packs, from 0.
--   wanted_at: when the owner last opened the pack in the picker; only such a pack has
--     its pictures copied (the most recently opened first), none are copied eagerly.
-- sticker_pack_items: the stickers of a pack in the app's order (position from 1).
--   document_id: the sticker in the app (Telegram's document id, decimal); '' when
--     only its position is known (a built-in pack).
--   app_ref: the adapter's handle for its bytes (bridge FetchMedia); '' for built-in.
--   file_id: the picture copied into Chat; NULL until copied. The media collector keeps
--     a file a pack lists. copy_failed: the copy was tried and failed, not tried again
--     until the pack changes.
-- sticker_pack_reads: when the packs of an account were last read in full, so a restart
--   does not read them again before they are due.
-- Messages carry what they need (Message.sticker): nothing here is read to show one.
--
-- New tables only: the previous binary never reads them.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE TABLE sticker_packs (
	id bigserial PRIMARY KEY,
	tenant_id text NOT NULL REFERENCES tenants (id),
	owner_id bigint NOT NULL CHECK (owner_id >= 0),
	account_id bigint REFERENCES external_accounts (id) ON DELETE CASCADE,
	set_name text NOT NULL CHECK (set_name ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$'),
	title text NOT NULL CHECK (octet_length(title) <= 256),
	position integer NOT NULL DEFAULT 0,
	app_hash bigint NOT NULL DEFAULT 0,
	wanted_at timestamptz,
	updated_at timestamptz NOT NULL DEFAULT now(),
	CHECK ((owner_id = 0) = (account_id IS NULL)),
	UNIQUE NULLS NOT DISTINCT (tenant_id, owner_id, account_id, set_name)
);
CREATE INDEX sticker_packs_account_idx ON sticker_packs (account_id) WHERE account_id IS NOT NULL;

CREATE TABLE sticker_pack_items (
	pack_id bigint NOT NULL REFERENCES sticker_packs (id) ON DELETE CASCADE,
	position integer NOT NULL CHECK (position > 0),
	document_id text NOT NULL DEFAULT '' CHECK (document_id ~ '^[0-9]{0,20}$'),
	emoji text NOT NULL DEFAULT '' CHECK (octet_length(emoji) <= 64),
	mime_type text NOT NULL DEFAULT '',
	app_ref text NOT NULL DEFAULT '' CHECK (octet_length(app_ref) <= 256),
	file_id bigint REFERENCES files (id) ON DELETE SET NULL,
	copy_failed boolean NOT NULL DEFAULT false,
	PRIMARY KEY (pack_id, position)
);
CREATE INDEX sticker_pack_items_file_idx ON sticker_pack_items (file_id) WHERE file_id IS NOT NULL;

CREATE TABLE sticker_pack_reads (
	account_id bigint PRIMARY KEY REFERENCES external_accounts (id) ON DELETE CASCADE,
	read_at timestamptz NOT NULL
);

-- +goose Down

DROP TABLE sticker_pack_reads;

DROP TABLE sticker_pack_items;
DROP TABLE sticker_packs;
