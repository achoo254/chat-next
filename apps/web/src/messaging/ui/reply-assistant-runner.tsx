// Asks the machine with the work credentials for one reply analysis of the
// opened chat when something waits for an answer: once per opening, and not
// again when the chat is opened anew within 30 seconds. Draws nothing.
import { useEffect, useEffectEvent, useRef } from "react";
import { shouldAnalyze } from "../data/reply-analyses-store.ts";
import { useReplyAssistant } from "./use-reply-assistant.ts";

export default function ReplyAssistantRunner({ chatId }: { chatId: number }) {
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
