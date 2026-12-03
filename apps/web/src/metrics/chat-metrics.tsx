// Metric boards inside the chat screens, kept tiny because the message
// list ships with the first screen: the reads of the open chat (which
// numbers a source of the user read from which message), the chip under
// such a message, and the «Nguồn dữ liệu» block of a group's info panel.
// The chip, the block and the requests load only when the chat is a
// source of the user's (metrics-gate.ts says which chats are).
//
// The server reads a new message right after it arrives (a second or so),
// so the reads of the open chat are asked again shortly after new messages
// show, and once more a little later: near real time, without a realtime
// event of its own.
import { lazy, Suspense, useEffect, useSyncExternalStore } from "react";
import type { Transport } from "@connectrpc/connect";
import { useServices } from "../messaging/data/services.tsx";
import type { MessageRead } from "./metrics-api.ts";
import { useMetricsVisible, useSourceChat } from "./metrics-gate.ts";

const MetricChip = lazy(() => import("./metric-chip.tsx"));
const ChatSourceBlock = lazy(() => import("./chat-source-block.tsx"));

/** At most this many of the newest loaded messages are asked about. */
const MAX_SEQS = 200;
/** Asked this long after the messages changed, and again after FOLLOW_UP_MS. */
const SETTLE_MS = 1500;
const FOLLOW_UP_MS = 6000;

const reads = new Map<number, ReadonlyMap<number, MessageRead>>();
const listeners = new Set<() => void>();

function emit(): void {
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

function fetchReads(transport: Transport, chatId: number, seqs: readonly number[]): void {
	if (seqs.length === 0) return;
	import("./metrics-client.ts")
		.then(({ metricsClient }) => metricsClient(transport).messageReads(chatId, seqs))
		.then(
			(list) => {
				const next = new Map(reads.get(chatId) ?? []);
				for (const seq of seqs) next.delete(seq);
				for (const r of list) next.set(r.seq, r);
				reads.set(chatId, next);
				emit();
			},
			() => {
				// Offline or the feature turned off: the chips stay as they were.
			},
		);
}

/** How the user's sources read a message; undefined when none did (or the chat is no source). */
export function useMetricRead(chatId: number, seq: number): MessageRead | undefined {
	return useSyncExternalStore(subscribe, () => reads.get(chatId)?.get(seq));
}

/**
 * Keeps the reads of an open chat fresh while it is a source of the user's:
 * seqs are its loaded messages (any order), signature changes when they do.
 */
export function useMetricReadsWatch(chatId: number, seqs: () => readonly number[], signature: string): void {
	const { transport, self } = useServices();
	const source = useSourceChat(transport, self.id, chatId);
	const active = source !== null;
	useEffect(() => {
		if (!active) return;
		const pick = () => [...seqs()].sort((a, b) => b - a).slice(0, MAX_SEQS);
		const first = setTimeout(() => fetchReads(transport, chatId, pick()), SETTLE_MS);
		const again = setTimeout(() => fetchReads(transport, chatId, pick()), FOLLOW_UP_MS);
		return () => {
			clearTimeout(first);
			clearTimeout(again);
		};
		// seqs is read when the timers fire; signature says when to start them again.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [active, transport, chatId, signature]);
}

/** The chip under a message a source of the user read; nothing otherwise. */
export function MetricChipSlot({ chatId, seq }: { chatId: number; seq: number }) {
	const read = useMetricRead(chatId, seq);
	if (read === undefined) return null;
	return (
		<Suspense fallback={null}>
			<MetricChip chatId={chatId} read={read} />
		</Suspense>
	);
}

/** «Nguồn dữ liệu» in a group's info panel while metric boards show for the user. */
export function ChatSourceSlot({ chatId }: { chatId: number }) {
	const { transport, self } = useServices();
	if (!useMetricsVisible(transport, self.id)) return null;
	return (
		<Suspense fallback={null}>
			<ChatSourceBlock chatId={chatId} />
		</Suspense>
	);
}
