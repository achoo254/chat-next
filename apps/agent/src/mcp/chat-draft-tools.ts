/**
 * `chat_draft_reply`: the AI of a chat's session hands the user a reply to send. Nothing leaves the machine: the call
 * itself, with the draft whole in its input, is what the chat's panel shows as a draft card with «Đưa vào ô soạn tin»
 * (the user edits and sends it from the composer). A draft is a tool call rather than text the AI quotes, so the panel
 * offers a draft only when one was written.
 */
import { z } from "zod";
import type { ToolRegistrar } from "./groups.js";
import { ok } from "./mcp-result.js";

/** A Telegram message holds at most this many characters. */
export const DRAFT_MAX = 4096;

const draftSchema = z.object({
	text: z.string().trim().min(1).max(DRAFT_MAX).describe("The whole message, exactly as the user would send it, in the language of the chat"),
});

export function registerChatDraftTools(tools: ToolRegistrar): void {
	tools.registerTool(
		"draft_reply",
		{
			title: "Draft a reply",
			description:
				"Show the user a reply they could send in this chat, as a draft card in the chat's panel; the user puts it in the composer and sends it themselves. Sends nothing. Call it once per draft, every time you write a reply for the user to send; never describe a draft in text without calling it.",
			inputSchema: draftSchema,
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async () => ok({ shown: true, note: "The draft is on the user's panel; nothing was sent." }),
	);
}
