// Settings › Trợ lý AI: the access of a chat's AI session on the machine, and
// the chats that have instructions of their own, each a link to it. A chat's
// instructions are edited in its info (chat-ai-form.tsx).
import { useCallback, useEffect, useState } from "react";
import type { ChatAiSettings } from "../data/reply-assistant-api.ts";
import { replyAssistantClient } from "../data/reply-assistant-client.ts";
import { useServices } from "../data/services.tsx";
import { Link, paths } from "../../router.tsx";
import { useDomId } from "../ui/parts.tsx";
import type { ReplyCopy } from "../ui/reply-copy-vi.ts";
import { useReplyCopy } from "../ui/use-reply-copy.ts";
import { ChatAccessSection } from "./chat-access-section.tsx";
import { useChatTitle } from "../ui/use-chat-title.ts";
import "./bridge-settings.css";
import "./assistant-settings.css";

export default function AssistantSettings() {
	const t = useReplyCopy();
	const { transport } = useServices();
	const api = replyAssistantClient(transport);
	const [chats, setChats] = useState<readonly ChatAiSettings[] | null>(null);
	const [failed, setFailed] = useState(false);
	const id = useDomId("assistant-settings");

	const load = useCallback(
		() =>
			api.listChatSettings().then(
				(all) => {
					setChats(all.filter((settings) => settings.instructions !== ""));
					setFailed(false);
				},
				() => setFailed(true),
			),
		[api],
	);
	useEffect(() => {
		void load();
	}, [load]);

	if (chats === null) {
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

	return (
		<div className="set-body" data-id="assistant-settings">
			<ChatAccessSection t={t} />
			<section className="card br-account" aria-labelledby={`${id}-own`}>
				<h2 className="br-title br-title-first" id={`${id}-own`}>
					{t.assistant.own}
				</h2>
				{chats.length === 0 ? <p className="note pad-x as-body">{t.assistant.ownNone}</p> : chats.map((settings) => <ChatRow key={settings.chatId} t={t} settings={settings} />)}
			</section>
		</div>
	);
}

/** One chat with instructions of its own. */
function ChatRow({ t, settings }: { t: ReplyCopy; settings: ChatAiSettings }) {
	const name = useChatTitle(settings.chatId) ?? t.assistant.unnamed;
	return (
		<Link to={paths.chat(settings.chatId)} className="row link-row pad-x">
			<span className="grow">
				{name}
				<small>{t.assistant.hasInstructions}</small>
			</span>
		</Link>
	);
}
