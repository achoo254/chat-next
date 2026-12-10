// Connect implementation of ReplyAssistantApi (reply-assistant-api.ts), loaded
// with the screens that use it (Danh bạ's profile sections, a chat's AI
// instructions). One client per transport.
import { Code, ConnectError, createClient, type Transport } from "@connectrpc/connect";
import { assertSafeId } from "@achoo254/chat-core";
import {
	ContactApp as WireApp,
	ContactRole as WireRole,
	ReplyAssistantService,
	ReplyModel as WireModel,
	ReplyTrigger as WireTrigger,
	type ChatAiSettings as WireChatSettings,
	type ContactProfile as WireProfile,
} from "@achoo254/chat-proto/reply_assistant";
import type { ChatAiSettings, ContactApp, ContactProfile, ContactRole, ReplyAssistantApi, ReplyModel, ReplyTrigger } from "./reply-assistant-api.ts";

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

const WIRE_TRIGGERS: Record<ReplyTrigger | "", WireTrigger> = { "": WireTrigger.UNSPECIFIED, open: WireTrigger.OPEN, manual: WireTrigger.MANUAL };
const WIRE_MODELS: Record<ReplyModel | "", WireModel> = { "": WireModel.UNSPECIFIED, auto: WireModel.AUTO, sonnet: WireModel.SONNET, opus: WireModel.OPUS };

function toTrigger(trigger: WireTrigger): ReplyTrigger | "" {
	return trigger === WireTrigger.OPEN ? "open" : trigger === WireTrigger.MANUAL ? "manual" : "";
}

function toModel(model: WireModel): ReplyModel | "" {
	return model === WireModel.AUTO ? "auto" : model === WireModel.SONNET ? "sonnet" : model === WireModel.OPUS ? "opus" : "";
}

function toChatSettings(s: WireChatSettings | undefined): ChatAiSettings {
	if (s === undefined) throw new Error("the server returned no chat settings");
	return { chatId: assertSafeId(s.chatId), trigger: toTrigger(s.trigger), model: toModel(s.model), instructions: s.instructions };
}

/** A server before per-chat settings does not know these calls. */
function unknownCall(err: unknown): boolean {
	return ConnectError.from(err).code === Code.Unimplemented;
}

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
		revision: p.revision === undefined ? undefined : assertSafeId(p.revision),
	};
}

/** The server refused a profile because the person is no Telegram or Zalo person of the user's bridge accounts. */
export function isNotBridgePerson(err: unknown): boolean {
	const e = ConnectError.from(err);
	return e.code === Code.NotFound && e.rawMessage.includes("contact_not_found");
}

/** The profile is not the one the change was made from any more. */
export function isProfileChanged(err: unknown): boolean {
	const e = ConnectError.from(err);
	return e.code === Code.Aborted && e.rawMessage.includes("profile_changed");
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
				...(input.expectedRevision === undefined ? {} : { expectedRevision: BigInt(input.expectedRevision) }),
			});
			if (profile === undefined) throw new Error("the server returned no profile");
			return toProfile(profile);
		},
		deleteProfile: async (userId) => {
			await rpc.deleteContactProfile({ userId: BigInt(userId) });
		},
		chatSettings: async (chatId) => {
			try {
				return toChatSettings((await rpc.getChatAiSettings({ chatId: BigInt(chatId) })).settings);
			} catch (err) {
				if (unknownCall(err)) return { chatId, trigger: "", model: "", instructions: "" };
				throw err;
			}
		},
		setChatSettings: async (settings) =>
			toChatSettings(
				(
					await rpc.setChatAiSettings({
						settings: { chatId: BigInt(settings.chatId), trigger: WIRE_TRIGGERS[settings.trigger], model: WIRE_MODELS[settings.model], instructions: settings.instructions },
					})
				).settings,
			),
		listChatSettings: async () => (await rpc.listChatAiSettings({})).settings.map(toChatSettings),
	};
}
