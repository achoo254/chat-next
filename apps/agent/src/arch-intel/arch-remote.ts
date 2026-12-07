/**
 * The Architecture tools of Chat's Knowledge Base, called with the machine's
 * own sign-in (RemoteProxy.callInternal): the sources and the machine chosen to
 * read them, the report of what a look read, candidates and the Advisor's
 * decisions, the items, and Telegram's search, similar channels and sample
 * posts. No AI session on the machine is offered them. Only the machine the
 * owner chose may call them; any other gets `not_reader` and reads nothing.
 */
import { randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { type Classification, classificationArgs } from "../kb/kb-classify.ts";
import { isOldServer } from "../kb/kb-tools.ts";

/** The Knowledge Base tools, without their group's prefix (`kb_`). */
export const ARCH_TOOLS = {
	reading: "arch_reading",
	report: "arch_report",
	candidatesAdd: "arch_candidates_add",
	decide: "arch_decide",
	itemsAdd: "arch_items_add",
	itemsToTranslate: "arch_items_to_translate",
	itemsTranslate: "arch_items_translate",
	itemsRecent: "arch_items_recent",
	notesSave: "arch_notes_save",
	notesCurrent: "arch_notes_current",
	telegramSearch: "arch_telegram_search",
	telegramSimilar: "arch_telegram_similar",
	telegramSample: "arch_telegram_sample",
} as const;

export type ArchSourceKind = "telegram" | "rss" | "hn_query" | "github_repo" | "bluesky_actor" | "reddit_sub";
export type ArchSourceState = "candidate" | "trial" | "active" | "rejected" | "dropped";
export type ArchReadState = "ok" | "hidden" | "no_ai" | "error" | "waiting_join";
export type ArchDecision = "approve" | "reject" | "later" | "keep" | "drop";

const KINDS: readonly ArchSourceKind[] = ["telegram", "rss", "hn_query", "github_repo", "bluesky_actor", "reddit_sub"];
const STATES: readonly ArchSourceState[] = ["candidate", "trial", "active", "rejected", "dropped"];
const READ_STATES: readonly ArchReadState[] = ["ok", "hidden", "no_ai", "error", "waiting_join"];

/** A source being read (trial or active). */
export interface ArchSource {
	id: number;
	kind: ArchSourceKind;
	/** The channel's username without @, a feed URL, a query… */
	ref: string;
	title: string;
	state: ArchSourceState;
	/** Chat's chat once the account is in the channel; undefined before. */
	chatId: number | undefined;
	/** How far it was read (a Telegram source: the newest seq read, in decimal); undefined until first noted. */
	cursor: string | undefined;
	hiddenFromAi: boolean;
	/** What the last look said of it; undefined when Chat did not say. */
	readState: ArchReadState | undefined;
	/** The short code of the last error (with readState error, e.g. no_credentials); undefined otherwise. */
	error: string | undefined;
	/** When the trial began, Unix ms; undefined when Chat did not say. */
	trialSince: number | undefined;
	seen: number;
	kept: number;
	/** The owner decided on it themselves: the Advisor never decides on it again. */
	ownerDecided: boolean;
}

/** A candidate whose next question to the Advisor is due. */
export interface ArchCandidate {
	id: number;
	kind: ArchSourceKind;
	ref: string;
	title: string;
	score: number;
	sampleReason: string;
	askCount: number;
	ownerDecided: boolean;
}

/** A source Chat lists in any state (rejected and dropped ones too), for the scout to leave out. */
export interface ArchKnown {
	kind: ArchSourceKind;
	ref: string;
}

export interface ArchReading {
	reader: boolean;
	keywords: string[];
	sources: ArchSource[];
	candidates: ArchCandidate[];
	known: ArchKnown[];
}

/** What one look did of a source. */
export interface ArchReport {
	id: number;
	cursor?: string;
	seenAdd: number;
	keptAdd: number;
	readState: ArchReadState;
	/** A short code of lower-case letters and _, with readState error. */
	error?: string;
}

export interface ArchCandidateIn {
	kind: ArchSourceKind;
	ref: string;
	title: string;
	/** 0–100. */
	score: number;
	sampleReason: string;
}

/** One kept item as kb_arch_items_add takes it. */
export interface ArchItemIn {
	itemKey: string;
	kind: string;
	title: string;
	summary: string;
	primaryUrl: string;
	sourceId: number;
	socialScore: number;
	/** 0–100. */
	score: number;
	/** Unix ms. */
	seenAt: number;
}

/** A Telegram channel as search, similar channels list it. */
export interface TelegramChannel {
	username: string;
	title: string;
	participants: number;
}

/** A sample post (text only). */
export interface TelegramPost {
	/** Unix ms; 0 when unknown. */
	date: number;
	text: string;
}

export type ArchCall = (tool: string, args: Record<string, unknown>) => Promise<CallToolResult>;

/** Chat said this machine is not the chosen reader. */
export class ArchNotReader extends Error {
	constructor() {
		super("this machine is not the chosen Architecture reader");
		this.name = "ArchNotReader";
	}
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textOf(result: CallToolResult): string {
	return result.content.map((c) => (c.type === "text" ? c.text : "")).join("");
}

/** The JSON answer of a tool, or an Error with its text cut short. */
function answer(result: CallToolResult): unknown {
	const text = textOf(result);
	if (result.isError === true) {
		if (text.includes("not_reader")) throw new ArchNotReader();
		throw new Error(text.slice(0, 200) || "Chat did not answer");
	}
	if (text.trim() === "") return {};
	return JSON.parse(text) as unknown;
}

function str(value: unknown, max = 2048): string {
	return typeof value === "string" ? value.slice(0, max) : "";
}

function int(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isSafeInteger(value)) return value;
	if (typeof value === "string" && /^-?\d{1,16}$/.test(value)) return Number(value);
	return undefined;
}

/** A timestamp as RFC 3339 text or Unix seconds/ms; undefined otherwise. */
function timeOf(value: unknown): number | undefined {
	if (typeof value === "string" && value !== "" && !/^-?\d+$/.test(value)) {
		const t = Date.parse(value);
		return Number.isNaN(t) ? undefined : t;
	}
	const n = int(value);
	if (n === undefined || n <= 0) return undefined;
	return n < 1e11 ? n * 1000 : n;
}

function pick<T extends string>(list: readonly T[], value: unknown): T | undefined {
	return list.find((v) => v === value);
}

function parseSource(raw: unknown): ArchSource | undefined {
	if (!isRecord(raw)) return undefined;
	const id = int(raw.id);
	const kind = pick(KINDS, raw.kind);
	if (id === undefined || id <= 0 || kind === undefined) return undefined;
	const chatId = int(raw.chat_id);
	return {
		id,
		kind,
		ref: str(raw.ref, 200),
		title: str(raw.title, 120),
		// A source the list gives without its state is one being read.
		state: pick(STATES, raw.state) ?? "active",
		chatId: chatId !== undefined && chatId > 0 ? chatId : undefined,
		cursor: typeof raw.cursor === "string" && raw.cursor !== "" ? raw.cursor.slice(0, 200) : undefined,
		hiddenFromAi: raw.hidden_from_ai === true,
		readState: pick(READ_STATES, raw.read_state),
		error: typeof raw.error === "string" && /^[a-z_]{1,48}$/.test(raw.error) ? raw.error : undefined,
		trialSince: timeOf(raw.trial_since),
		seen: Math.max(0, int(raw.seen) ?? 0),
		kept: Math.max(0, int(raw.kept) ?? 0),
		ownerDecided: raw.decided_by === "owner",
	};
}

function parseCandidate(raw: unknown): ArchCandidate | undefined {
	if (!isRecord(raw)) return undefined;
	const id = int(raw.id);
	const kind = pick(KINDS, raw.kind);
	if (id === undefined || id <= 0 || kind === undefined) return undefined;
	return {
		id,
		kind,
		ref: str(raw.ref, 200),
		title: str(raw.title, 120),
		score: Math.min(100, Math.max(0, int(raw.score) ?? 0)),
		sampleReason: str(raw.sample_reason, 200),
		askCount: Math.max(0, int(raw.ask_count) ?? 0),
		ownerDecided: raw.decided_by === "owner",
	};
}

function parseKnown(raw: unknown): ArchKnown[] {
	return (Array.isArray(raw) ? raw : []).flatMap((k) => {
		if (!isRecord(k)) return [];
		const kind = pick(KINDS, k.kind);
		const ref = str(k.ref, 200);
		return kind !== undefined && ref !== "" ? [{ kind, ref }] : [];
	});
}

/**
 * A new idempotency key of one write. Chat runs a write once per key: a call
 * sent again with the same key after its answer was lost changes nothing
 * twice.
 */
export function archOpId(what: string): string {
	return `tunelo:arch-${what}-${randomUUID()}`;
}

function parseChannels(raw: unknown): TelegramChannel[] {
	const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.channels) ? raw.channels : [];
	return list.flatMap((c) => {
		if (!isRecord(c)) return [];
		const username = str(c.username, 64).replace(/^@/, "");
		if (!/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(username)) return [];
		return [{ username, title: str(c.title, 120), participants: Math.max(0, int(c.participants) ?? 0) }];
	});
}

