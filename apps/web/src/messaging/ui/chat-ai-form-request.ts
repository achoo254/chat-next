// The AI panel's «Cài đặt AI của chat này» opens the chat's info, whose AI
// settings (chat-ai-form.tsx) load after it: the request waits here until
// they show, and is taken once.
let requested = 0;

export function requestChatAiForm(chatId: number): void {
	requested = chatId;
}

/** Whether the chat's AI settings were asked for; the request is done then. */
export function takeChatAiFormRequest(chatId: number): boolean {
	if (requested !== chatId) return false;
	requested = 0;
	return true;
}
