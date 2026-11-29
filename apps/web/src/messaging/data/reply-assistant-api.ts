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

export interface ChatAnalysisState {
	readonly analysis: StoredAnalysis | null;
	readonly profiles: readonly ContactProfile[];
	readonly openItems: readonly OpenItem[];
	readonly pending: boolean;
	readonly pendingSeqs: readonly number[];
	readonly runsLeft: number;
	readonly opusRunsLeft: number;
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

export interface ReplySettings {
	readonly dailyCap: number;
	readonly opusCap: number;
}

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
}
