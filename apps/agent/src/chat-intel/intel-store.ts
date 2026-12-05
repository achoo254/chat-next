/**
 * The list of intelligence sources a machine kept on its own before the
 * list moved to Chat's Knowledge Base (ADR 0041): `chat-intel.json` in
 * tunelo's data folder. It is read once, handed over (intel-reader.ts), and
 * then renamed `chat-intel.json.migrated`: never deleted, never read again.
 */
import { readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import type { LegacyIntelSource } from "./intel-sources.ts";

export const CHAT_INTEL_FILE = "chat-intel.json";
export const MIGRATED_SUFFIX = ".migrated";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One saved source, or undefined for an entry a hand edit broke. */
function parseSource(raw: unknown): LegacyIntelSource | undefined {
	if (!isRecord(raw)) return undefined;
	const { chatId, title, app, lastSeenSeq } = raw;
	if (typeof chatId !== "string" || !/^[1-9]\d{0,15}$/.test(chatId) || !Number.isSafeInteger(Number(chatId))) return undefined;
	return {
		chatId,
		title: typeof title === "string" ? title : "",
		app: typeof app === "string" ? app : "",
		seenSeq: typeof lastSeenSeq === "number" && Number.isSafeInteger(lastSeenSeq) && lastSeenSeq >= 0 ? lastSeenSeq : null,
	};
}

export class LegacyIntelStore {
	readonly file: string;

	constructor(
		dataDir: string,
		private readonly log: (line: string) => void = () => undefined,
	) {
		this.file = join(dataDir, CHAT_INTEL_FILE);
	}

	/** The saved sources; none when the file is missing (already handed over) or cannot be read (said in the log). */
	load(): LegacyIntelSource[] {
		let text: string;
		try {
			text = readFileSync(this.file, "utf8");
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") this.log(`chat intel: ${CHAT_INTEL_FILE} not read (${(err as Error).message})`);
			return [];
		}
		try {
			const raw = JSON.parse(text) as unknown;
			const list = isRecord(raw) && Array.isArray(raw.sources) ? raw.sources : [];
			const seen = new Set<string>();
			const out: LegacyIntelSource[] = [];
			for (const entry of list) {
				const source = parseSource(entry);
				if (!source || seen.has(source.chatId)) continue;
				seen.add(source.chatId);
				out.push(source);
			}
			return out;
		} catch (err) {
			this.log(`chat intel: ${CHAT_INTEL_FILE} is not valid JSON, nothing is handed over (${(err as Error).message})`);
			return [];
		}
	}

	/** Marks the list handed over: the file is renamed, so it is never read again. */
	retire(): void {
		renameSync(this.file, `${this.file}${MIGRATED_SUFFIX}`);
	}
}
