// Asks the machine with the work credentials for one reply analysis of the
// opened chat when something waits for an answer: once per opening, and not
// again when the chat is opened anew within 30 seconds. Draws nothing.
//
// Opening a chat only reads its stored analysis from the server; the machines'
// link (and the device keys it keeps) is set up only when that analysis says
// something waits, so most openings never touch a machine.
import { useEffect, useEffectEvent, useRef, useSyncExternalStore } from "react";
import { replyAnalyses, shouldAnalyze } from "../data/reply-analyses-store.ts";
import { useServices } from "../data/services.tsx";
import { useReplyAssistant } from "./use-reply-assistant.ts";

export default function ReplyAssistantRunner({ chatId }: { chatId: number }) {
	const services = useServices();
	const store = replyAnalyses(services.transport);
	const chat = useSyncExternalStore(
		(listener) => store.subscribe(chatId, listener),
		() => store.get(chatId),
	);
	useEffect(() => {
		void store.refresh(chatId);
	}, [store, chatId]);
	const pending = chat.load.status === "ready" && chat.load.value.pending;
	return pending ? <PendingRunner chatId={chatId} /> : null;
}

function PendingRunner({ chatId }: { chatId: number }) {
	const assistant = useReplyAssistant(chatId);
	const load = assistant.chat.load;
	const pending = load.status === "ready" && load.value.pending;
	const run = assistant.chat.run;
	const running = run?.kind === "asking" || run?.kind === "running";
	const ready = assistant.machine.status === "ready";
	// Asked once for this opening of the chat.
	const asked = useRef(false);
	const ask = useEffectEvent(() => {
		if (asked.current) return;
		asked.current = true;
		if (shouldAnalyze({ pending, running, lastAskedAt: assistant.store.lastAskedAt(chatId), now: Date.now() })) assistant.analyze(false);
	});
	useEffect(() => {
		if (pending && ready) ask();
	}, [pending, ready]);
	return null;
}
