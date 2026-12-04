// The threat-intelligence sources of this machine: chats the owner marked to be
// read for news that touches their work. Only the list lives here; reading,
// scoring and handing on come later and never reach a chat hidden from AI.
// Sources are only read, never written to.
import { ErrorCode, ErrorReason } from "@achoo254/chat-proto/remote/remote";
import { AgentError } from "../core/agent-core.ts";
import type { IntelSource, IntelStore } from "./intel-store.ts";

/** Most chats a machine reads as sources. */
export const MAX_INTEL_SOURCES = 50;
const TITLE_MAX = 120;

/** What the reader says of a source (the proto's ChatIntelItemState). */
export type IntelState = "active" | "hidden" | "error" | "no-key" | "signed-out";

export interface IntelItemView {
	chatId: string;
	title: string;
	app: string;
	state: IntelState;
}

/** What a device asks for (ChatIntelSet). */
export interface IntelSetInput {
	chatId: bigint;
	title: string;
	app: string;
}

function invalid(message: string): AgentError {
	return new AgentError(ErrorCode.INVALID, message, { reason: ErrorReason.UNSPECIFIED });
}

export class IntelSources {
	private sources: IntelSource[];
	private readonly listeners = new Set<(items: IntelItemView[]) => void>();
	/** What only the running reader knows: not kept across a restart. */
	private readonly states = new Map<string, IntelState>();

	constructor(
		private readonly store: IntelStore,
		private readonly now: () => number = Date.now,
		private readonly log: (line: string) => void = () => undefined,
	) {
		this.sources = store.load();
	}

	/** Calls `fn` with every item each time the list changes; returns how to stop. */
	onChange(fn: (items: IntelItemView[]) => void): () => void {
		this.listeners.add(fn);
		return () => {
			this.listeners.delete(fn);
		};
	}

	list(): IntelItemView[] {
		return this.sources.map((s) => ({ chatId: s.chatId, title: s.title, app: s.app, state: this.states.get(s.chatId) ?? "active" }));
	}

	/** Adds a chat as a source, or refreshes the title of one (ChatIntelSet); every item after it. */
	set(input: IntelSetInput): IntelItemView[] {
		if (input.chatId <= 0n || input.chatId > BigInt(Number.MAX_SAFE_INTEGER)) throw invalid("chat id must be a positive integer");
		const app = input.app.trim().toLowerCase();
		if (!/^[a-z0-9_-]{0,32}$/.test(app)) throw invalid("app must be a short lowercase name");
		const title = input.title.replace(/\p{Cc}+/gu, " ").trim().slice(0, TITLE_MAX);
		const chatId = String(input.chatId);
		const found = this.sources.find((s) => s.chatId === chatId);
		let next: IntelSource[];
		if (found) {
			if (title === "" || (found.title === title && found.app === app)) return this.list();
			next = this.sources.map((s) => (s === found ? { ...s, title, app } : s));
		} else {
			if (this.sources.length >= MAX_INTEL_SOURCES) throw invalid(`at most ${MAX_INTEL_SOURCES} chats can be sources`);
			next = [...this.sources, { chatId, title, app, lastSeenSeq: null, createdAt: this.now() }];
		}
		this.commit(next);
		this.log(`chat intel: chat ${chatId} is a source`);
		return this.list();
	}

	/** Stops reading a chat and forgets it (ChatIntelRemove); every item after it. */
	remove(chatId: bigint): IntelItemView[] {
		const id = String(chatId);
		if (this.sources.some((s) => s.chatId === id)) {
			this.states.delete(id);
			this.commit(this.sources.filter((s) => s.chatId !== id));
			this.log(`chat intel: chat ${id} is no longer a source`);
		}
		return this.list();
	}

	/** The saved sources, for the reader. */
	entries(): readonly IntelSource[] {
		return this.sources;
	}

	/** What the reader says of a source; a device hears of a change at once. */
	setState(chatId: string, state: IntelState): void {
		if ((this.states.get(chatId) ?? "active") === state) return;
		if (!this.sources.some((s) => s.chatId === chatId)) return;
		this.states.set(chatId, state);
		this.emit();
	}

	/** Notes the newest message read of a source (null: read from its newest message again); saved, but no device is told. */
	setSeen(chatId: string, seq: number | null): void {
		const source = this.sources.find((s) => s.chatId === chatId);
		if (!source || source.lastSeenSeq === seq) return;
		const next = this.sources.map((s) => (s === source ? { ...s, lastSeenSeq: seq } : s));
		this.store.save(next);
		this.sources = next;
	}

	/** The list on disk first: a device hears of a change only once it is saved, and a write that fails leaves the list as it was. */
	private commit(next: IntelSource[]): void {
		this.store.save(next);
		this.sources = next;
		this.emit();
	}

	private emit(): void {
		const items = this.list();
		for (const fn of this.listeners) fn(items);
	}
}
