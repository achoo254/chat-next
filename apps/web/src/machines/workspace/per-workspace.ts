// What the panel holds for a workspace beyond its own life: a text being
// edited and files on their way stay when the panel or the drawer closes,
// until the page itself goes. One of each kind per link and workspace.
import type { WsLink } from "./ws-client.ts";

export function perWorkspace<T>(make: (link: WsLink, workspaceId: string) => T): (link: WsLink, workspaceId: string) => T {
	const held = new WeakMap<WsLink, Map<string, T>>();
	return (link, workspaceId) => {
		let of = held.get(link);
		if (of === undefined) held.set(link, (of = new Map()));
		let one = of.get(workspaceId);
		if (one === undefined) of.set(workspaceId, (one = make(link, workspaceId)));
		return one;
	};
}

/** A value read with useSyncExternalStore: replaced whole, its listeners told. */
export class Held<T> {
	private readonly listeners = new Set<() => void>();

	constructor(private value: T) {}

	readonly get = (): T => this.value;

	readonly subscribe = (listener: () => void): (() => void) => {
		this.listeners.add(listener);
		return () => void this.listeners.delete(listener);
	};

	set(value: T): void {
		this.value = value;
		for (const listener of [...this.listeners]) listener();
	}
}
