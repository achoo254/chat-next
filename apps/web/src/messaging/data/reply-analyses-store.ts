// The reply assistant's state per chat, shared by the trigger that runs when
// the user opens a Telegram chat and the card in the AI box: the stored
// analysis with the chat's profiles (GetChatAnalysis, read again on
// UpdateChatAnalysis), what the machine says of the run it does
// (ChatAnalyzeState) and when this device last asked for one, so opening the
// chat again within 30 seconds does not ask twice. One store per transport.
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

/** What the machine said of the run it does for the chat (ChatAnalyzeState), or why none could start. */
export type ReplyRun =
	| { readonly kind: "asking"; readonly machine: string }
	| { readonly kind: "running"; readonly machine: string; readonly model: string }
	| { readonly kind: "failed"; readonly error: string }
	| { readonly kind: "cap" | "no_credentials" | "not_allowed" | "signed_out" | "outdated" };

export interface ReplyChat {
	readonly load: ReplyLoad;
	readonly run: ReplyRun | null;
}

const EMPTY: ReplyChat = { load: { status: "loading" }, run: null };

/** Whether the opened chat should ask a machine for an analysis now. */
export function shouldAnalyze(input: { readonly pending: boolean; readonly running: boolean; readonly lastAskedAt: number | undefined; readonly now: number }): boolean {
	if (!input.pending || input.running) return false;
	return input.lastAskedAt === undefined || input.now - input.lastAskedAt >= ANALYZE_DEBOUNCE_MS;
}

export class ReplyAnalyses {
	private readonly chats = new Map<number, ReplyChat>();
	private readonly asked = new Map<number, number>();
	private readonly listeners = new Map<number, Set<() => void>>();
	private readonly loads = new Map<number, Promise<void>>();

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

	/** Reads the chat's stored analysis; what is shown stays while it loads again. */
	refresh(chatId: number): Promise<void> {
		const running = this.loads.get(chatId);
		if (running !== undefined) return running;
		const load = (async () => {
			try {
				const value = await this.api.chatAnalysis(chatId);
				this.update(chatId, { load: { status: "ready", value } });
			} catch (err) {
				const reason = analysisRefusal(err);
				if (reason !== "other") this.update(chatId, { load: { status: "refused", reason } });
				else if (this.get(chatId).load.status !== "ready") this.update(chatId, { load: { status: "error" } });
			} finally {
				this.loads.delete(chatId);
			}
		})();
		this.loads.set(chatId, load);
		return load;
	}

	/** When this device last asked a machine to analyse the chat. */
	lastAskedAt(chatId: number): number | undefined {
		return this.asked.get(chatId);
	}

	markAsked(chatId: number, at: number): void {
		this.asked.set(chatId, at);
	}

	setRun(chatId: number, run: ReplyRun | null): void {
		this.update(chatId, { run });
	}

	private update(chatId: number, change: Partial<ReplyChat>): void {
		this.chats.set(chatId, { ...this.get(chatId), ...change });
		for (const listener of [...(this.listeners.get(chatId) ?? [])]) listener();
	}
}

const stores = new WeakMap<Transport, ReplyAnalyses>();

export function replyAnalyses(transport: Transport): ReplyAnalyses {
	let store = stores.get(transport);
	if (store === undefined) {
		store = new ReplyAnalyses(replyAssistantClient(transport));
		stores.set(transport, store);
	}
	return store;
}
