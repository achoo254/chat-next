/**
 * The weekly digest and pattern notes of the Architecture menu: after each
 * ISO week (Monday 00:00 to the next Monday, Vietnam time) the reader
 * machine's Claude reads the news kept that week (kb_arch_items_recent) and
 * the pattern notes it wrote before (kb_arch_notes_current), and writes a
 * Vietnamese digest of the week and up to five pattern notes (problem,
 * solution, trade-offs, when to use, technologies, sources), which Chat keeps
 * as the owner's private notes, tagged as architecture digests and patterns
 * (kb_arch_notes_save). A topic written before is updated from its current
 * text, its earlier sources kept, as a new version of the same document; a
 * note the owner edited is theirs and Chat never overwrites it. Each goes with
 * its topic tag under «Kiến trúc» and the level Advisor chose
 * (kb/kb-classify.ts), like every document the machine writes. AI sessions
 * recall the notes through the normal search.
 *
 * The week due is the latest one that ended and has no digest yet: a machine
 * off for several weeks writes only that one. The very first digest needs
 * ARCH_NOTES_FIRST_MIN_ITEMS items in its week, later ones one. A bad answer
 * is asked again at most twice for a week. A digest written but not kept
 * (Chat down, a network error) waits on disk (arch-notes.json in tunelo's
 * data folder, owner-only) with its operation id and is sent again, never
 * written again, after 1, 2, 4… hours (at most 24); it is dropped after
 * seven days. Nothing runs when the machine is not the reader or has no
 * Claude signed in.
 *
 * The news was written by strangers: it goes to the AI as data inside
 * markers, with no tool, no MCP and no setting (the machine's one-shot
 * writer), and its answer is read and cleaned by arch-notes-text.ts.
 */
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { writePrivateFile } from "@tunelo/client";
import { type Classification, isLevel } from "../kb/kb-classify.ts";
import { cleanTags } from "../kb/kb-topics.ts";
import { type ArchNotesDraft, notesPrompt, parseNotes, pickItems, renderDigest, renderNote } from "./arch-notes-text.ts";
import { ArchNotReader, type ArchNoteDoc, type ArchNotesToSave, type ArchRemote, archOpId } from "./arch-remote.ts";

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
/** How often the writer checks whether a week is due. */
const NOTES_CHECK_MS = HOUR_MS;
/** How soon after the service starts the writer first looks. */
export const ARCH_NOTES_FIRST_LOOK_MS = 5 * 60_000;
/** Items the week needs before the very first digest is written. */
export const ARCH_NOTES_FIRST_MIN_ITEMS = 10;
/** Items asked of Chat, and the best of them given to the AI. */
export const ARCH_NOTES_ASK_ITEMS = 80;
export const ARCH_NOTES_USE_ITEMS = 60;
/** Answers asked for one week: the first and at most two more after a bad one. */
export const ARCH_NOTES_TRIES_PER_WEEK = 3;
/** A digest not kept is sent again after 1, 2, 4… hours, at most this long apart, and dropped after a week. */
export const ARCH_NOTES_SAVE_BACKOFF_MAX_MS = DAY_MS;
export const ARCH_NOTES_PENDING_TTL_MS = WEEK_MS;
/** When the writer last wrote and how its week went, in tunelo's data folder (owner-only). */
export const ARCH_NOTES_FILE = "arch-notes.json";
/** Vietnam time, where a week begins on Monday. */
const VN_OFFSET_MS = 7 * HOUR_MS;

export interface ArchNotesDeps {
	dataDir: string;
	remote: Pick<ArchRemote, "itemsRecent" | "notesCurrent" | "saveNotes">;
	/** The architecture features are on for this machine (it may still not be the reader). */
	enabled: () => boolean;
	/** The machine's Claude, or undefined when it has none signed in. */
	ai: () => Promise<{ ask: (prompt: string, signal: AbortSignal) => Promise<string> } | undefined>;
	/** Advisor's level for each digest and note (kb/kb-classify.ts); absent: none is sent and Chat keeps its default. */
	classify?: (note: { title: string; markdown: string }) => Promise<Classification>;
	log: (line: string) => void;
	now?: () => number;
	/** How often it checks; tests set it. */
	checkMs?: number;
}

