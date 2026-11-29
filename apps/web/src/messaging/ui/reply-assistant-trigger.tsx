// Opening a Telegram chat that is not hidden from AI reads its stored reply
// analysis and, when something waits for an answer (pending), asks the
// machine with the work credentials for one run: once per opening, and not
// again when the chat is opened anew within 30 seconds. Draws nothing: the
// AI box's card (reply-assistant-card.tsx) shows the result. Loaded by the
// chat screen only for Telegram chats.
import type { Chat } from "@achoo254/chat-core";
import { useEffect, useEffectEvent, useRef } from "react";
import { shouldAnalyze } from "../data/reply-analyses-store.ts";
import { useDialog } from "../data/services.tsx";
import { useReplyAssistant } from "./use-reply-assistant.ts";

/** The chat may be analysed at all: Telegram and not hidden from AI (the server checks it again). */
export function analysable(chat: Pick<Chat, "externalApp">, hiddenFromAi: boolean): boolean {
	return chat.externalApp === "telegram" && !hiddenFromAi;
}

function Trigger({ chatId }: { chatId: number }) {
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

export default function ReplyAssistantTrigger({ chat }: { chat: Chat }) {
	const hidden = useDialog(chat.id)?.dialog.hiddenFromAi === true;
	if (!analysable(chat, hidden)) return null;
	// One trigger per opened chat: another chat is another opening.
	return <Trigger key={chat.id} chatId={chat.id} />;
}
