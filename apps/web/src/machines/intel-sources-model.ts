// «Nguồn tình báo» as data (ADR 0041): the chats that can be sources, merged
// with the list the server keeps; what each source says of itself; and the
// machines that can be chosen to read them. Only a machine that holds an
// Advisor key and runs a tunelo that reads the server's list can be chosen:
// the reader weighs every message with that key.
import type { DialogView } from "@achoo254/chat-core";
import type { KbIntelSource, KbIntelSourceInput } from "../kb/kb-intel-sources-api.ts";
import { AGENT_INTEL_SERVER, versionAtLeast } from "./agent-version.ts";
import type { MachineView } from "./use-machines.ts";

/** A group, forum or channel read through another app that can be a threat-intelligence source. */
export interface IntelCandidate {
	readonly chatId: number;
	readonly name: string;
	/** "telegram", "zalo"; "" for a channel of Chat itself. */
	readonly app: string;
	readonly channel: boolean;
	readonly hiddenFromAi: boolean;
}

/**
 * The chats «Nguồn tình báo» offers, from the chat list (`order`, newest first): groups, forums and channels
 * that come from another app, and Chat's own channels (the owner posts what is worth keeping into a channel of
 * their own), that the user has not left. Chat's own groups, one-to-one chats and bots are not offered: a source is
 * a feed of news, not a conversation.
 */
export function intelCandidates(order: readonly number[], viewOf: (chatId: number) => DialogView | undefined): IntelCandidate[] {
	const out: IntelCandidate[] = [];
	for (const chatId of order) {
		const view = viewOf(chatId);
		const chat = view?.chat ?? null;
		if (view === undefined || chat === null || chat.left) continue;
		if (chat.type !== "group" && chat.type !== "channel") continue;
		const app = chat.externalApp ?? "";
		if (app === "" && chat.type !== "channel") continue;
		out.push({ chatId, name: chat.title, app, channel: chat.type === "channel", hiddenFromAi: view.dialog.hiddenFromAi === true });
	}
	return out;
}

/** What a source says about itself; only what needs the owner's attention, or the wait before its first read. */
export type IntelProblem = "hidden" | "noAi" | "error" | "noReader" | "waiting";

/** The problem of a source, given whether a machine is chosen to read; undefined when it reads fine. */
export function intelProblem(source: KbIntelSource, hasReader: boolean): IntelProblem | undefined {
	if (source.hiddenFromAi || source.state === "hidden") return "hidden";
	if (!hasReader) return "noReader";
	if (source.state === "noAi") return "noAi";
	if (source.state === "error") return "error";
	// Waiting only while it has no position at all: a source moved up with its position, not read since, is no first read.
	if (source.readAt === 0 && source.seenSeq === null) return "waiting";
	return undefined;
}

/** The filter of the list of chats: words of the name, on or off as a source, one app ("" for every app). */
export interface IntelRowFilter {
	readonly query: string;
	readonly show: "all" | "on" | "off";
	readonly app: string;
}

export const NO_INTEL_FILTER: IntelRowFilter = { query: "", show: "all", app: "" };

const folded = (s: string): string => s.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d").replace(/Đ/g, "D").toLowerCase();

/** The rows the filter keeps, in the same order; every word of the query must be in the name, accents aside. */
export function filterIntelRows(rows: readonly IntelRow[], filter: IntelRowFilter): IntelRow[] {
	const words = folded(filter.query).split(/\s+/).filter((w) => w !== "");
	return rows.filter(({ candidate, source }) => {
		if (filter.show === "on" && source === undefined) return false;
		if (filter.show === "off" && source !== undefined) return false;
		if (filter.app !== "" && candidate.app !== filter.app) return false;
		const name = folded(candidate.name);
		return words.every((w) => name.includes(w));
	});
}

/** The apps the chats come from, each once, in the order first met. */
export function intelApps(rows: readonly IntelRow[]): string[] {
	return [...new Set(rows.map((r) => r.candidate.app))];
}

export interface IntelRow {
	readonly candidate: IntelCandidate;
	/** The source as the server keeps it; undefined when the chat is no source. */
	readonly source: KbIntelSource | undefined;
}

/** Sources first, then the rest in the chat list's order; a source whose chat is gone from the list still shows by its saved title. */
export function intelRows(candidates: readonly IntelCandidate[], sources: readonly KbIntelSource[]): IntelRow[] {
	const byId = new Map(sources.map((s) => [s.chatId, s] as const));
	const rows: IntelRow[] = candidates.map((candidate) => ({ candidate, source: byId.get(candidate.chatId) }));
	const offered = new Set(candidates.map((c) => c.chatId));
	const gone: IntelRow[] = sources
		.filter((s) => !offered.has(s.chatId))
		.map((s) => ({ candidate: { chatId: s.chatId, name: s.title, app: s.app, channel: false, hiddenFromAi: s.hiddenFromAi }, source: s }));
	return [...rows.filter((r) => r.source !== undefined), ...gone, ...rows.filter((r) => r.source === undefined)];
}

/** What turns a chat on as a source. */
export function intelSourceInput(candidate: IntelCandidate): KbIntelSourceInput {
	return { chatId: candidate.chatId, title: candidate.name, app: candidate.app };
}

/** Why a machine cannot be chosen to read. */
export type ReaderBlock = "offline" | "outdated" | "noKey";

export interface ReaderOption {
	readonly machineId: number;
	readonly name: string;
	/** undefined: it can be chosen. */
	readonly blocked: ReaderBlock | undefined;
}

/**
 * The machines of the account that can read, in the directory's order; the development machine is never one (the
 * server knows no machine for it). A machine is known to hold a key only while it is online and connected. `min` is
 * the first tunelo that reads these sources (the intelligence sources by default).
 */
export function readerOptions(views: readonly MachineView[], min: readonly number[] = AGENT_INTEL_SERVER): ReaderOption[] {
	return views
		.filter((v) => v.entry.ref !== "local" && v.entry.id > 0)
		.map((v) => {
			const info = v.state.info;
			let blocked: ReaderBlock | undefined;
			if (v.conn.kind !== "on" || info === null) blocked = "offline";
			else if (!versionAtLeast(info.agentVersion, min)) blocked = "outdated";
			else if (info.advisor?.keySet !== true) blocked = "noKey";
			return { machineId: v.entry.id, name: v.entry.name, blocked };
		});
}
