// A chat's name as its list shows it (a private chat by the other person's name); null while the chat is not loaded.
import { useCopy } from "../copy/use-copy.ts";
import { dialogTitle } from "../data/format.ts";
import { useChat, useDialog, useUser } from "../data/services.tsx";

export function useChatTitle(chatId: number): string | null {
	const copy = useCopy();
	const chat = useChat(chatId);
	const view = useDialog(chatId);
	const peer = useUser(chat?.type === "private" ? chat.peerUserId : 0);
	return chat == null ? null : dialogTitle({ chat, peer: view?.peer ?? peer ?? null }, copy);
}
