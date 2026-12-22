/**
 * `chat_draft_reply`: the AI of a chat's session hands the user a reply to send. Nothing leaves the machine: the call
 * itself, with the draft whole in its input, is what the chat's panel shows as a draft card with «Đưa vào ô soạn tin»
 * (the user edits and sends it from the composer). A draft is a tool call rather than text the AI quotes, so the panel
 * offers a draft only when one was written.
 * `chat_draft_contact_profile` works the same way for the AI part of the contact profile of a private chat's person: the
 * card opens the profile's form with the proposal in it, and only the user saves it.
 */
import { z } from "zod";
import type { ToolRegistrar } from "./groups.js";
import { ok } from "./mcp-result.js";

/** A Telegram message holds at most this many characters. */
export const DRAFT_MAX = 4096;

const draftSchema = z.object({
	text: z.string().trim().min(1).max(DRAFT_MAX).describe("The whole message, exactly as the user would send it, in the language of the chat"),
});

/** What a contact profile's AI part holds (server/internal/replyassist). */
export const PROFILE_SUMMARY_MAX = 2000;
const PROFILE_TOPICS_MAX = 20;
const PROFILE_TOPIC_MAX = 64;

const profileSchema = z.object({
	summary: z
		.string()
		.trim()
		.min(1)
		.max(PROFILE_SUMMARY_MAX)
		.describe("The whole new relationship summary, in the user's language, 2 to 5 sentences: who the person is to the user, how the two address each other, what they work on or talk about now. Facts from the messages only, no guesses."),
	topics: z
		.array(z.string().trim().min(1).max(PROFILE_TOPIC_MAX).regex(/^[^,\n]*$/, "a topic holds no comma or line break"))
		.max(PROFILE_TOPICS_MAX)
		.describe("The topics of the recent messages, newest first, a few words each, without commas; usually 3 to 6"),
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
	tools.registerTool(
		"draft_contact_profile",
		{
			title: "Propose a contact profile update",
			description:
				"In a private chat: propose a new relationship summary and recent topics for the user's contact profile of the other person, shown as a card in the chat's panel; the user reviews it and saves it themselves. Saves nothing. Both fields replace what the profile holds, so first read the profile (chat_get_contact_profiles) and the chat's recent messages, keep what still holds and drop what is out of date. Use only this chat's messages. Call it only when the user asks to update the profile.",
			inputSchema: profileSchema,
			annotations: { readOnlyHint: true, openWorldHint: false },
		},
		async () => ok({ shown: true, note: "The proposal is on the user's panel; nothing was saved." }),
	);
}
