/**
 * Values sealed on the machine: a JSON file (0600) in tunelo's config folder
 * lists them by site and name, each value sealed with the user's key store
 * (keystore.ts: Keychain, DPAPI), the site and name sealed with it so an
 * entry cannot be moved to another site. The file is read again on every
 * call. Advisor's key is kept here (advisor-key-store.ts).
 */
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { seal, unseal } from "../keystore.ts";
import { rememberSecret } from "../mcp/redact.ts";

export interface SavedSecretInfo {
	id: string;
	name: string;
	origin: string;
	createdAt: number;
	/** 0 when not used since it was saved. */
	lastUsedAt: number;
	/** Who saved it (a device label, "local"); kept only when the store's user gave it. */
	savedBy?: string;
	/** A short fingerprint of the value; kept only when the store's user gave it (never the value). */
	fingerprint?: string;
	/** Whose value it is, in the store user's own words (Advisor: "account"); kept only when given. */
	scope?: string;
}

interface SavedEntry extends SavedSecretInfo {
	sealed: string;
}

interface StoreFile {
	version: 1;
	secrets: SavedEntry[];
}

/** A saved secret, without its value. */
export interface HeldSecret {
	id: string;
	name: string;
	origin: string;
}

function newSecretId(): string {
	return randomBytes(12).toString("base64url");
}

function secretsFile(configDir: string, fileName: string): string {
	return join(configDir, fileName);
}

function isEntry(value: unknown): value is SavedEntry {
	const e = value as Partial<SavedEntry> | null;
	return (
		typeof e === "object" &&
		e !== null &&
		typeof e.id === "string" &&
		typeof e.name === "string" &&
		typeof e.origin === "string" &&
		typeof e.sealed === "string" &&
		typeof e.createdAt === "number" &&
		typeof e.lastUsedAt === "number" &&
		(e.savedBy === undefined || typeof e.savedBy === "string") &&
		(e.fingerprint === undefined || typeof e.fingerprint === "string") &&
		(e.scope === undefined || typeof e.scope === "string")
	);
}

/** The saved secrets' list, without values; [] when there is no file. A damaged file is an error, never overwritten. */
function readSavedSecrets(configDir: string, fileName: string): SavedEntry[] {
	const file = secretsFile(configDir, fileName);
	if (!existsSync(file)) return [];
	const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<StoreFile>;
	if (parsed.version !== 1 || !Array.isArray(parsed.secrets) || !parsed.secrets.every(isEntry)) {
		throw new Error(`${file} is damaged; nothing was changed`);
	}
	return parsed.secrets;
}

function writeSavedSecrets(configDir: string, secrets: SavedEntry[], fileName: string): void {
	const file = secretsFile(configDir, fileName);
	mkdirSync(dirname(file), { recursive: true });
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, `${JSON.stringify({ version: 1, secrets } satisfies StoreFile, null, 2)}\n`, { mode: 0o600 });
	renameSync(tmp, file);
}

const info = (e: SavedEntry): SavedSecretInfo => ({
	id: e.id,
	name: e.name,
	origin: e.origin,
	createdAt: e.createdAt,
	lastUsedAt: e.lastUsedAt,
	...(e.savedBy !== undefined ? { savedBy: e.savedBy } : {}),
	...(e.fingerprint !== undefined ? { fingerprint: e.fingerprint } : {}),
	...(e.scope !== undefined ? { scope: e.scope } : {}),
});

/** By site, then name. */
function listSavedSecrets(configDir: string, fileName: string): SavedSecretInfo[] {
	return readSavedSecrets(configDir, fileName)
		.map(info)
		.sort((a, b) => a.origin.localeCompare(b.origin) || a.name.localeCompare(b.name));
}

