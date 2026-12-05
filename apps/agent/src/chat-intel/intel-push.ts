/**
 * Hands the kept items to the owner's security news in Chat's Knowledge Base
 * (`kb_intel_add_items`), with the machine's own sign-in to Chat. The tool is
 * called internally, never offered to an AI session on the machine, so a
 * message that talks an AI into "adding news" has nothing to call.
 *
 * Items go in batches of at most 20. An item the server took is marked sent
 * (as it was at its `lastAt`); one that changed since, because another group
 * carried it, goes again and updates the same entry (the key is the item's id).
 * Anything that fails is tried again at the next turn.
 */
import type { IntelItem, IntelItems } from "./intel-items.ts";

export const INTEL_PUSH_MS = 60_000;
export const INTEL_PUSH_BATCH = 20;

/** The Knowledge Base tool, without its group's prefix. */
export const INTEL_TOOL = "intel_add_items";

/** What a tool call answered: an error, or not. */
export interface IntelCallResult {
	isError?: boolean | undefined;
}

export interface IntelPusherDeps {
	items: IntelItems;
	/** Whether the machine serves the Knowledge Base tools. */
	enabled: () => boolean;
	/** Calls a Knowledge Base tool on Chat with the machine's sign-in; rejects when it cannot reach Chat. */
	call: (tool: string, args: Record<string, unknown>) => Promise<IntelCallResult>;
	log: (line: string) => void;
}

/** What the server is sent for an item: the shape of the `kb_intel_add_items` input. */
export function pushBody(it: IntelItem): Record<string, unknown> {
	return {
		key: it.id,
		category: it.category,
		trust: it.trust,
		score: Math.min(1, Math.max(0, it.score)),
		text: it.text,
		cves: it.cves.slice(0, 10),
		entities: it.entities.slice(0, 20),
		linkHosts: it.linkHosts.slice(0, 10),
		chatCount: Math.min(100, Math.max(1, it.chatIds.length)),
		firstSeenAt: Math.round(it.firstAt),
		lastSeenAt: Math.round(it.lastAt),
	};
}

export class IntelPusher {
	private timer: ReturnType<typeof setInterval> | undefined;
	private running = false;

	constructor(private readonly deps: IntelPusherDeps) {}

	start(): void {
		if (this.timer) return;
		this.timer = setInterval(() => void this.push(), INTEL_PUSH_MS);
		this.timer.unref();
	}

	stop(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = undefined;
	}

	/** Hands over what is pending; returns how many items the server took. */
	async push(): Promise<number> {
		if (this.running || !this.deps.enabled()) return 0;
		this.running = true;
		try {
			const pending = this.deps.items.pending();
			if (pending.length === 0) return 0;
			let taken = 0;
			for (let i = 0; i < pending.length; i += INTEL_PUSH_BATCH) {
				const batch = pending.slice(i, i + INTEL_PUSH_BATCH);
				if (!(await this.send(batch))) break;
				this.deps.items.markPushed(new Map(batch.map((it) => [it.id, it.lastAt])));
				taken += batch.length;
			}
			return taken;
		} catch (err) {
			this.deps.log(`chat intel: push failed (${(err as Error).message})`);
			return 0;
		} finally {
			this.running = false;
		}
	}

	private async send(batch: readonly IntelItem[]): Promise<boolean> {
		const result = await this.deps.call(INTEL_TOOL, { items: batch.map(pushBody) });
		if (result.isError) {
			this.deps.log("chat intel: Chat did not take the items; they wait");
			return false;
		}
		return true;
	}
}
