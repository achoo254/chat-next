// Opening a Telegram chat that is not hidden from AI reads its stored reply
// analysis and may ask a machine for a new one (reply-assistant-runner.tsx).
// Draws nothing: the AI box's card (reply-assistant-card.tsx) shows the
// result. The chat screen loads this small gate for Telegram chats; the
// runner, with the machines' link code, loads behind it.
import type { Chat } from "@achoo254/chat-core";
import { Suspense, lazy } from "react";
import { useDialog } from "../data/services.tsx";

const ReplyAssistantRunner = lazy(() => import("./reply-assistant-runner.tsx"));

/** The chat may be analysed at all: Telegram and not hidden from AI (the server checks it again). */
export function analysable(chat: Pick<Chat, "externalApp">, hiddenFromAi: boolean): boolean {
	return chat.externalApp === "telegram" && !hiddenFromAi;
}

export default function ReplyAssistantTrigger({ chat }: { chat: Chat }) {
	const hidden = useDialog(chat.id)?.dialog.hiddenFromAi === true;
	if (!analysable(chat, hidden)) return null;
	// One runner per opened chat: another chat is another opening.
	return (
		<Suspense fallback={null}>
			<ReplyAssistantRunner key={chat.id} chatId={chat.id} />
		</Suspense>
	);
}
