/**
 * The session distiller running on its own (ADR 0043, plan phase 3): every
 * few minutes the machine looks at its AI sessions that have gone quiet for
 * half an hour and were written in the last days, distills a few of them
 * (session-distill.ts) and keeps each draft through the internal capture
 * tools no AI session is ever offered: it first searches the owner's documents
 * and lets Claude skip the draft, merge it into one of them
 * (`kb_capture_update`) or save a new one (`kb_capture_note`), with topic tags
 * and the level Advisor chose (kb-placement.ts, kb-classify.ts). Each session
 * is handled once (by its id); the op_ids come from the session, so a lost
 * answer retried never writes twice.
 *
 * It waits, without marking the session done, when Chat refuses for a while:
 * the day's cap (kb_capture_cap) or the owner hiding «AI ghi» from AI
 * (kb_capture_off, the owner's switch). It stops for the turn when the
 * machine's Claude is not usable. A local switch (`kbDistill` in the
 * machine's config) turns it off on this machine.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Classification, type CurrentLevel, classificationArgs, currentLevelOf } from "./kb-classify.ts";
import { type Placement, knownBranches, parsePlacement, placementPrompt, similarDocs } from "./kb-placement.ts";
import { type KbCall, callOrPlain, isOldServer, isPaused, textOf } from "./kb-tools.ts";
import { type Crystal, branchesOf, cleanTags, topBranch } from "./kb-topics.ts";
import { type DistillAI, type Outcome, distillSession, originOf, skipReason } from "./session-distill.ts";
import { findSessions, readTranscript, type SessionRef, tuneloKeptSessions } from "./session-transcripts.ts";

export const DISTILL_POLL_MS = 10 * 60_000;
/** The first turn after the service starts: soon, not a whole poll later. */
export const DISTILL_FIRST_MS = 60_000;
export const DISTILL_IDLE_MS = 30 * 60_000;
/** Sessions last written longer ago are not looked at: turning the distiller on does not go through the whole history. */
export const DISTILL_WINDOW_MS = 3 * 86_400_000;
/**
 * Once per machine, the first turns look this far back instead (the owner's call, 06/12/2026), so the sessions of the
 * last two weeks are distilled too; once none is left there, the state records it and the window is back to three days.
 */
export const DISTILL_BACKFILL_MS = 14 * 86_400_000;
/** Sessions distilled per turn at most once the look back is done: the machine's Claude usage stays small. The look back itself goes through all its sessions in one turn (Chat's daily cap still holds). */
export const DISTILL_PER_TURN = 3;
/** Session ids remembered as handled at most (the oldest go first). */
const DONE_KEPT = 2_000;

/** The Knowledge Base tools, without their group's prefix. */
export const CAPTURE_TOOL = "capture_note";
export const CAPTURE_UPDATE_TOOL = "capture_update";
export const CAPTURE_CLASSIFY_TOOL = "capture_classify";
export const TOPIC_ART_TOOL = "capture_topic_art";

export type { KbCallResult as CaptureCallResult } from "./kb-tools.ts";

export interface SessionDistillerDeps {
	/** The machine serves the Knowledge Base tools and the local switch is on. */
	enabled: () => boolean;
	claudeHomes: () => string[];
	codexHome: string;
	dataDir: string;
	chatSessionsDir: string;
	isSensitive: (path: string) => boolean;
	inside: (path: string, dir: string) => boolean;
	/** The machine's Claude, ready to judge and write; undefined when it cannot be used now. */
	ai: () => Promise<Omit<DistillAI, "signal"> | undefined>;
	/** Calls a Knowledge Base tool on Chat with the machine's sign-in (search and get_document, and the internal capture tools). */
	call: KbCall;
	/** Advisor's level for a document (kb-classify.ts); absent: no level is sent and Chat keeps its default. */
	classify?: (note: { title: string; markdown: string }, current?: CurrentLevel) => Promise<Classification>;
	log: (line: string) => void;
	now?: () => number;
}

type State = { done: Record<string, number>; backfilled?: boolean };


export class SessionDistiller {
	private timer: ReturnType<typeof setInterval> | undefined;
	private running = false;
	private readonly stopper = new AbortController();
	/** Failed tries per session this run: a failure that may pass (the AI timed out) is tried once more next turn. */
	private readonly attempts = new Map<string, number>();
	private readonly statePath: string;

	constructor(private readonly deps: SessionDistillerDeps) {
		this.statePath = join(deps.dataDir, "kb-distill-state.json");
	}

