/**
 * The chats this machine reads as threat-intelligence sources (intel-sources.ts),
 * kept on the machine only: `chat-intel.json` in tunelo's data folder,
 * owner-only. Chat's server never learns which chats are sources.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { writePrivateFile } from "@tunelo/client";

export const CHAT_INTEL_FILE = "chat-intel.json";

export interface IntelSource {
	/** The chat, as a decimal string (Chat's ids fit in 53 bits, kept exact all the same). */
	chatId: string;
	title: string;
	/** "telegram", "zalo", or "" for Chat itself. */
	app: string;
	/** The newest message read; null until the chat's newest seq was noted (nothing older is read). */
	lastSeenSeq: number | null;
	createdAt: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One saved source, or undefined for an entry a hand edit broke. */
function parseSource(raw: unknown): IntelSource | undefined {
	if (!isRecord(raw)) return undefined;
	const { chatId, title, app, lastSeenSeq, createdAt } = raw;
	if (typeof chatId !== "string" || !/^[1-9]\d{0,18}$/.test(chatId)) return undefined;
	return {
		chatId,
		title: typeof title === "string" ? title : "",
		app: typeof app === "string" ? app : "",
		lastSeenSeq: typeof lastSeenSeq === "number" && Number.isSafeInteger(lastSeenSeq) && lastSeenSeq >= 0 ? lastSeenSeq : null,
		createdAt: typeof createdAt === "number" && Number.isFinite(createdAt) ? createdAt : 0,
	};
}

export class IntelStore {
	readonly file: string;

	constructor(
		dataDir: string,
		private readonly log: (line: string) => void = () => undefined,
	) {
		this.file = join(dataDir, CHAT_INTEL_FILE);
	}

	/** The saved sources; none when the file is missing or cannot be read (said in the log). */
	load(): IntelSource[] {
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
			const out: IntelSource[] = [];
			for (const entry of list) {
				const source = parseSource(entry);
				if (!source || seen.has(source.chatId)) continue;
				seen.add(source.chatId);
				out.push(source);
			}
			return out;
		} catch (err) {
			this.log(`chat intel: ${CHAT_INTEL_FILE} is not valid JSON, no chat is read (${(err as Error).message})`);
			return [];
		}
	}

	/** Writes every source, atomically and owner-only. */
	save(sources: readonly IntelSource[]): void {
		mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
		writePrivateFile(this.file, `${JSON.stringify({ version: 1, sources }, null, 2)}\n`);
	}
}
