// The reply assistant and the contact profiles as the screens see them
// (ReplyAssistantService, mapped in reply-assistant-client.ts). Types only:
// the startup bundle may import this module without the Connect runtime.
// Profiles are the "Danh bạ" sections Telegram and Zalo: kept per person of a
// bridge account, never linked across apps, and separate from the privacy
// contacts (they change no audience).

export type ContactApp = "telegram" | "zalo";

/** Who the person is to the user; "" when not set (never for a saved profile). */
export type ContactRole = "boss" | "colleague" | "other_dept" | "family" | "";

export const CONTACT_ROLES: readonly Exclude<ContactRole, "">[] = ["boss", "colleague", "other_dept", "family"];

export interface ContactProfile {
	readonly userId: number;
	readonly app: ContactApp;
	readonly displayName: string;
	readonly addressForm: string;
	readonly role: ContactRole;
	readonly department: string;
	readonly projects: readonly string[];
	readonly notes: string;
	/** Telegram only: proposed by the AI, saved and edited by the user. */
	readonly aiSummary: string;
	readonly aiTopics: readonly string[];
	/** Unix seconds; 0 when the AI never wrote. */
	readonly aiUpdatedAt: number;
	readonly updatedAt: number;
	/** Changes with every write; undefined from an older server (never 0: that means no profile). */
	readonly revision: number | undefined;
}

/** What the user enters for a profile (the AI fields only for Telegram). */
export interface ProfileInput {
	readonly userId: number;
	readonly displayName: string;
	readonly addressForm: string;
	readonly role: Exclude<ContactRole, "">;
	readonly department: string;
	readonly projects: readonly string[];
	readonly notes: string;
	/** Unset keeps what the profile holds (and must stay unset for Zalo). */
	readonly aiSummary?: string;
	readonly aiTopics?: readonly string[];
	/** The chat an AI wrote these AI fields from: hidden from AI, it withholds them. Unset when the user wrote them. */
	readonly aiSourceChatId?: number;
	/** The revision this was made from (0: there was no profile): another one now is refused (isProfileChanged). Unset writes over any. */
	readonly expectedRevision?: number;
}

/** Values a new profile's form starts with (the person card, the AI box). */
export interface ProfilePrefill {
	readonly displayName?: string;
	readonly role?: ContactRole;
	readonly department?: string;
	readonly projects?: readonly string[];
}

/** The AI part an AI proposed for a profile (chat_draft_contact_profile), from the messages of `chatId`. */
export interface ProfileProposal {
	readonly chatId: number;
	readonly summary: string;
	readonly topics: readonly string[];
}

/** The user's AI settings of one chat. */
export interface ChatAiSettings {
	readonly chatId: number;
	/** What the user tells the AI about this chat; at most INSTRUCTIONS_MAX characters. */
	readonly instructions: string;
}

/** Characters of a chat's instructions the server keeps (Unicode code points). */
export const INSTRUCTIONS_MAX = 2000;

export interface ReplyAssistantApi {
	profiles(): Promise<ContactProfile[]>;
	upsertProfile(input: ProfileInput): Promise<ContactProfile>;
	deleteProfile(userId: number): Promise<void>;
	chatSettings(chatId: number): Promise<ChatAiSettings>;
	/** Replaces them; no instructions removes them. */
	setChatSettings(settings: ChatAiSettings): Promise<ChatAiSettings>;
	/** The chats with settings of their own, the last changed first. */
	listChatSettings(): Promise<ChatAiSettings[]>;
}
