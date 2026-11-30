-- Versions of a contact profile, so that nothing writes over a change it
-- has not seen (a reply analysis that read the profile minutes ago, a form
-- opened on another device).
--
-- revision changes with every write; incarnation is given once, when the
-- profile is added: a profile removed and added again is another one. Both
-- come from sequences through a trigger, so a write of the previous binary
-- counts too. Profiles there already start at 1 and the sequences at 2. A
-- number only means something for one person, so equal ones do not clash.
--
-- The constant defaults stay (the trigger always sets both). A volatile
-- default would rewrite the table, and a transaction whose snapshot is older
-- than the rewrite would then see no profile at all.
--
-- Expand-only: the previous binary neither reads nor writes the columns.

-- +goose Up

SET LOCAL lock_timeout = '5s';

CREATE SEQUENCE contact_profiles_revision_seq AS bigint START WITH 2;
CREATE SEQUENCE contact_profiles_incarnation_seq AS bigint START WITH 2;

ALTER TABLE contact_profiles
	ADD COLUMN revision bigint NOT NULL DEFAULT 1,
	ADD COLUMN incarnation bigint NOT NULL DEFAULT 1;

ALTER SEQUENCE contact_profiles_revision_seq OWNED BY contact_profiles.revision;
ALTER SEQUENCE contact_profiles_incarnation_seq OWNED BY contact_profiles.incarnation;

-- +goose StatementBegin
CREATE FUNCTION contact_profile_version() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	NEW.revision := nextval('contact_profiles_revision_seq');
	IF TG_OP = 'INSERT' THEN
		NEW.incarnation := nextval('contact_profiles_incarnation_seq');
	ELSE
		NEW.incarnation := OLD.incarnation;
	END IF;
	RETURN NEW;
END
$$;
-- +goose StatementEnd

CREATE TRIGGER contact_profiles_version BEFORE INSERT OR UPDATE ON contact_profiles
	FOR EACH ROW EXECUTE FUNCTION contact_profile_version();

-- +goose Down

SET LOCAL lock_timeout = '5s';

DROP TRIGGER contact_profiles_version ON contact_profiles;
DROP FUNCTION contact_profile_version();
ALTER TABLE contact_profiles DROP COLUMN incarnation, DROP COLUMN revision;