function parsePosts(raw: unknown): TelegramPost[] {
	const list = Array.isArray(raw) ? raw : isRecord(raw) && Array.isArray(raw.posts) ? raw.posts : isRecord(raw) && Array.isArray(raw.messages) ? raw.messages : [];
	return list.flatMap((p) => (isRecord(p) && typeof p.text === "string" ? [{ date: timeOf(p.date) ?? 0, text: p.text }] : []));
}

/** An item still in its article's own words, as kb_arch_items_to_translate gives it. */
export interface ArchItemToTranslate {
	key: string;
	title: string;
	summary: string;
	/** "" for a post without a link to an article. */
	primaryUrl: string;
}

/** The Vietnamese of one item; `originalTitle` "" keeps the title Chat kept as the article's own. */
export interface ArchTranslation {
	key: string;
	title: string;
	summary: string;
	originalTitle: string;
}

function parseToTranslate(raw: unknown): ArchItemToTranslate[] {
	const list = isRecord(raw) && Array.isArray(raw.items) ? raw.items : [];
	return list.flatMap((it) => {
		if (!isRecord(it)) return [];
		const key = str(it.item_key, 64);
		const title = str(it.title, 200);
		return key !== "" && title !== "" ? [{ key, title, summary: str(it.summary, 1500), primaryUrl: str(it.primary_url) }] : [];
	});
}