	start(): void {
		if (this.timer) return;
		this.timer = setInterval(() => void this.tick(), DISTILL_POLL_MS);
		this.timer.unref();
		setTimeout(() => void this.tick(), DISTILL_FIRST_MS).unref();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
		this.stopper.abort();
	}

	private load(): State {
		try {
			if (existsSync(this.statePath)) {
				const v = JSON.parse(readFileSync(this.statePath, "utf8")) as Partial<State>;
				if (v.done && typeof v.done === "object") return { done: v.done, backfilled: v.backfilled === true };
			}
		} catch {
			// A broken state file starts again: at worst a session is looked at twice, and its op_id keeps it one document.
		}
		return { done: {} };
	}

	private save(state: State): void {
		const entries = Object.entries(state.done).sort((a, b) => b[1] - a[1]).slice(0, DONE_KEPT);
		const tmp = `${this.statePath}.tmp`;
		writeFileSync(tmp, JSON.stringify({ done: Object.fromEntries(entries), backfilled: state.backfilled === true }), { mode: 0o600 });
		renameSync(tmp, this.statePath);
	}

	/** The sessions due now: quiet, recent, not handled yet; oldest first so a backlog clears in order. */
	due(state: State, now: number): SessionRef[] {
		const all = findSessions(this.deps.claudeHomes(), this.deps.codexHome, { limit: 200, idleMs: DISTILL_IDLE_MS, now, exclude: tuneloKeptSessions(this.deps.dataDir) });
		const window = state.backfilled === true ? DISTILL_WINDOW_MS : DISTILL_BACKFILL_MS;
		return all.filter((s) => now - s.mtimeMs <= window && state.done[`${s.tool}:${s.id}`] === undefined).reverse();
	}

