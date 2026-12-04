// A chat's info › «Trợ lý AI»: the repo the chat's AI session works in on the machine its panel uses. None by default
// (the session works in a folder of tunelo's own, with no code in sight). Another repo puts the earlier session away and
// opens a new one there; «Không gắn» puts it away so the next question opens one with no repo. The machine decides what
// is allowed (chat access), this only offers what it would accept.
import type { Chat } from "@achoo254/chat-core";
import { useEffect, useState } from "react";
import { AGENT_CHAT_ACCESS, versionAtLeast } from "../../machines/agent-version.ts";
import { sessionProvider, useHub, useHubPresence, useMachineViews, useNow } from "../../machines/use-machines.ts";
import { useCopy } from "../copy/use-copy.ts";
import { dialogTitle } from "../data/format.ts";
import { useChat, useDialog, useServices, useUser } from "../data/services.tsx";
import { repoChoices, repoOf } from "./chat-repo-model.ts";
import { useDomId } from "./parts.tsx";
import type { ReplyCopy } from "./reply-copy-vi.ts";
import { chatThread, pickTarget, rememberedMachine } from "./use-chat-ai.ts";

/** A browser keeps the device's key in IndexedDB; without it there is no link to a machine, so nothing to pick from. */
export function ChatRepoPicker(props: { chat: Pick<Chat, "id" | "externalApp">; t: ReplyCopy }) {
	return typeof indexedDB === "undefined" ? null : <RepoSelect {...props} />;
}

function RepoSelect({ chat, t }: { chat: Pick<Chat, "id" | "externalApp">; t: ReplyCopy }) {
	const r = t.repo;
	const copy = useCopy();
	const full = useChat(chat.id);
	const view = useDialog(chat.id);
	const peer = useUser(full?.type === "private" ? full.peerUserId : 0);
	const title = full == null ? "" : dialogTitle({ chat: full, peer: view?.peer ?? peer ?? null }, copy);
	const { self, toasts } = useServices();
	const hub = useHub();
	useHubPresence(hub);
	const views = useMachineViews(hub, useNow());
	const ref = pickTarget(views, rememberedMachine(self.id));
	const target = views.find((v) => v.entry.ref === ref) ?? null;
	const info = target?.state.info ?? null;
	const supported = info !== null && versionAtLeast(info.agentVersion, AGENT_CHAT_ACCESS);
	const link = target !== null && target.conn.kind === "on" && supported ? target.link : null;
	const [busy, setBusy] = useState(false);
	const id = useDomId("chat-repo");

	useEffect(() => {
		if (link === null) return;
		link.request({ case: "projectList", value: {} }).catch(() => undefined);
		link.request({ case: "chatAccessGet", value: {} }).catch(() => undefined);
	}, [link]);

	if (target === null) return null;
	if (info !== null && !supported) return <p className="ra-status">{r.outdated}</p>;
	if (link === null) return null;
	const projects = target.state.projects?.projects ?? [];
	const choices = repoChoices(projects, target.state.chatAccess);
	const thread = chatThread(target.state.threads, chat.id);
	const current = repoOf(thread, projects);
	const scopeNone = target.state.chatAccess !== null && choices.length === 0 && projects.length > 0;

	const change = (dir: string) => {
		if (busy) return;
		setBusy(true);
		const done = (message: string) => {
			setBusy(false);
			toasts.show(message);
		};
		const request =
			dir === ""
				? thread === null
					? Promise.resolve()
					: link.request({ case: "threadSetArchived", value: { threadId: thread.id, archived: true } }).then(() => undefined)
				: link
						.request({
							case: "threadCreate",
							value: {
								provider: sessionProvider(info, ""),
								model: "",
								dir,
								text: "",
								chat: { chatId: BigInt(chat.id), title, app: chat.externalApp ?? "", memoryOff: false },
								consent: { sensitive: false, projectSettings: false, trustProject: false },
							},
						})
						.then(() => undefined);
		request.then(
			() => done(dir === "" ? r.detached : r.attached),
			() => done(r.failed),
		);
	};

	return (
		<div className="field">
			<label htmlFor={`${id}-repo`}>{r.label}</label>
			<select id={`${id}-repo`} className="input" value={current?.dir ?? ""} disabled={busy} onChange={(event) => change(event.target.value)}>
				<option value="">{r.none}</option>
				{choices.map((p) => (
					<option key={p.id} value={p.dir}>
						{p.name}
					</option>
				))}
				{current !== null && !choices.some((p) => p.id === current.id) && <option value={current.dir}>{current.name}</option>}
			</select>
			<p className="ra-status">{scopeNone ? r.noneAllowed : r.hint(target.entry.name)}</p>
		</div>
	);
}