/** An item kept lately, as kb_arch_items_recent gives it to the weekly writer. */
export interface ArchRecentItem {
	id: number;
	kind: string;
	/** Vietnamese once translated. */
	title: string;
	summary: string;
	/** The article's own title; "" before the item was translated. */
	originalTitle: string;
	/** "" for a post without a link to an article. */
	primaryUrl: string;
	primaryHost: string;
	sourceCount: number;
	socialScore: number;
	/** 0–100. */
	score: number;
	/** Unix ms; 0 when unknown. */
	firstSeenAt: number;
}

/** A digest or note to keep, its Markdown rendered, with its topic tags and the level Advisor chose when known. */
export interface ArchNoteDoc {
	title: string;
	bodyMd: string;
	tags?: string[] | undefined;
	classification?: Classification | undefined;
}

/** What kb_arch_notes_save takes of one document; `plain` leaves out what an older Chat does not know. */
function noteArgs(d: ArchNoteDoc, plain: boolean): Record<string, unknown> {
	const base = { title: d.title, body_md: d.bodyMd };
	if (plain) return base;
	return { ...base, ...(d.tags && d.tags.length > 0 ? { tags: d.tags } : {}), ...(d.classification ? classificationArgs(d.classification) : {}) };
}

/** One week's writing for kb_arch_notes_save. */
export interface ArchNotesToSave {
	/** The ISO week, as 2026-W49. */
	week: string;
	digest: ArchNoteDoc;
	notes: (ArchNoteDoc & { key: string })[];
}

/** What became of one digest or note: created, updated, unchanged or skipped (with its reason). */
export interface ArchNoteOutcome {
	key: string;
	action: string;
	reason: string;
}

function parseRecent(raw: unknown): ArchRecentItem[] {
	const list = isRecord(raw) && Array.isArray(raw.items) ? raw.items : [];
	return list.flatMap((it) => {
		if (!isRecord(it)) return [];
		const id = int(it.id);
		const title = str(it.title, 200);
		if (id === undefined || id <= 0 || title === "") return [];
		return [
			{
				id,
				kind: str(it.kind, 20),
				title,
				summary: str(it.summary, 1500),
				originalTitle: str(it.original_title, 200),
				primaryUrl: str(it.primary_url),
				primaryHost: str(it.primary_host, 253),
				sourceCount: Math.max(1, int(it.source_count) ?? 1),
				socialScore: Math.max(0, int(it.social_score) ?? 0),
				score: Math.min(100, Math.max(0, int(it.score) ?? 0)),
				firstSeenAt: timeOf(it.first_seen_at) ?? 0,
			},
		];
	});
}

/** An AI-made pattern note as Chat keeps it, for the weekly writer to update. */
export interface ArchCurrentNote {
	key: string;
	title: string;
	/** Cut to 2000 characters by Chat. */
	bodyMd: string;
	/** The sources linked in the whole note. */
	links: string[];
}

