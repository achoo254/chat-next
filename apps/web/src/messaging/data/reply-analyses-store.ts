// The reply assistant's state per chat, shared by the trigger that runs when
// the user opens a Telegram chat and the card in the AI box: the stored
// analysis with the chat's profiles (GetChatAnalysis, read again on
// UpdateChatAnalysis), what the machine says of the run it does
// (ChatAnalyzeState, followed by reply-run.ts) and when this device last asked
// for one, so opening the chat again within 30 seconds does not ask twice. One
// store per transport and user.
import type { Transport } from "@connectrpc/connect";
import type { AnalysisRefusal, ChatAnalysisState, ReplyAssistantApi } from "./reply-assistant-api.ts";
import { analysisRefusal, replyAssistantClient } from "./reply-assistant-client.ts";

/** Opening a chat again within this time asks no machine again. */
export const ANALYZE_DEBOUNCE_MS = 30_000;

export type ReplyLoad =
	| { readonly status: "loading" }
	| { readonly status: "ready"; readonly value: ChatAnalysisState }
	| { readonly status: "refused"; readonly reason: AnalysisRefusal }
	| { readonly status: "error" };

/** The machine a run goes on: its ref in the directory, and its name. */
export interface RunMachine {
	readonly ref: string;
	readonly name: string;
}

/** A run as it was asked for: on which machine, on the strong model or not, and when (this device's clock, ms). */
export interface RunStart {
	readonly machine: RunMachine;
	readonly deep: boolean;
	readonly startedAt: number;
}

/**
 * What the machine said of the run it does for the chat (ChatAnalyzeState), how it ended, or why none could start.
 * - done: its result is stored as `analysisId`; superseded: a newer one was stored already, its own was not kept;
 * - lost: the connection was lost meanwhile; the machine may still store a result.
 */
export type ReplyRun =
	| ({ readonly kind: "asking" } & RunStart)
	| ({ readonly kind: "running"; readonly model: string } & RunStart)
	| { readonly kind: "done"; readonly analysisId: number }
	| { readonly kind: "failed"; readonly error: string }
	| { readonly kind: "superseded" | "lost" | "cap" | "not_allowed" | "signed_out" | "outdated" };

export interface ReplyChat {
	readonly load: ReplyLoad;
	readonly run: ReplyRun | null;
	/** The stored analysis was read since the chat was last opened. */
	readonly current: boolean;
	/** Messages changed since it was read: who waits may be someone else. */
	readonly outdated: boolean;
}

const EMPTY: ReplyChat = { load: { status: "loading" }, run: null, current: false, outdated: false };

/** The stored analysis's id; 0 when there is none, or none was read. */
export function analysisIdOf(load: ReplyLoad): number {
	return load.status === "ready" ? (load.value.analysis?.id ?? 0) : 0;
}

/** The run asked for or going on; null when none is. */
export function activeRun(run: ReplyRun | null): RunStart | null {
	return run?.kind === "asking" || run?.kind === "running" ? run : null;
}

/** The machine a run asked for or going on is on; null when none is. */
export function runningOn(run: ReplyRun | null): RunMachine | null {
	return activeRun(run)?.machine ?? null;
}

/** Whether the opened chat should ask a machine for an analysis now. */
export function shouldAnalyze(input: { readonly pending: boolean; readonly running: boolean; readonly lastAskedAt: number | undefined; readonly now: number }): boolean {
	if (!input.pending || input.running) return false;
	return input.lastAskedAt === undefined || input.now - input.lastAskedAt >= ANALYZE_DEBOUNCE_MS;
}

export class ReplyAnalyses {
	private readonly chats = new Map<number, ReplyChat>();
	private readonly asked = new Map<number, number>();
	private readonly listeners = new Map<number, Set<() => void>>();
	private readonly loads = new Map<number, Promise<boolean>>();
	/** Chats asked for again while a read ran: that read's answer may be older, so they are read again after it. */
	private readonly stale = new Set<number>();
	/** Stops following the machine of each chat's run. */
	private readonly follows = new Map<number, () => void>();

	constructor(readonly api: ReplyAssistantApi) {}

