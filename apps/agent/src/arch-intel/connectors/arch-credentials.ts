/**
 * The owner's credentials for the Architecture connectors that need one: for
 * now a Bluesky app password (with the handle it signs in as). They live only
 * on this machine, in `arch-credentials.json` of tunelo's config folder
 * (0600), each sealed with the user's key store (keystore.ts seal, the
 * credential's name sealed with it so a value cannot be moved to another
 * name). They are never sent to Chat, never logged, and hidden from every
 * output of this process from the moment they are opened (rememberSecret).
 * Only the person at the machine sets them (`tunelo arch-credentials`); the
 * command asks the running service to seal and write them when it answers
 * (commands/arch-credentials-routes.ts), since only a process in the user's
 * session may reach the key store (the macOS login Keychain over ssh).
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFile } from "@tunelo/client";
import { seal, unseal } from "../../keystore.ts";
import { rememberSecret } from "../../mcp/redact.ts";

export const ARCH_CREDENTIALS_FILE = "arch-credentials.json";
export const CREDENTIAL_NAMES = ["bluesky"] as const;
export type CredentialName = (typeof CREDENTIAL_NAMES)[number];

export interface BlueskyCredentials {
	/** A handle, an email or a DID. */
	identifier: string;
	/** An app password (Settings › App passwords), never the account's own password. */
	password: string;
}

export interface CredentialValues {
	bluesky: BlueskyCredentials;
}

/** What `status` shows: whether each is set and since when, never a value. */
export type CredentialStatus = Record<CredentialName, { set: boolean; setAt: number }>;

interface Entry {
	sealed: string;
	setAt: number;
}

interface StoreFile {
	version: 1;
	entries: Partial<Record<CredentialName, Entry>>;
}

/** A refusal; the message is fixed and never quotes a value. */
export class CredentialError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "CredentialError";
	}
}

export function isCredentialName(value: string): value is CredentialName {
	return (CREDENTIAL_NAMES as readonly string[]).includes(value);
}

const TOKEN = /^[^\s\p{Cc}]+$/u;

function shaped(value: unknown, min: number, max: number): value is string {
	return typeof value === "string" && value.length >= min && value.length <= max && TOKEN.test(value);
}

/** Checks values as entered (trimmed); throws CredentialError naming the field, never its value. */
export function checkCredentials(_name: CredentialName, values: BlueskyCredentials): BlueskyCredentials {
	const identifier = typeof values.identifier === "string" ? values.identifier.trim().replace(/^@/, "") : "";
	const password = typeof values.password === "string" ? values.password.trim() : "";
	if (!shaped(identifier, 3, 253)) throw new CredentialError("the Bluesky handle, email or DID is empty, too long or has spaces");
	if (!shaped(password, 8, 200)) throw new CredentialError("the Bluesky app password is too short, too long or has spaces");
	return { identifier, password };
}

/** Hides the secret part of a credential from every output of this process. */
function remember(values: BlueskyCredentials): void {
	rememberSecret(values.password);
}

export class ArchCredentialStore {
	constructor(
		private readonly configDir: string,
		private readonly now: () => number = Date.now,
	) {}

	private file(): string {
		return join(this.configDir, ARCH_CREDENTIALS_FILE);
	}

	/** The file's entries; none when there is no file. A damaged file is an error, never overwritten. */
	private read(): StoreFile["entries"] {
		const file = this.file();
		if (!existsSync(file)) return {};
		const damaged = new CredentialError(`${ARCH_CREDENTIALS_FILE} is damaged; nothing was changed`);
		const text = readFileSync(file, "utf8");
		let raw: Partial<StoreFile> | null;
		try {
			raw = JSON.parse(text) as Partial<StoreFile> | null;
		} catch {
			// The parser's message may quote the file; the refusal stays fixed.
			throw damaged;
		}
		if (raw?.version !== 1 || typeof raw.entries !== "object" || raw.entries === null) throw damaged;
		const out: StoreFile["entries"] = {};
		for (const name of CREDENTIAL_NAMES) {
			const e = (raw.entries as Record<string, unknown>)[name] as Partial<Entry> | undefined;
			if (e !== undefined && typeof e.sealed === "string" && typeof e.setAt === "number") out[name] = { sealed: e.sealed, setAt: e.setAt };
		}
		return out;
	}

	private write(entries: StoreFile["entries"]): void {
		if (Object.keys(entries).length === 0) {
			rmSync(this.file(), { force: true });
			return;
		}
		mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
		writePrivateFile(this.file(), `${JSON.stringify({ version: 1, entries } satisfies StoreFile, null, 2)}\n`);
	}

	/** When the credential was set (Unix ms); 0 when it is not (or the file cannot be read). */
	setAt(name: CredentialName): number {
		try {
			return this.read()[name]?.setAt ?? 0;
		} catch {
			return 0;
		}
	}

	has(name: CredentialName): boolean {
		return this.setAt(name) > 0;
	}

	status(): CredentialStatus {
		const entries = this.read();
		return { bluesky: { set: entries.bluesky !== undefined, setAt: entries.bluesky?.setAt ?? 0 } };
	}

	/** Checks, seals and saves a credential, replacing the one of that kind. */
	async set<N extends CredentialName>(name: N, values: CredentialValues[N]): Promise<void> {
		const clean = checkCredentials(name, values);
		remember(clean);
		let sealed: string;
		try {
			sealed = await seal(this.configDir, JSON.stringify({ name, values: clean }));
		} catch {
			throw new CredentialError("the credential could not be sealed on this machine; nothing was saved");
		}
		this.write({ ...this.read(), [name]: { sealed, setAt: this.now() } });
	}

	/** Forgets a credential; false when none was set. */
	clear(name: CredentialName): boolean {
		const entries = this.read();
		if (entries[name] === undefined) return false;
		const { [name]: _gone, ...rest } = entries;
		this.write(rest);
		return true;
	}

	/** The credential, opened; undefined when it is not set. Throws when it cannot be opened. */
	async get<N extends CredentialName>(name: N): Promise<CredentialValues[N] | undefined> {
		const entry = this.read()[name];
		if (entry === undefined) return undefined;
		const opened = JSON.parse(await unseal(this.configDir, entry.sealed)) as { name?: unknown; values?: unknown };
		const broken = new Error(`the ${name} credential does not open as one; set it again`);
		if (opened.name !== name || typeof opened.values !== "object" || opened.values === null) throw broken;
		let values: CredentialValues[N];
		try {
			values = checkCredentials(name, opened.values as CredentialValues[N]);
		} catch {
			throw broken;
		}
		remember(values);
		return values;
	}
}

/** What a connector reads of the store. */
export type CredentialSource = Pick<ArchCredentialStore, "setAt" | "get">;