	/** One turn; returns how many documents were saved. */
	async tick(): Promise<number> {
		if (this.running || !this.deps.enabled()) return 0;
		this.running = true;
		let saved = 0;
		try {
			const now = (this.deps.now ?? Date.now)();
			const state = this.load();
			const due = this.due(state, now).slice(0, state.backfilled === true ? DISTILL_PER_TURN : Number.POSITIVE_INFINITY);
			if (due.length === 0) {
				// Nothing left even two weeks back: the look back is done for good on this machine.
				if (state.backfilled !== true) {
					state.backfilled = true;
					this.save(state);
				}
				return 0;
			}
			const ai = await this.deps.ai();
			if (ai === undefined) return 0;
			let branches: string[] | undefined;
			const knownTops = async () => (branches ??= await knownBranches(this.deps.call));
			for (const session of due) {
				const key = `${session.tool}:${session.id}`;
				const t = readTranscript(session);
				const outcome = await distillSession(t, skipReason(t, this.deps), { ...ai, signal: this.stopper.signal });
				if (outcome.kind === "failed" && this.stopper.signal.aborted) break;
				let failed = outcome.kind === "failed" ? outcome.error : undefined;
				if (outcome.kind === "draft") {
					const kept = await this.keep(session, outcome, ai, knownTops);
					if (kept === "paused") break;
					if (kept === "saved") saved++;
					if (kept === "failed") failed = "the placement gave no usable answer";
				}
				if (failed !== undefined) {
					this.deps.log(`kb distill: ${key} failed (${failed})`);
					const tries = (this.attempts.get(key) ?? 0) + 1;
					if (tries < 2) {
						this.attempts.set(key, tries);
						continue;
					}
					this.attempts.delete(key);
				}
				state.done[key] = session.mtimeMs;
				this.save(state);
			}
			return saved;
		} catch (err) {
			this.deps.log(`kb distill: turn failed (${(err as Error).message.slice(0, 200)})`);
			return saved;
		} finally {
			this.running = false;
		}
	}
	/**
	 * Saves a draft after searching the owner's documents: Claude skips it, merges it into one of them (capture_update)
	 * or creates a new one (capture_note), with topic tags and the level Advisor chose. On an older Chat (no search
	 * answer, no capture_update, no new arguments) it is saved as before: a new document without them.
	 */
	private async keep(session: SessionRef, outcome: Extract<Outcome, { kind: "draft" }>, ai: Omit<DistillAI, "signal">, knownTops: () => Promise<string[]>): Promise<"saved" | "skipped" | "paused" | "refused" | "failed"> {
		const { call, log } = this.deps;
		const key = `${session.tool}:${session.id}`;
		const { origin, originRef } = originOf(session);
		const draft = outcome.draft;
		const candidates = await similarDocs(call, `${draft.title} ${outcome.topic}`);
		let placement: Placement | undefined;
		if (candidates === undefined) {
			log(`kb distill: ${key} search failed, saving it as a new document without looking for one on the same subject`);
			placement = { action: "create", title: draft.title, markdown: draft.markdown, tags: cleanTags([outcome.topic]) };
		} else {
			// The branches of the documents found count too: a crystal only ever goes with a branch that is really new.
			const branches = [...new Set([...(await knownTops()), ...branchesOf(candidates.map((c) => c.doc.tags))])];
			try {
				const answer = await ai.write.write({ prompt: placementPrompt(draft, candidates, branches), model: ai.writeModel, timeoutMs: ai.timeoutMs, signal: this.stopper.signal });
				const editable = new Set(candidates.filter((c) => c.body !== undefined).map((c) => c.doc.id));
				placement = parsePlacement(answer, { editable, branches, topic: outcome.topic, names: ai.names });
			} catch (err) {
				log(`kb distill: ${key} placement failed (${err instanceof Error ? err.message.slice(0, 160) : "failed"})`);
			}
		}
		if (placement === undefined) return "failed";
		if (placement.action === "skip") {
			log(`kb distill: ${key} skipped, already in the Knowledge Base (${placement.reason.slice(0, 120)})`);
			return "skipped";
		}
		const note = { title: placement.title, markdown: placement.markdown };
		if (placement.action === "update") {
			const target = placement.id;
			const row = candidates?.find((c) => c.doc.id === target)?.doc;
			const r = await call(CAPTURE_UPDATE_TOOL, {
				id: target,
				op_id: `distill-upd:${originRef}`.slice(0, 120),
				title: note.title,
				markdown: note.markdown,
				tags: placement.tags,
				ai_model: ai.writeModel,
				confidence: draft.confidence,
			});
			if (isPaused(r)) {
				log(`kb distill: Chat takes no capture now (${textOf(r).slice(0, 80)})`);
				return "paused";
			}
			if (!r.isError) {
				log(`kb distill: ${key} merged into a document`);
				if (this.deps.classify && row?.classificationBy !== "owner") {
					const c = await this.deps.classify(note, row !== undefined ? currentLevelOf(row) : undefined);
					const cr = await call(CAPTURE_CLASSIFY_TOOL, { id: target, op_id: `distill-cls:${originRef}`.slice(0, 120), ...classificationArgs(c) });
					if (cr.isError && !isOldServer(cr)) log(`kb distill: ${key} level not set (${textOf(cr).slice(0, 120)})`);
				}
				await this.topicArt(placement.tags, placement.crystal);
				return "saved";
			}
			// A document shared or edited meanwhile cannot take the AI's version: the knowledge goes into a new one.
			if (!isOldServer(r) && !/kb_shared|kb_not_found|kb_human_latest|kb_forbidden/.test(textOf(r))) {
				log(`kb distill: ${key} not merged (${textOf(r).slice(0, 160)})`);
				return "refused";
			}
		}
		const plain = { title: note.title, markdown: note.markdown, lang: "vi", origin, origin_ref: originRef, ai_model: ai.writeModel, confidence: draft.confidence, op_id: `distill:${originRef}`.slice(0, 120) };
		const level = this.deps.classify ? classificationArgs(await this.deps.classify(note)) : {};
		const r = await callOrPlain(call, CAPTURE_TOOL, { ...plain, tags: placement.tags, ...level }, plain);
		if (isPaused(r)) {
			log(`kb distill: Chat takes no capture now (${textOf(r).slice(0, 80)})`);
			return "paused";
		}
		if (r.isError) {
			log(`kb distill: ${key} not saved (${textOf(r).slice(0, 160)})`);
			return "refused";
		}
		log(`kb distill: ${key} saved as a document`);
		await this.topicArt(placement.tags, placement.crystal);
		return "saved";
	}

	/** The crystal of a new top-level branch; an older Chat without the tool is fine. */
	private async topicArt(tags: readonly string[], crystal: Crystal | undefined): Promise<void> {
		const branch = topBranch(tags[0] ?? "");
		if (crystal === undefined || branch === "") return;
		const r = await this.deps.call(TOPIC_ART_TOOL, { branch, crystal });
		if (r.isError && !isOldServer(r)) this.deps.log(`kb distill: the crystal of a branch was not set (${textOf(r).slice(0, 120)})`);
	}
}