/** Forgets a saved secret; what it was, or undefined when there is none with that id. */
function removeSavedSecret(configDir: string, id: string, fileName: string): SavedSecretInfo | undefined {
	const all = readSavedSecrets(configDir, fileName);
	const found = all.find((e) => e.id === id);
	if (!found) return undefined;
	writeSavedSecrets(
		configDir,
		all.filter((e) => e.id !== id),
		fileName,
	);
	return info(found);
}

/** Who saved a value and its fingerprint, kept beside it (SecretStore.save). */
export interface SaveNote {
	savedBy?: string;
	fingerprint?: string;
	scope?: string;
	/** When it counts as saved (Unix ms); the store's clock when not given. */
	createdAt?: number;
}

export class SecretStore {
	/** `fileName`: the file in `configDir` this store keeps its values in. */
	constructor(
		private readonly configDir: string,
		private readonly now: () => number = Date.now,
		private readonly fileName: string,
	) {}

	private read(): SavedEntry[] {
		return readSavedSecrets(this.configDir, this.fileName);
	}

	private write(secrets: SavedEntry[]): void {
		writeSavedSecrets(this.configDir, secrets, this.fileName);
	}

	list(): SavedSecretInfo[] {
		return listSavedSecrets(this.configDir, this.fileName);
	}

	/** The saved secret for this site and name, if any. */
	findSaved(origin: string, name: string): HeldSecret | undefined {
		const e = this.read().find((x) => x.origin === origin && x.name === name);
		return e ? { id: e.id, name: e.name, origin: e.origin } : undefined;
	}

	/** Seals and saves a value (replacing one of the same site and name). */
	async save(origin: string, name: string, value: string, note: SaveNote = {}): Promise<HeldSecret> {
		const sealed = await seal(this.configDir, JSON.stringify({ origin, name, value }));
		rememberSecret(value);
		const all = this.read();
		const before = all.find((x) => x.origin === origin && x.name === name);
		const entry: SavedEntry = {
			id: before?.id ?? newSecretId(),
			name,
			origin,
			sealed,
			createdAt: note.createdAt ?? this.now(),
			lastUsedAt: 0,
			...(note.savedBy !== undefined ? { savedBy: note.savedBy } : {}),
			...(note.fingerprint !== undefined ? { fingerprint: note.fingerprint } : {}),
			...(note.scope !== undefined ? { scope: note.scope } : {}),
		};
		this.write([...all.filter((x) => x !== before), entry]);
		return { id: entry.id, name, origin };
	}

	/** Forgets a saved value; what it was, or undefined when there is none with that id. */
	remove(id: string): SavedSecretInfo | undefined {
		return removeSavedSecret(this.configDir, id, this.fileName);
	}

	/** The value of a secret, marked used. */
	async reveal(id: string): Promise<string | undefined> {
		const e = this.read().find((x) => x.id === id);
		if (!e) return undefined;
		const opened = JSON.parse(await unseal(this.configDir, e.sealed)) as { origin?: unknown; name?: unknown; value?: unknown };
		if (opened.origin !== e.origin || opened.name !== e.name || typeof opened.value !== "string") {
			throw new Error(`the saved secret ${e.name} does not belong to ${e.origin}; remove it and enter it again`);
		}
		rememberSecret(opened.value);
		// Read again after the wait: a save or removal that landed meanwhile stays.
		const latest = this.read();
		if (latest.some((x) => x.id === id && x.sealed === e.sealed)) {
			this.write(latest.map((x) => (x.id === id && x.sealed === e.sealed ? { ...x, lastUsedAt: this.now() } : x)));
		}
		return opened.value;
	}

	/**
	 * Opens every saved value once, so that one echoed by an old transcript is
	 * hidden too. A value that cannot be opened (key store locked) is skipped.
	 */
	async loadForRedaction(): Promise<void> {
		for (const e of this.read()) {
			try {
				const opened = JSON.parse(await unseal(this.configDir, e.sealed)) as { value?: unknown };
				if (typeof opened.value === "string") rememberSecret(opened.value);
			} catch {
				// locked or damaged: hidden once it is used
			}
		}
	}
}