function parseCurrent(raw: unknown): ArchCurrentNote[] {
	const list = isRecord(raw) && Array.isArray(raw.notes) ? raw.notes : [];
	return list.flatMap((n) => {
		if (!isRecord(n)) return [];
		const key = str(n.key, 60);
		if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(key)) return [];
		const links = (Array.isArray(n.links) ? n.links : []).flatMap((l) => (typeof l === "string" && /^https?:\/\//.test(l) ? [l.slice(0, 2048)] : [])).slice(0, 20);
		return [{ key, title: str(n.title, 200), bodyMd: str(n.body_md, 2000), links }];
	});
}

function parseOutcomes(raw: unknown): ArchNoteOutcome[] {
	if (!isRecord(raw)) return [];
	const all = [raw.digest, ...(Array.isArray(raw.notes) ? raw.notes : [])];
	return all.flatMap((o) => (isRecord(o) ? [{ key: str(o.key, 60), action: str(o.action, 20), reason: str(o.reason, 40) }] : []));
}

export class ArchRemote {
	constructor(
		private readonly call: ArchCall,
		private readonly machineId: () => number | undefined,
	) {}

	private id(): number {
		const id = this.machineId();
		if (id === undefined) throw new Error("the machine is not registered with Chat");
		return id;
	}

	/** The newest items not translated yet, at most `limit`; none when this machine is not the reader. */
	async itemsToTranslate(limit: number): Promise<ArchItemToTranslate[]> {
		try {
			return parseToTranslate(answer(await this.call(ARCH_TOOLS.itemsToTranslate, { machine_id: this.id(), limit })));
		} catch (err) {
			if (err instanceof ArchNotReader) return [];
			throw err;
		}
	}

	/** Hands back the Vietnamese of items; throws ArchNotReader when another machine was chosen meanwhile. */
	async translate(items: readonly ArchTranslation[], opId: string = archOpId("translate")): Promise<void> {
		if (items.length === 0) return;
		const sent = items.map((t) => ({ item_key: t.key, title: t.title, summary: t.summary, ...(t.originalTitle !== "" ? { original_title: t.originalTitle } : {}) }));
		answer(await this.call(ARCH_TOOLS.itemsTranslate, { machine_id: this.id(), items: sent, op_id: opId }));
	}

	/**
	 * The items kept from `since` up to `until` (Unix ms, excluded), the best first, at most `limit`. Throws ArchNotReader
	 * off the reader, so a week is never taken as empty because another machine reads.
	 */
	async itemsRecent(since: number, until: number, limit: number): Promise<ArchRecentItem[]> {
		const args = { machine_id: this.id(), since: new Date(since).toISOString(), until: new Date(until).toISOString(), limit };
		return parseRecent(answer(await this.call(ARCH_TOOLS.itemsRecent, args)));
	}

	/** The AI-made pattern notes as they stand, for the AI to update; none when this machine is not the reader. */
	async notesCurrent(): Promise<ArchCurrentNote[]> {
		try {
			return parseCurrent(answer(await this.call(ARCH_TOOLS.notesCurrent, { machine_id: this.id() })));
		} catch (err) {
			if (err instanceof ArchNotReader) return [];
			throw err;
		}
	}

	/** Keeps the week's digest and notes; the outcome of the digest first, then of each note. Throws ArchNotReader off the reader. */
	async saveNotes(notes: ArchNotesToSave, opId: string = archOpId("notes")): Promise<ArchNoteOutcome[]> {
		const body = (plain: boolean) => ({
			machine_id: this.id(),
			week: notes.week,
			digest: noteArgs(notes.digest, plain),
			notes: notes.notes.map((n) => ({ key: n.key, ...noteArgs(n, plain) })),
			op_id: opId,
		});
		let result = await this.call(ARCH_TOOLS.notesSave, body(false));
		// An older Chat refuses the topic tags and the level: the notes are kept without them, as before.
		if (isOldServer(result)) result = await this.call(ARCH_TOOLS.notesSave, body(true));
		return parseOutcomes(answer(result));
	}

	/** What to read and decide; nothing when this machine is not the reader. */
	async reading(): Promise<ArchReading> {
		let raw: unknown;
		try {
			raw = answer(await this.call(ARCH_TOOLS.reading, { machine_id: this.id() }));
		} catch (err) {
			if (err instanceof ArchNotReader) return { reader: false, keywords: [], sources: [], candidates: [], known: [] };
			throw err;
		}
		if (!isRecord(raw)) throw new Error("Chat answered something else than the Architecture sources");
		if (raw.reader !== true) return { reader: false, keywords: [], sources: [], candidates: [], known: [] };
		const keywords = (Array.isArray(raw.keywords) ? raw.keywords : []).flatMap((k) => (typeof k === "string" && k.trim() !== "" ? [k.trim().slice(0, 60)] : [])).slice(0, 30);
		const all = Array.isArray(raw.sources) ? raw.sources : [];
		const sources: ArchSource[] = [];
		const candidates: ArchCandidate[] = [];
		for (const s of all) {
			// Candidates may come in the sources list with their state, or in a list of their own.
			if (isRecord(s) && s.state === "candidate") {
				const c = parseCandidate(s);
				if (c) candidates.push(c);
				continue;
			}
			const src = parseSource(s);
			if (src && (src.state === "trial" || src.state === "active")) sources.push(src);
		}
		for (const c of Array.isArray(raw.candidates) ? raw.candidates : []) {
			const cand = parseCandidate(c);
			if (cand && !candidates.some((x) => x.id === cand.id)) candidates.push(cand);
		}
		return { reader: true, keywords, sources, candidates, known: parseKnown(raw.known) };
	}

	/**
	 * Records what a look did; throws ArchNotReader when another machine was chosen meanwhile. A report sent again
	 * after a failure must carry the same `opId`, so Chat counts it once.
	 */
	async report(updates: readonly ArchReport[], opId: string = archOpId("look")): Promise<void> {
		const sources = updates.map((u) => ({
			id: u.id,
			...(u.cursor !== undefined ? { cursor: u.cursor } : {}),
			seen_add: u.seenAdd,
			kept_add: u.keptAdd,
			read_state: u.readState,
			...(u.readState === "error" && u.error !== undefined ? { error: u.error } : {}),
		}));
		answer(await this.call(ARCH_TOOLS.report, { machine_id: this.id(), sources, op_id: opId }));
	}

	async addCandidates(list: readonly ArchCandidateIn[]): Promise<void> {
		if (list.length === 0) return;
		const candidates = list.map((c) => ({ kind: c.kind, ref: c.ref, title: c.title.slice(0, 120), score: Math.round(Math.min(100, Math.max(0, c.score))), sample_reason: c.sampleReason.slice(0, 200) }));
		answer(await this.call(ARCH_TOOLS.candidatesAdd, { machine_id: this.id(), candidates, op_id: archOpId("candidates") }));
	}

	/** The Advisor's decision on a source; `p` is 0–1, sent as 0–100. */
	async decide(id: number, decision: ArchDecision, p: number, reason: string): Promise<void> {
		answer(
			await this.call(ARCH_TOOLS.decide, { machine_id: this.id(), id, decision, p: Math.round(Math.min(1, Math.max(0, p)) * 100), reason: reason.slice(0, 200), op_id: archOpId("decide") }),
		);
	}

	/** Hands items over; Chat refuses the whole batch when one is invalid, naming it («item N: …»). */
	async addItems(items: readonly ArchItemIn[], opId: string = archOpId("items")): Promise<void> {
		if (items.length === 0) return;
		const body = items.map((it) => ({
			item_key: it.itemKey,
			kind: it.kind,
			title: it.title,
			summary: it.summary,
			...(it.primaryUrl !== "" ? { primary_url: it.primaryUrl } : {}),
			source_id: it.sourceId,
			social_score: it.socialScore,
			score: Math.round(Math.min(100, Math.max(0, it.score))),
			seen_at: new Date(it.seenAt).toISOString(),
		}));
		answer(await this.call(ARCH_TOOLS.itemsAdd, { machine_id: this.id(), items: body, op_id: opId }));
	}

	async telegramSearch(query: string): Promise<TelegramChannel[]> {
		return parseChannels(answer(await this.call(ARCH_TOOLS.telegramSearch, { machine_id: this.id(), query: query.slice(0, 60) })));
	}

	async telegramSimilar(username: string): Promise<TelegramChannel[]> {
		return parseChannels(answer(await this.call(ARCH_TOOLS.telegramSimilar, { machine_id: this.id(), username })));
	}

	async telegramSample(username: string, limit: number): Promise<TelegramPost[]> {
		return parsePosts(answer(await this.call(ARCH_TOOLS.telegramSample, { machine_id: this.id(), username, limit: Math.min(30, Math.max(1, limit)) })));
	}
}
