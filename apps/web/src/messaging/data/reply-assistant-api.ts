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
	/** Telegram only: written by the analyses, editable by the user. */
	readonly aiSummary: string;
	readonly aiTopics: readonly string[];
	/** Unix seconds; 0 when the AI never wrote. */
	readonly aiUpdatedAt: number;
	readonly updatedAt: number;
	/** Changes with every write; undefined from an older server (never 0: that means no profile). */
	readonly revision: number | undefined;
	readonly openItemCount: number;
}

export type OpenItemStatus = "open" | "done" | "dismissed";

export interface OpenItem {
	readonly id: number;
	readonly profileUserId: number;
	readonly chatId: number;
	readonly text: string;
	/** "owner": the user owes it; "they": the person does. */
	readonly direction: "owner" | "they" | "";
	/** Unix seconds; 0 without a due time. */
	readonly dueAt: number;
	readonly status: OpenItemStatus;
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

export interface ContactCandidate {
	readonly userId: number;
	readonly app: ContactApp | "";
	readonly name: string;
	readonly messageCount: number;
	/** The role a machine guessed; "" when none did. */
	readonly suggestedRole: ContactRole;
}

export interface StoredAnalysis {
	readonly id: number;
	readonly chatId: number;
	readonly throughSeq: number;
	readonly deep: boolean;
	readonly model: string;
	readonly machineId: number;
	readonly resultJson: string;
	readonly durationMs: number;
	readonly createdAt: number;
}

/** Messages from one time to another that the analyses have not all read. */
export interface UnreadMessages {
	/** How many the time holds; UNREAD_COUNT_MAX + 1 for more. */
	readonly count: number;
	/** Unix seconds of the oldest and the newest. */
	readonly firstDate: number;
	readonly lastDate: number;
}

export const UNREAD_COUNT_MAX = 1000;

export interface ChatAnalysisState {
	readonly analysis: StoredAnalysis | null;
	readonly profiles: readonly ContactProfile[];
	readonly openItems: readonly OpenItem[];
	readonly pending: boolean;
	readonly pendingSeqs: readonly number[];
	/** Who sent the newest of them; 0 when nothing waits, or an older server does not say. */
	readonly newestPendingFromId: number;
	/** Whose summary and topics an analysis of this chat neither reads nor changes; empty from an older server. */
	readonly withheldSummaryIds: readonly number[];
	/** Null when every message up to the analysis was read, or an older server does not say. */
	readonly unread: UnreadMessages | null;
	/** The user wrote after the newest message the analysis read; false from an older server. */
	readonly ownerWroteSince: boolean;
	/** How the user sent each draft of the analysis they sent, by its index; empty from an older server. */
	readonly sentDrafts: ReadonlyMap<number, "sent" | "edited">;
	readonly runsLeft: number;
	readonly opusRunsLeft: number;
	/** When this chat's analysis runs, by its own setting or the default. */
	readonly trigger: ReplyTrigger;
}

export type DraftOutcome = "sent" | "edited" | "discarded";

export interface DraftOutcomeInput {
	readonly analysisId: number;
	readonly draftIndex: number;
	readonly outcome: DraftOutcome;
	readonly editRatio: number;
	readonly sentSeq: number;
	readonly draftText: string;
}

/** Once something waits and the user opens the chat, or only when the user asks. */
export type ReplyTrigger = "open" | "manual";
/** "auto": the strong model for the boss and urgent chats. */
export type ReplyModel = "auto" | "sonnet" | "opus";

export interface ReplyCaps {
	readonly dailyCap: number;
	readonly opusCap: number;
}

/** The caps, and what every chat follows until it has a setting of its own. */
export interface ReplySettings extends ReplyCaps {
	readonly privateTrigger: ReplyTrigger;
	readonly groupTrigger: ReplyTrigger;
	readonly model: ReplyModel;
}

/** The user's AI settings of one chat; "" follows the default. */
export interface ChatAiSettings {
	readonly chatId: number;
	readonly trigger: ReplyTrigger | "";
	readonly model: ReplyModel | "";
	/** What the user tells the AI about this chat; at most INSTRUCTIONS_MAX characters. */
	readonly instructions: string;
}

/** Characters of a chat's instructions the server keeps (Unicode code points). */
export const INSTRUCTIONS_MAX = 2000;

export interface ReplySettingsState {
	readonly settings: ReplySettings;
	readonly runsToday: number;
	readonly opusRunsToday: number;
}

/** Why the server refused a chat (GetChatAnalysis): the card then shows nothing. */
export type AnalysisRefusal = "not_telegram" | "hidden" | "not_found" | "other";

export interface ReplyAssistantApi {
	chatAnalysis(chatId: number): Promise<ChatAnalysisState>;
	profiles(): Promise<ContactProfile[]>;
	upsertProfile(input: ProfileInput): Promise<ContactProfile>;
	deleteProfile(userId: number): Promise<void>;
	openItems(profileUserId: number): Promise<OpenItem[]>;
	setOpenItemStatus(id: number, status: OpenItemStatus): Promise<OpenItem>;
	candidates(): Promise<ContactCandidate[]>;
	recordOutcome(input: DraftOutcomeInput): Promise<void>;
	settings(): Promise<ReplySettingsState>;
	setSettings(settings: ReplySettings): Promise<ReplySettings>;
	chatSettings(chatId: number): Promise<ChatAiSettings>;
	/** Replaces them; all at their defaults removes them. */
	setChatSettings(settings: ChatAiSettings): Promise<ChatAiSettings>;
	/** The chats with settings of their own, the last changed first. */
	listChatSettings(): Promise<ChatAiSettings[]>;
}