	get(chatId: number): ReplyChat {
		return this.chats.get(chatId) ?? EMPTY;
	}

	subscribe(chatId: number, listener: () => void): () => void {
		let set = this.listeners.get(chatId);
		if (set === undefined) {
			set = new Set();
			this.listeners.set(chatId, set);
		}
		set.add(listener);
		return () => set.delete(listener);
	}

	/**
	 * Reads the chat's stored analysis; what is shown stays while it loads again. Resolves true once a read that
	 * started after this call succeeded, false when it failed. `messagesChanged`: who waits is not known until then.
	 */
	refresh(chatId: number, messagesChanged = false): Promise<boolean> {
		if (messagesChanged && !this.get(chatId).outdated) this.update(chatId, { outdated: true });
		const running = this.loads.get(chatId);
		if (running !== undefined) {
			this.stale.add(chatId);
			return running;
		}
		const load = (async () => {
			let read: boolean;
			do {
				this.stale.delete(chatId);
				read = await this.read(chatId);
			} while (this.stale.has(chatId));
			this.loads.delete(chatId);
			return read;
		})();
		this.loads.set(chatId, load);
		return load;
	}

	private async read(chatId: number): Promise<boolean> {
		try {
			const value = await this.api.chatAnalysis(chatId);
			const before = this.get(chatId);
			// A run whose connection was lost: another result came, so what became of it is no longer a question.
			const settled = before.run?.kind === "lost" && (value.analysis?.id ?? 0) !== analysisIdOf(before.load);
			this.update(chatId, { load: { status: "ready", value }, current: true, ...(this.stale.has(chatId) ? {} : { outdated: false }), ...(settled ? { run: null } : {}) });
			return true;
		} catch (err) {
			const reason = analysisRefusal(err);
			if (reason !== "other") this.update(chatId, { load: { status: "refused", reason } });
			else if (this.get(chatId).load.status !== "ready") this.update(chatId, { load: { status: "error" } });
			return false;
		}
	}

	/** When this device last asked a machine to analyse the chat. */
	lastAskedAt(chatId: number): number | undefined {
		return this.asked.get(chatId);
	}

	markAsked(chatId: number, at: number): void {
		this.asked.set(chatId, at);
	}

	/** A run begins; `stop` stops following its machine once the run ends or another begins. */
	beginRun(chatId: number, start: RunStart, stop: () => void): void {
		this.follows.get(chatId)?.();
		this.follows.set(chatId, stop);
		this.update(chatId, { run: { kind: "asking", ...start } });
	}

	/** The connection to the machine of the run under way was lost: nothing more is heard of it, what it stores is read. */
	loseRun(chatId: number): void {
		if (activeRun(this.get(chatId).run) === null) return;
		this.setRun(chatId, { kind: "lost" });
		void this.refresh(chatId);
	}

	/** The user left the chat: how its last run ended was told, and the next opening reads the stored analysis anew. */
	leave(chatId: number): void {
		const { run } = this.get(chatId);
		this.update(chatId, { current: false, ...(run?.kind === "done" || run?.kind === "superseded" ? { run: null } : {}) });
	}

	/** What became of the chat's run; null: there is none to tell of (another machine was picked). */
	setRun(chatId: number, run: ReplyRun | null): void {
		if (runningOn(run) === null) {
			this.follows.get(chatId)?.();
			this.follows.delete(chatId);
		}
		this.update(chatId, { run });
	}

	private update(chatId: number, change: Partial<ReplyChat>): void {
		this.chats.set(chatId, { ...this.get(chatId), ...change });
		for (const listener of [...(this.listeners.get(chatId) ?? [])]) listener();
	}
}

const stores = new WeakMap<Transport, { readonly userId: number; readonly store: ReplyAnalyses }>();

/** The store of `userId`: the transport outlives a change of the signed-in user, what one user saw does not. */
export function replyAnalyses(transport: Transport, userId: number): ReplyAnalyses {
	const held = stores.get(transport);
	if (held?.userId === userId) return held.store;
	const store = new ReplyAnalyses(replyAssistantClient(transport));
	stores.set(transport, { userId, store });
	return store;
}