/** A digest written and not kept yet: sent again with the same operation id. */
interface PendingSave {
	week: string;
	opId: string;
	notes: ArchNotesToSave;
	createdAt: number;
	saveFailures: number;
	nextTryAt: number;
}

interface NotesState {
	/** The last week whose digest Chat kept; "" before the first. */
	lastWeek: string;
	/** A week looked at and found too thin to write about. */
	checkedWeek: string;
	/** The week the bad answers count for, and how many. */
	failWeek: string;
	failures: number;
	pending: PendingSave | undefined;
}

const EMPTY: NotesState = { lastWeek: "", checkedWeek: "", failWeek: "", failures: 0, pending: undefined };

/** Monday 00:00 in Vietnam of the week holding `ms`, as Unix ms. */
export function weekStart(ms: number): number {
	const day = Math.floor((ms + VN_OFFSET_MS) / DAY_MS);
	// 1970-01-01 was a Thursday: day 0 is 3 days after a Monday.
	const sinceMonday = (day + 3) % 7;
	return (day - sinceMonday) * DAY_MS - VN_OFFSET_MS;
}

/** The ISO week of `ms` in Vietnam time, as 2026-W49. */
export function isoWeek(ms: number): string {
	const d = new Date(ms + VN_OFFSET_MS);
	const day = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
	// The Thursday of the week decides its year.
	const weekday = day.getUTCDay() === 0 ? 7 : day.getUTCDay();
	day.setUTCDate(day.getUTCDate() + 4 - weekday);
	const yearStart = Date.UTC(day.getUTCFullYear(), 0, 1);
	const week = Math.ceil(((day.getTime() - yearStart) / DAY_MS + 1) / 7);
	return `${day.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

/** The latest ISO week that ended before `now`: its label, start and end (excluded), Unix ms. */
export function lastEndedWeek(now: number): { week: string; start: number; end: number } {
	const end = weekStart(now);
	const start = end - WEEK_MS;
	return { week: isoWeek(start), start, end };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** A level kept in the file, whole or not at all. */
function parseClassification(raw: unknown): Classification | undefined {
	if (!isRecord(raw) || !isLevel(raw.level) || !isRecord(raw.meta) || !isRecord(raw.meta.probabilities)) return undefined;
	const p = raw.meta.probabilities;
	const verdict = raw.meta.verdict;
	if (verdict !== "confident" && verdict !== "unsure" && verdict !== "fallback") return undefined;
	const prob = (v: unknown) => (typeof v === "number" && v >= 0 && v <= 1 ? v : 0);
	return { level: raw.level, meta: { probabilities: { public: prob(p.public), normal: prob(p.normal), confidential: prob(p.confidential) }, verdict } };
}

function parseDoc(raw: unknown): ArchNoteDoc | undefined {
	if (!isRecord(raw)) return undefined;
	const title = text(raw.title);
	const bodyMd = text(raw.bodyMd);
	if (title === "" || bodyMd === "") return undefined;
	const tags = cleanTags(raw.tags);
	const classification = parseClassification(raw.classification);
	return { title, bodyMd, ...(tags.length > 0 ? { tags } : {}), ...(classification ? { classification } : {}) };
}

/** A digest waiting to be kept, as written to the file; undefined when the file does not hold one whole. */
function parsePending(raw: unknown): PendingSave | undefined {
	if (!isRecord(raw) || !isRecord(raw.notes) || !Array.isArray(raw.notes.notes)) return undefined;
	const week = text(raw.week);
	const opId = text(raw.opId);
	const digest = parseDoc(raw.notes.digest);
	if (week === "" || opId === "" || digest === undefined) return undefined;
	const notes: ArchNotesToSave["notes"] = [];
	for (const n of raw.notes.notes) {
		const doc = parseDoc(n);
		const key = isRecord(n) ? text(n.key) : "";
		if (doc === undefined || key === "") return undefined;
		notes.push({ key, ...doc });
	}
	return { week, opId, notes: { week, digest, notes }, createdAt: count(raw.createdAt), saveFailures: count(raw.saveFailures), nextTryAt: count(raw.nextTryAt) };
}

export class ArchNotesWriter {
	private timer: ReturnType<typeof setInterval> | undefined;
	private firstLook: ReturnType<typeof setTimeout> | undefined;
	private running: Promise<void> | undefined;
	private readonly stopper = new AbortController();
	private readonly now: () => number;
	/** The "no Claude" line is logged once until Claude is back. */
	private saidNoClaude = false;

	constructor(private readonly deps: ArchNotesDeps) {
		this.now = deps.now ?? Date.now;
	}

	start(): void {
		const every = this.deps.checkMs ?? NOTES_CHECK_MS;
		if (this.timer || every <= 0) return;
		this.timer = setInterval(() => void this.tick(), every);
		this.timer.unref?.();
		this.firstLook = setTimeout(() => void this.tick(), Math.min(every, ARCH_NOTES_FIRST_LOOK_MS));
		this.firstLook.unref?.();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		if (this.firstLook) clearTimeout(this.firstLook);
		this.timer = undefined;
		this.firstLook = undefined;
		this.stopper.abort();
	}

	/** One check; runs never overlap. */
	tick(): Promise<void> {
		if (this.stopper.signal.aborted) return Promise.resolve();
		this.running ??= this.run()
			.then(() => undefined)
			.catch((err: unknown) => {
				if (!(err instanceof ArchNotReader) && !this.stopper.signal.aborted) this.deps.log(`architecture: the weekly notes failed (${(err as Error).message.slice(0, 200)})`);
			})
			.finally(() => {
				this.running = undefined;
			});
		return this.running;
	}

	/** One check: sends a digest waiting to be kept, or writes the week due; whether Chat kept one. Public for tests. */
	async run(): Promise<boolean> {
		if (!this.deps.enabled()) return false;
		const now = this.now();
		const state = this.state();
		if (state.pending !== undefined) {
			if (now - state.pending.createdAt <= ARCH_NOTES_PENDING_TTL_MS) {
				return now < state.pending.nextTryAt ? false : this.send(state, state.pending);
			}
			this.deps.log(`architecture: the weekly notes of ${state.pending.week} were never kept and are dropped`);
			state.pending = undefined;
			this.save(state);
		}
		const target = lastEndedWeek(now);
		if (state.lastWeek === target.week || state.checkedWeek === target.week) return false;
		if (state.failWeek === target.week && state.failures >= ARCH_NOTES_TRIES_PER_WEEK) return false;
		const recent = await this.deps.remote.itemsRecent(target.start, target.end, ARCH_NOTES_ASK_ITEMS);
		// The very first digest waits for a week worth writing about.
		if (recent.length < (state.lastWeek === "" ? ARCH_NOTES_FIRST_MIN_ITEMS : 1)) {
			this.save({ ...state, checkedWeek: target.week });
			return false;
		}
		const ai = await this.deps.ai();
		if (!ai) {
			if (!this.saidNoClaude) this.deps.log("architecture: the weekly notes are skipped: Claude is not signed in on this machine");
			this.saidNoClaude = true;
			return false;
		}
		this.saidNoClaude = false;
		const current = await this.deps.remote.notesCurrent();
		const items = pickItems(recent, ARCH_NOTES_USE_ITEMS);
		const allowed = new Set([...items.map((it) => it.primaryUrl).filter((u) => u !== ""), ...current.flatMap((n) => n.links)]);
		let draft: ArchNotesDraft | undefined;
		try {
			const answer = await ai.ask(notesPrompt(target.week, items, current), this.stopper.signal);
			draft = parseNotes(answer, allowed);
			if (!draft) this.deps.log(`architecture: the AI's weekly notes were not the JSON asked for (it began: ${JSON.stringify(answer.slice(0, 80))})`);
		} catch (err) {
			if (this.stopper.signal.aborted) return false;
			this.deps.log(`architecture: the AI could not write the weekly notes (${(err as Error).message.slice(0, 200)})`);
		}
		if (!draft) {
			const failures = (state.failWeek === target.week ? state.failures : 0) + 1;
			this.save({ ...state, failWeek: target.week, failures });
			if (failures >= ARCH_NOTES_TRIES_PER_WEEK) this.deps.log(`architecture: the weekly notes of ${target.week} are given up after ${failures} answers`);
			return false;
		}
		const earlier = new Map(current.map((n) => [n.key, n.links]));
		const notes: ArchNotesToSave = {
			week: target.week,
			digest: await this.classified(renderDigest(target.week, draft.digest)),
			notes: [],
		};
		for (const n of draft.notes) notes.notes.push(await this.classified(renderNote(n, earlier.get(n.key) ?? [])));
		const pending: PendingSave = { week: target.week, opId: archOpId("notes"), notes, createdAt: now, saveFailures: 0, nextTryAt: now };
		this.save({ ...state, pending });
		return this.send({ ...state, pending }, pending);
	}

	/** The document with Advisor's level, when the machine has a classifier. */
	private async classified<T extends ArchNoteDoc>(doc: T): Promise<T> {
		if (!this.deps.classify) return doc;
		return { ...doc, classification: await this.deps.classify({ title: doc.title, markdown: doc.bodyMd }) };
	}

	/** Sends a written digest with its operation id; on failure it waits 1, 2, 4… hours (at most 24) before the next try. */
	private async send(state: NotesState, pending: PendingSave): Promise<boolean> {
		try {
			const outcomes = await this.deps.remote.saveNotes(pending.notes, pending.opId);
			this.save({ ...state, lastWeek: pending.week, failWeek: "", failures: 0, pending: undefined });
			const skipped = outcomes.filter((o) => o.action === "skipped");
			this.deps.log(
				`architecture: the weekly notes of ${pending.week} were kept (${pending.notes.notes.length} pattern notes${skipped.length > 0 ? `; skipped: ${skipped.map((o) => `${o.key} ${o.reason}`).join(", ")}` : ""})`,
			);
			return true;
		} catch (err) {
			if (err instanceof ArchNotReader) {
				// Another machine reads now: what this one wrote is not its to keep.
				this.save({ ...state, pending: undefined });
				throw err;
			}
			const saveFailures = pending.saveFailures + 1;
			const wait = Math.min(ARCH_NOTES_SAVE_BACKOFF_MAX_MS, HOUR_MS * 2 ** (saveFailures - 1));
			this.save({ ...state, pending: { ...pending, saveFailures, nextTryAt: this.now() + wait } });
			this.deps.log(`architecture: the weekly notes of ${pending.week} were not kept (${(err as Error).message.slice(0, 200)}); sent again in ${wait / HOUR_MS} h`);
			return false;
		}
	}

	private file(): string {
		return join(this.deps.dataDir, ARCH_NOTES_FILE);
	}

	/** The kept state; a missing or broken file is "never ran". */
	private state(): NotesState {
		try {
			const raw = JSON.parse(readFileSync(this.file(), "utf8")) as unknown;
			if (!isRecord(raw)) return { ...EMPTY };
			return {
				lastWeek: text(raw.lastWeek),
				checkedWeek: text(raw.checkedWeek),
				failWeek: text(raw.failWeek),
				failures: Math.floor(count(raw.failures)),
				pending: parsePending(raw.pending),
			};
		} catch {
			return { ...EMPTY };
		}
	}

	private save(state: NotesState): void {
		try {
			mkdirSync(this.deps.dataDir, { recursive: true, mode: 0o700 });
			writePrivateFile(this.file(), `${JSON.stringify({ version: 2, ...state })}\n`);
		} catch (err) {
			this.deps.log(`architecture: ${ARCH_NOTES_FILE} not written (${(err as Error).message})`);
		}
	}
}
