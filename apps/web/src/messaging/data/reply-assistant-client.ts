// Connect implementation of ReplyAssistantApi (reply-assistant-api.ts), loaded
// with the screens that use it (Danh bạ's profile sections, the AI box's
// reply card, the settings card). One client per transport.
import { Code, ConnectError, createClient, type Transport } from "@connectrpc/connect";
import { assertSafeId } from "@achoo254/chat-core";
import {
	ContactApp as WireApp,
	ContactRole as WireRole,
	DraftOutcome as WireOutcome,
	OpenItemDirection as WireDirection,
	OpenItemStatus as WireStatus,
	ReplyAssistantService,
	type ContactProfile as WireProfile,
	type OpenItem as WireItem,
} from "@achoo254/chat-proto/reply_assistant";
import type { AnalysisRefusal, ContactApp, ContactProfile, ContactRole, DraftOutcome, OpenItem, OpenItemStatus, ReplyAssistantApi } from "./reply-assistant-api.ts";

const APPS: Partial<Record<WireApp, ContactApp>> = { [WireApp.TELEGRAM]: "telegram", [WireApp.ZALO]: "zalo" };

const ROLES: Partial<Record<WireRole, ContactRole>> = {
	[WireRole.BOSS]: "boss",
	[WireRole.COLLEAGUE]: "colleague",
	[WireRole.OTHER_DEPT]: "other_dept",
	[WireRole.FAMILY]: "family",
};

const WIRE_ROLES: Record<Exclude<ContactRole, "">, WireRole> = {
	boss: WireRole.BOSS,
	colleague: WireRole.COLLEAGUE,
	other_dept: WireRole.OTHER_DEPT,
	family: WireRole.FAMILY,
};

const STATUSES: Partial<Record<WireStatus, OpenItemStatus>> = {
	[WireStatus.OPEN]: "open",
	[WireStatus.DONE]: "done",
	[WireStatus.DISMISSED]: "dismissed",
};

const WIRE_STATUSES: Record<OpenItemStatus, WireStatus> = { open: WireStatus.OPEN, done: WireStatus.DONE, dismissed: WireStatus.DISMISSED };

const WIRE_OUTCOMES: Record<DraftOutcome, WireOutcome> = { sent: WireOutcome.SENT, edited: WireOutcome.EDITED, discarded: WireOutcome.DISCARDED };

export function toRole(role: WireRole): ContactRole {
	return ROLES[role] ?? "";
}

export function toProfile(p: WireProfile): ContactProfile {
	return {
		userId: assertSafeId(p.userId),
		// A profile of an app this build does not know is shown with Telegram's fields hidden.
		app: APPS[p.app] ?? "zalo",
		displayName: p.displayName,
		addressForm: p.addressForm,
		role: toRole(p.role),
		department: p.department,
		projects: p.projects,
		notes: p.notes,
		aiSummary: p.aiSummary,
		aiTopics: p.aiTopics,
		aiUpdatedAt: assertSafeId(p.aiUpdatedAt),
		updatedAt: assertSafeId(p.updatedAt),
		openItemCount: p.openItemCount,
	};
}

export function toOpenItem(i: WireItem): OpenItem {
	return {
		id: assertSafeId(i.id),
		profileUserId: assertSafeId(i.profileUserId),
		chatId: assertSafeId(i.chatId),
		text: i.text,
		direction: i.direction === WireDirection.OWNER_OWES ? "owner" : i.direction === WireDirection.THEY_OWE ? "they" : "",
		dueAt: assertSafeId(i.dueAt),
		status: STATUSES[i.status] ?? "open",
	};
}

/** Why GetChatAnalysis refused a chat, from the server's reason. */
export function analysisRefusal(err: unknown): AnalysisRefusal {
	const e = ConnectError.from(err);
	if (e.code === Code.NotFound) return "not_found";
	if (e.code === Code.PermissionDenied) return e.rawMessage.includes("chat_hidden_from_ai") ? "hidden" : e.rawMessage.includes("chat_not_telegram") ? "not_telegram" : "other";
	return "other";
}

/** The server refused a profile because the person is no Telegram or Zalo person of the user's bridge accounts. */
export function isNotBridgePerson(err: unknown): boolean {
	const e = ConnectError.from(err);
	return e.code === Code.NotFound && e.rawMessage.includes("contact_not_found");
}

