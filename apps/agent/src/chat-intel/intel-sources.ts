/**
 * The threat-intelligence sources as Chat's Knowledge Base keeps them (ADR
 * 0041): one list for the account, how far each chat was read, and the one
 * machine the owner chose to read them. The reader asks for the list with
 * this machine's id, reads only when it is the chosen one, and reports the
 * positions and states back in one call per look. The tools are internal:
 * no AI session on the machine is offered them.
 */
import { randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/server";

/** The Knowledge Base tools, without their group's prefix. */
export const INTEL_SOURCES_READ_TOOL = "intel_sources_read";
export const INTEL_SOURCES_REPORT_TOOL = "intel_sources_report";
export const INTEL_SOURCES_IMPORT_TOOL = "intel_sources_import";

/** Most chats an account reads as sources (the server's IntelSourcesMax). */
export const MAX_INTEL_SOURCES = 50;

/** What the reader says of a source (the server's states). */
export type IntelState = "ok" | "hidden" | "no_ai" | "error";

export interface IntelSource {
	/** The chat, as a decimal string (Chat's ids fit in 53 bits, kept exact all the same). */
	chatId: string;
	title: string;
	app: string;
	/** The newest message read; null until the chat's newest message was noted (nothing older is read). */
	seenSeq: number | null;
	state: IntelState;
	/** The owner hides the chat from AI now, or left it: it is not read. */
	hiddenFromAi: boolean;
}

/** What one look did of a source. */
export interface IntelSourceUpdate {
	chatId: string;
	seenSeq: number | null;
	state: IntelState;
	/** A short code of lower-case letters and _ with state error. */
	error?: string;
}

/** A source of the list a machine kept on its own before (intel-store.ts). */
export interface LegacyIntelSource {
	chatId: string;
	title: string;
	app: string;
	seenSeq: number | null;
}

export interface IntelReading {
	/** This machine is the one the owner chose to read the sources. */
	reader: boolean;
	sources: IntelSource[];
}

export interface IntelImported {
	already: boolean;
	imported: number;
	skipped: number;
	readerSet: boolean;
}

/** Calls an internal Knowledge Base tool on Chat with the machine's sign-in. */
export type IntelSourcesCall = (tool: string, args: Record<string, unknown>) => Promise<CallToolResult>;

/** Chat said this machine is not the chosen reader: it reads nothing until chosen again. */
export class NotReader extends Error {
	constructor() {
		super("this machine is not the chosen reader");
	}
}

const STATES: readonly IntelState[] = ["ok", "hidden", "no_ai", "error"];

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(result: CallToolResult): string {
	return result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

/** The JSON answer of a tool, or an Error with its text (cut short: it may name nothing secret, but stays a log line). */
function answer(result: CallToolResult): unknown {
	const text = textOf(result);
	if (result.isError === true) {
		if (text.includes("kb_intel_not_reader")) throw new NotReader();
		throw new Error(text.slice(0, 200) || "Chat did not answer");
	}
	return JSON.parse(text) as unknown;
}

function seqOf(value: unknown): number | null {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseSource(raw: unknown): IntelSource | undefined {
	if (!isRecord(raw)) return undefined;
	const id = raw.chat_id;
	if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0) return undefined;
	const state = STATES.find((s) => s === raw.state) ?? "ok";
	return {
		chatId: String(id),
		title: typeof raw.title === "string" ? raw.title : "",
		app: typeof raw.app === "string" ? raw.app : "",
		seenSeq: seqOf(raw.seen_seq),
		state,
		hiddenFromAi: raw.hidden_from_ai === true,
	};
}

/** This machine's id in Chat as a number, or undefined before the machine is registered. */
export function machineIdOf(value: string | undefined): number | undefined {
	if (value === undefined || !/^[1-9]\d{0,15}$/.test(value)) return undefined;
	const id = Number(value);
	return Number.isSafeInteger(id) ? id : undefined;
}

export class IntelSourcesClient {
	constructor(
		private readonly call: IntelSourcesCall,
		private readonly machineId: () => number | undefined,
	) {}

	private id(): number {
		const id = this.machineId();
		if (id === undefined) throw new Error("the machine is not registered with Chat");
		return id;
	}

	/** What to read; no source when this machine is not the reader. */
	async read(): Promise<IntelReading> {
		const raw = answer(await this.call(INTEL_SOURCES_READ_TOOL, { machine_id: this.id() }));
		if (!isRecord(raw)) throw new Error("Chat answered something else than the sources");
		const list = Array.isArray(raw.sources) ? raw.sources : [];
		const sources = list.map(parseSource).filter((s): s is IntelSource => s !== undefined);
		return { reader: raw.reader === true, sources: raw.reader === true ? sources : [] };
	}

	/** Records one look; throws NotReader when another machine was chosen meanwhile. */
	async report(updates: readonly IntelSourceUpdate[]): Promise<void> {
		const sources = updates.slice(0, MAX_INTEL_SOURCES).map((u) => ({
			chat_id: Number(u.chatId),
			seen_seq: u.seenSeq,
			state: u.state,
			...(u.state === "error" && u.error !== undefined ? { error: u.error } : {}),
		}));
		answer(await this.call(INTEL_SOURCES_REPORT_TOOL, { machine_id: this.id(), sources, op_id: `tunelo:intel-look-${randomUUID()}` }));
	}

	/** Hands over the machine's former local list; taken only while the account has none. */
	async import(list: readonly LegacyIntelSource[], hasAi: boolean): Promise<IntelImported> {
		const sources = list.slice(0, MAX_INTEL_SOURCES).map((s) => ({
			chat_id: Number(s.chatId),
			title: s.title,
			app: s.app,
			...(s.seenSeq !== null ? { seen_seq: s.seenSeq } : {}),
		}));
		// A new op id each try: the server takes a list only while the account has none, so a retry after a lost answer says «already».
		const opId = `tunelo:intel-import-${randomUUID()}`;
		const raw = answer(await this.call(INTEL_SOURCES_IMPORT_TOOL, { machine_id: this.id(), has_ai: hasAi, sources, op_id: opId }));
		if (!isRecord(raw)) throw new Error("Chat answered something else than the import");
		return {
			already: raw.already === true,
			imported: typeof raw.imported === "number" ? raw.imported : 0,
			skipped: typeof raw.skipped === "number" ? raw.skipped : 0,
			readerSet: raw.reader_set === true,
		};
	}
}
