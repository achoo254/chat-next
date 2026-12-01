// Whether this account sees Knowledge: its sidebar entry, its top bar icon
// and «Lưu vào Knowledge» in the message menu. Ships with the chat screens,
// so it stays tiny: the client that asks the server (kb-client.ts) loads only
// once the browser is idle after startup, never with the first screen.
//
// Knowledge shows only while the server serves it to this user (the status's
// `readable`): with KB_ENABLED off, or while the previous app still holds the
// data, Chat looks exactly as before. The last answer is kept per account in
// this browser so the entry does not pop in at every start; the server's
// answer always wins.
import type { Transport } from "@connectrpc/connect";
import { useEffect, useSyncExternalStore } from "react";
import type { KbStatus } from "./kb-api.ts";

export interface KbAccess {
	/** The sidebar entry, the routes and the save action exist. */
	readonly visible: boolean;
	/** Saving and other writes are allowed now (not while data moves or a restore holds it). */
	readonly writable: boolean;
}

const HIDDEN: KbAccess = { visible: false, writable: false };
const READ_ONLY: KbAccess = { visible: true, writable: false };
const READ_WRITE: KbAccess = { visible: true, writable: true };

const STORAGE_PREFIX = "kb:access:";

interface Gate {
	access: KbAccess;
	/** The server was asked (or is being asked) since this app started. */
	asked: boolean;
	readonly listeners: Set<() => void>;
}

const gates = new WeakMap<Transport, Map<number, Gate>>();

function stored(userId: number): KbAccess {
	try {
		const value = window.localStorage.getItem(STORAGE_PREFIX + String(userId));
		return value === "rw" ? READ_WRITE : value === "r" ? READ_ONLY : HIDDEN;
	} catch {
		return HIDDEN;
	}
}

function store(userId: number, access: KbAccess): void {
	try {
		const key = STORAGE_PREFIX + String(userId);
		if (!access.visible) window.localStorage.removeItem(key);
		else window.localStorage.setItem(key, access.writable ? "rw" : "r");
	} catch {
		// Private mode or a full storage: the entry then waits for the server at each start.
	}
}

function gateOf(transport: Transport, userId: number): Gate {
	let byUser = gates.get(transport);
	if (byUser === undefined) {
		byUser = new Map();
		gates.set(transport, byUser);
	}
	let gate = byUser.get(userId);
	if (gate === undefined) {
		gate = { access: stored(userId), asked: false, listeners: new Set() };
		byUser.set(userId, gate);
	}
	return gate;
}

/** The access a status grants; null status: the server answered kb_disabled. */
export function accessOf(status: KbStatus | null): KbAccess {
	if (status === null || !status.readable) return HIDDEN;
	return status.writable ? READ_WRITE : READ_ONLY;
}

/** Records what the server just said (the Knowledge screen's own status call, or the idle check). */
export function noteKbStatus(transport: Transport, userId: number, status: KbStatus | null): void {
	const gate = gateOf(transport, userId);
	gate.asked = true;
	const next = accessOf(status);
	store(userId, next);
	if (next.visible === gate.access.visible && next.writable === gate.access.writable) return;
	gate.access = next;
	for (const listener of gate.listeners) listener();
}

/**
 * Asks the server once per app start, when the browser is idle. Not tied to
 * the component that first asked: the sidebar, the top bar and the message
 * menu come and go, and one answer serves them all. A failed call (offline)
 * keeps the last answer.
 */
function check(transport: Transport, userId: number): void {
	const gate = gateOf(transport, userId);
	if (gate.asked) return;
	gate.asked = true;
	const run = () => {
		import("./kb-client.ts")
			.then(({ kbClient }) => kbClient(transport).status())
			.then(
				(status) => noteKbStatus(transport, userId, status),
				(err: unknown) => {
					const kind = err instanceof Error && "kind" in err ? err.kind : "other";
					if (kind === "disabled") noteKbStatus(transport, userId, null);
					// The server was not reached: the next screen that shows the entry asks again.
					else if (kind === "network") gate.asked = false;
				},
			);
	};
	if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(run, { timeout: 5000 });
	else setTimeout(run, 2000);
}

/** Whether Knowledge shows for this user on this transport; asks the server once the app is idle. */
export function useKbAccess(transport: Transport, userId: number): KbAccess {
	const gate = gateOf(transport, userId);
	const access = useSyncExternalStore(
		(listener) => {
			gate.listeners.add(listener);
			return () => gate.listeners.delete(listener);
		},
		() => gate.access,
	);
	useEffect(() => {
		check(transport, userId);
	}, [transport, userId]);
	return access;
}