/** The 500 profiles are kept already. */
export function isProfilesFull(err: unknown): boolean {
	return ConnectError.from(err).code === Code.ResourceExhausted;
}

const clients = new WeakMap<Transport, ReplyAssistantApi>();

export function replyAssistantClient(transport: Transport): ReplyAssistantApi {
	let client = clients.get(transport);
	if (client === undefined) {
		client = createReplyAssistantClient(transport);
		clients.set(transport, client);
	}
	return client;
}

function createReplyAssistantClient(transport: Transport): ReplyAssistantApi {
	const rpc = createClient(ReplyAssistantService, transport);
	return {
		chatAnalysis: async (chatId) => {
			const r = await rpc.getChatAnalysis({ chatId: BigInt(chatId) });
			const a = r.analysis;
			return {
				analysis:
					a === undefined
						? null
						: {
								id: assertSafeId(a.id),
								chatId: assertSafeId(a.chatId),
								throughSeq: assertSafeId(a.throughSeq),
								deep: a.deep,
								model: a.model,
								machineId: assertSafeId(a.machineId),
								resultJson: a.resultJson,
								durationMs: a.durationMs,
								createdAt: assertSafeId(a.createdAt),
							},
				profiles: r.profiles.map(toProfile),
				openItems: r.openItems.map(toOpenItem),
				pending: r.pending,
				pendingSeqs: r.pendingSeqs.map((seq) => assertSafeId(seq)),
				runsLeft: r.runsLeft,
				opusRunsLeft: r.opusRunsLeft,
			};
		},
		profiles: async () => (await rpc.listContactProfiles({ app: WireApp.UNSPECIFIED })).profiles.map(toProfile),
		upsertProfile: async (input) => {
			const { profile } = await rpc.upsertContactProfile({
				userId: BigInt(input.userId),
				displayName: input.displayName,
				addressForm: input.addressForm,
				role: WIRE_ROLES[input.role],
				department: input.department,
				projects: [...input.projects],
				notes: input.notes,
				...(input.aiSummary === undefined ? {} : { aiSummary: input.aiSummary }),
				...(input.aiTopics === undefined ? {} : { aiTopics: { topics: [...input.aiTopics] } }),
			});
			if (profile === undefined) throw new Error("the server returned no profile");
			return toProfile(profile);
		},
		deleteProfile: async (userId) => {
			await rpc.deleteContactProfile({ userId: BigInt(userId) });
		},
		openItems: async (profileUserId) => (await rpc.listOpenItems({ profileUserId: BigInt(profileUserId), includeClosed: false })).items.map(toOpenItem),
		setOpenItemStatus: async (id, status) => {
			const { item } = await rpc.updateOpenItem({ id: BigInt(id), status: WIRE_STATUSES[status] });
			if (item === undefined) throw new Error("the server returned no item");
			return toOpenItem(item);
		},
		candidates: async () =>
			(await rpc.listContactCandidates({})).candidates.map((c) => ({
				userId: assertSafeId(c.userId),
				app: APPS[c.app] ?? "",
				name: c.name,
				messageCount: c.messageCount,
				suggestedRole: toRole(c.suggestedRole),
			})),
		recordOutcome: async (input) => {
			await rpc.recordDraftOutcome({
				analysisId: BigInt(input.analysisId),
				draftIndex: input.draftIndex,
				outcome: WIRE_OUTCOMES[input.outcome],
				editRatio: input.editRatio,
				sentSeq: BigInt(input.sentSeq),
				draftText: input.outcome === "discarded" ? "" : input.draftText,
			});
		},
		settings: async () => {
			const r = await rpc.getReplySettings({});
			return {
				settings: { dailyCap: r.settings?.dailyCap ?? 60, opusCap: r.settings?.opusCap ?? 15 },
				runsToday: r.runsToday,
				opusRunsToday: r.opusRunsToday,
			};
		},
		setSettings: async (settings) => {
			const r = await rpc.setReplySettings({ settings: { dailyCap: settings.dailyCap, opusCap: settings.opusCap } });
			return { dailyCap: r.settings?.dailyCap ?? settings.dailyCap, opusCap: r.settings?.opusCap ?? settings.opusCap };
		},
	};
}
