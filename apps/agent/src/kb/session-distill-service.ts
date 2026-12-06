/**
 * The session distiller running on its own (ADR 0043, plan phase 3): every
 * few minutes the machine looks at its AI sessions that have gone quiet for
 * half an hour and were written in the last days, distills a few of them
 * (session-distill.ts) and saves each draft into the owner's «AI ghi»
 * collection through `kb_capture_note`, an internal tool no AI session is
 * ever offered. Each session is handled once (by its id); the op_id comes from
 * the session, so a lost answer retried never writes twice.
 *
 * It waits, without marking the session done, when Chat refuses for a while:
 * the day's cap (kb_capture_cap) or the owner hiding «AI ghi» from AI
 * (kb_capture_off, the owner's switch). It stops for the turn when the
 * machine's Claude is not usable. A local switch (`kbDistill` in the
 * machine's config) turns it off on this machine.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type DistillAI, distillSession, originOf, skipReason } from "./session-distill.ts";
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

/** The Knowledge Base tool, without its group's prefix. */
export const CAPTURE_TOOL = "capture_note";

export interface CaptureCallResult {
	isError?: boolean | undefined;
	content?: readonly { type: string; text?: string }[];
}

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
	/** Calls an internal Knowledge Base tool on Chat with the machine's sign-in. */
	call: (tool: string, args: Record<string, unknown>) => Promise<CaptureCallResult>;
	log: (line: string) => void;
	now?: () => number;
}

type State = { done: Record<string, number>; backfilled?: boolean };

const textOf = (r: CaptureCallResult) => (r.content ?? []).map((c) => c.text ?? "").join(" ");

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
			for (const session of due) {
				const key = `${session.tool}:${session.id}`;
				const t = readTranscript(session);
				const outcome = await distillSession(t, skipReason(t, this.deps), { ...ai, signal: this.stopper.signal });
				if (outcome.kind === "failed" && this.stopper.signal.aborted) break;
				if (outcome.kind === "draft") {
					const { origin, originRef } = originOf(session);
					const result = await this.deps.call(CAPTURE_TOOL, {
						title: outcome.draft.title,
						markdown: outcome.draft.markdown,
						lang: "vi",
						origin,
						origin_ref: originRef,
						ai_model: ai.writeModel,
						confidence: outcome.draft.confidence,
						op_id: `distill:${originRef}`.slice(0, 120),
					});
					if (result.isError) {
						const why = textOf(result);
						if (/kb_capture_cap|kb_capture_off|kb_closed|kb_read_only/.test(why)) {
							// Chat takes no capture for now: the session waits for a later turn.
							this.deps.log(`kb distill: Chat takes no capture now (${why.slice(0, 80)})`);
							break;
						}
						this.deps.log(`kb distill: ${key} not saved (${why.slice(0, 160)})`);
					} else {
						saved++;
						this.deps.log(`kb distill: ${key} saved as a document`);
					}
				} else if (outcome.kind === "failed") {
					this.deps.log(`kb distill: ${key} failed (${outcome.error})`);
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
}
