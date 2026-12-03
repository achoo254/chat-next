// Whether this account sees metric boards (ADR 0036): the «Kinh doanh»
// entry, its routes, the chip under messages of a source, the group's
// «Nguồn dữ liệu» block and «Dạy mẫu từ tin này». Ships with the chat
// screens, so it stays tiny: the client that asks the server
// (metrics-client.ts) loads only once the browser is idle after startup.
//
// Metric boards show only while the server says so for this user
// (GetMetricsStatus); off (METRICS_ENABLED, or not on the owners' list),
// Chat looks exactly as before. The last answer is kept per account in this
// browser so the entry does not pop in at every start; the server's answer
// always wins. The same store keeps the chats the user's sources read.
import type { Transport } from "@connectrpc/connect";
import { useEffect, useSyncExternalStore } from "react";
import type { SourceChat } from "./metrics-api.ts";

const STORAGE_PREFIX = "metrics:access:";

interface Gate {
	visible: boolean;
	asked: boolean;
	chats: readonly SourceChat[];
	chatsAsked: boolean;
	readonly listeners: Set<() => void>;
}

const gates = new WeakMap<Transport, Map<number, Gate>>();

function stored(userId: number): boolean {
	try {
		return window.localStorage.getItem(STORAGE_PREFIX + String(userId)) === "1";
	} catch {
		return false;
	}
}

function store(userId: number, visible: boolean): void {
	try {
		const key = STORAGE_PREFIX + String(userId);
		if (visible) window.localStorage.setItem(key, "1");
		else window.localStorage.removeItem(key);
	} catch {
		// Private mode or a full storage: the entry waits for the server at each start.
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
		gate = { visible: stored(userId), asked: false, chats: [], chatsAsked: false, listeners: new Set() };
		byUser.set(userId, gate);
	}
	return gate;
}

function emit(gate: Gate): void {
	for (const listener of gate.listeners) listener();
}

/** Records what the server said (the screen's own status call, or the idle check). */
export function noteMetricsStatus(transport: Transport, userId: number, enabled: boolean): void {
	const gate = gateOf(transport, userId);
	gate.asked = true;
	store(userId, enabled);
	if (gate.visible === enabled) return;
	gate.visible = enabled;
	if (!enabled) gate.chats = [];
	emit(gate);
}

function idle(run: () => void): void {
	if (typeof window.requestIdleCallback === "function") window.requestIdleCallback(run, { timeout: 5000 });
	else setTimeout(run, 2000);
}

function check(transport: Transport, userId: number): void {
	const gate = gateOf(transport, userId);
	if (gate.asked) return;
	gate.asked = true;
	idle(() => {
		import("./metrics-client.ts")
			.then(({ metricsClient }) => metricsClient(transport).status())
			.then(
				(enabled) => noteMetricsStatus(transport, userId, enabled),
				(err: unknown) => {
					// Not reached (offline): the next screen that shows the entry asks again.
					if (err instanceof Error && "kind" in err && err.kind === "network") gate.asked = false;
				},
			);
	});
}

function subscribe(gate: Gate) {
	return (listener: () => void) => {
		gate.listeners.add(listener);
		return () => gate.listeners.delete(listener);
	};
}

/** Whether metric boards show for this user; asks the server once the app is idle. */
export function useMetricsVisible(transport: Transport, userId: number): boolean {
	const gate = gateOf(transport, userId);
	const visible = useSyncExternalStore(subscribe(gate), () => gate.visible);
	useEffect(() => {
		check(transport, userId);
	}, [transport, userId]);
	return visible;
}

/** Asks again for the chats the user's sources read (a source was added, paused or removed). */
export function refreshSourceChats(transport: Transport, userId: number): void {
	const gate = gateOf(transport, userId);
	if (!gate.visible) return;
	gate.chatsAsked = true;
	import("./metrics-client.ts")
		.then(({ metricsClient }) => metricsClient(transport).sourceChats())
		.then(
			(chats) => {
				gate.chats = chats;
				emit(gate);
			},
			() => {
				gate.chatsAsked = false;
			},
		);
}

/** The source reading a chat, when the user has one (the first of them); asks the server once. */
export function useSourceChat(transport: Transport, userId: number, chatId: number): SourceChat | null {
	const gate = gateOf(transport, userId);
	const visible = useMetricsVisible(transport, userId);
	const chats = useSyncExternalStore(subscribe(gate), () => gate.chats);
	useEffect(() => {
		if (visible && !gate.chatsAsked) refreshSourceChats(transport, userId);
	}, [visible, gate, transport, userId]);
	return visible ? (chats.find((c) => c.chatId === chatId) ?? null) : null;
}
