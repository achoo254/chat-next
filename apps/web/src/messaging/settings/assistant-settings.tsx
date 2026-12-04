// Settings › Trợ lý AI: the daily caps of the reply analyses, what every
// Telegram chat follows until it has a setting of its own (when an analysis
// runs, for private chats and for groups, and the model), and the chats whose
// settings differ, each a link to it. A chat's own settings are in its info
// (chat-ai-form.tsx). The page holds one copy of the settings: a change of one
// part sends the others as they are kept.
import { useCallback, useEffect, useState } from "react";
import type { ChatAiSettings, ReplyModel, ReplySettings, ReplySettingsState, ReplyTrigger } from "../data/reply-assistant-api.ts";
import { dialogTitle } from "../data/format.ts";
import { replyAssistantClient } from "../data/reply-assistant-client.ts";
import { useCopy } from "../copy/use-copy.ts";
import { useChat, useDialog, useServices, useUser } from "../data/services.tsx";
import { Link, paths } from "../../router.tsx";
import { MODELS, TRIGGERS } from "../ui/chat-ai-form.tsx";
import { Choice, useDomId } from "../ui/parts.tsx";
import type { ReplyCopy } from "../ui/reply-copy-vi.ts";
import { useReplyCopy } from "../ui/use-reply-copy.ts";
import { ChatAccessSection } from "./chat-access-section.tsx";
import { ReplySettingsCard } from "./reply-settings-card.tsx";
import "./bridge-settings.css";
import "./assistant-settings.css";

interface Loaded {
	readonly state: ReplySettingsState;
	readonly chats: readonly ChatAiSettings[];
}

export default function AssistantSettings() {
	const t = useReplyCopy();
	const { transport, toasts } = useServices();
	const api = replyAssistantClient(transport);
	const [loaded, setLoaded] = useState<Loaded | null>(null);
	const [failed, setFailed] = useState(false);
	const [busy, setBusy] = useState(false);
	const id = useDomId("assistant-settings");

	const load = useCallback(
		() =>
			Promise.all([api.settings(), api.listChatSettings()]).then(
				([state, chats]) => {
					setLoaded({ state, chats });
					setFailed(false);
				},
				() => setFailed(true),
			),
		[api],
	);
	useEffect(() => {
		void load();
	}, [load]);

	if (loaded === null) {
		return (
			<div className="set-body">
				{failed ? (
					<div className="banner error" role="alert">
						<span className="grow">{t.failed}</span>
						<button type="button" className="btn btn-sm" onClick={() => void load()}>
							{t.reply.retry}
						</button>
					</div>
				) : (
					<p role="status">{t.loading}</p>
				)}
			</div>
		);
	}
	const { state, chats } = loaded;
	const keep = async (change: Partial<ReplySettings>): Promise<void> => {
		const settings = await api.setSettings({ ...state.settings, ...change });
		setLoaded((now) => (now === null ? now : { ...now, state: { ...now.state, settings } }));
	};
	const choose = (change: Partial<ReplySettings>) => {
		setBusy(true);
		keep(change)
			.then(
				() => toasts.show(t.assistant.saved),
				() => toasts.show(t.failed),
			)
			.finally(() => setBusy(false));
	};
	const triggers = TRIGGERS.map((value): { value: ReplyTrigger; label: string } => ({ value, label: t.assistant.triggers[value] }));
	const models = MODELS.map((value): { value: ReplyModel; label: string } => ({ value, label: t.assistant.models[value] }));

	return (
		<div className="set-body" data-id="assistant-settings">
			<ReplySettingsCard state={state} onSave={keep} />
			<ChatAccessSection t={t} />
			<section className="card br-account" aria-labelledby={`${id}-defaults`}>
				<h2 className="br-title br-title-first" id={`${id}-defaults`}>
					{t.assistant.defaults}
				</h2>
				<div className="pad-x stack as-body">
					<p className="note">{t.assistant.defaultsHint}</p>
					<div className="field">
						<span className="label">{t.assistant.privateTrigger}</span>
						<Choice label={t.assistant.privateTrigger} value={state.settings.privateTrigger} options={triggers} disabled={busy} onChange={(privateTrigger) => choose({ privateTrigger })} />
					</div>
					<div className="field">
						<span className="label">{t.assistant.groupTrigger}</span>
						<Choice label={t.assistant.groupTrigger} value={state.settings.groupTrigger} options={triggers} disabled={busy} onChange={(groupTrigger) => choose({ groupTrigger })} />
						<p className="hint">{t.assistant.groupHint}</p>
					</div>
					<div className="field">
						<span className="label">{t.assistant.model}</span>
						<Choice label={t.assistant.model} value={state.settings.model} options={models} disabled={busy} onChange={(model) => choose({ model })} />
						<p className="hint">{t.assistant.modelHint}</p>
					</div>
				</div>
			</section>
			<section className="card br-account" aria-labelledby={`${id}-own`}>
				<h2 className="br-title br-title-first" id={`${id}-own`}>
					{t.assistant.own}
				</h2>
				{chats.length === 0 ? <p className="note pad-x as-body">{t.assistant.ownNone}</p> : chats.map((settings) => <ChatRow key={settings.chatId} t={t} settings={settings} />)}
			</section>
		</div>
	);
}

/** One chat with settings of its own, and what they are. */
function ChatRow({ t, settings }: { t: ReplyCopy; settings: ChatAiSettings }) {
	const copy = useCopy();
	const chat = useChat(settings.chatId);
	const view = useDialog(settings.chatId);
	const peer = useUser(chat?.type === "private" ? chat.peerUserId : 0);
	const name = chat == null ? t.assistant.unnamed : dialogTitle({ chat, peer: view?.peer ?? peer ?? null }, copy);
	const parts = [settings.trigger === "" ? "" : t.assistant.triggers[settings.trigger], settings.model === "" ? "" : t.assistant.models[settings.model], settings.instructions === "" ? "" : t.assistant.hasInstructions];
	return (
		<Link to={paths.chat(settings.chatId)} className="row link-row pad-x">
			<span className="grow">
				{name}
				<small>{parts.filter((part) => part !== "").join(" · ")}</small>
			</span>
		</Link>
	);
}
