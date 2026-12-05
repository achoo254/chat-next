/**
 * Hands the kept items to the owner's private Tình báo in Hành Trình, with the
 * machine's own sign-in. Every level of `tunelo config hanhtrinh`
 * but off makes the sign-in ask for the scope `ht:intel`; `intel` asks for
 * nothing else, the others add their own scopes, so the machine can hand over
 * news and keep the app's other news and tools as well. `add_intel_items` is
 * in no group's allowedTools, so no AI session on the machine can call it and
 * a message that talks an AI into "adding news" has nothing to call.
 *
 * Items go in batches of at most 20. An item the server took is marked sent
 * (as it was at its `lastAt`); one that changed since, because another group
 * carried it, goes again and updates the same entry (the key is the item's id).
 * Anything that fails is tried again at the next turn.
 */
import type { IntelItem, IntelItems } from "./intel-items.ts";

export const INTEL_PUSH_MS = 60_000;
export const INTEL_PUSH_BATCH = 20;
const CALL_TIMEOUT_MS = 30_000;

export const INTEL_TOOL = "add_intel_items";

export interface IntelPusherDeps {
	items: IntelItems;
	/** Whether the machine's level is not off. */
	enabled: () => boolean;
	/** Hành Trình's MCP address and the machine's token for it; undefined when not signed in. */
	target: () => Promise<{ url: string; token: string } | undefined>;
	fetch?: typeof fetch;
	log: (line: string) => void;
}

/** What the server is sent for an item: the shape of its `add_intel_items` input. */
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
			const target = await this.deps.target();
			if (!target) return 0;
			let taken = 0;
			for (let i = 0; i < pending.length; i += INTEL_PUSH_BATCH) {
				const batch = pending.slice(i, i + INTEL_PUSH_BATCH);
				if (!(await this.send(target, batch))) break;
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

	private async send(target: { url: string; token: string }, batch: readonly IntelItem[]): Promise<boolean> {
		const doFetch = this.deps.fetch ?? fetch;
		const res = await doFetch(target.url, {
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${target.token}` },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: INTEL_TOOL, arguments: { items: batch.map(pushBody) } } }),
			signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
		});
		if (!res.ok) {
			this.deps.log(`chat intel: Hành Trình answered ${res.status}; the items wait`);
			return false;
		}
		const answer = (await res.json().catch(() => undefined)) as { error?: unknown; result?: { isError?: boolean } } | undefined;
		if (!answer || answer.error || answer.result?.isError) {
			this.deps.log("chat intel: Hành Trình did not take the items; they wait");
			return false;
		}
		return true;
	}
}
