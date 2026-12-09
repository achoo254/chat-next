// Settings › Trợ lý AI › the access of a chat's AI session on a machine: how much of the machine the «Hỏi AI» panel sees
// and what it may do. The setting is the machine's (it lives in its config, over the sealed link); this form reads it,
// offers only levels the machine keeps, and sends the whole setting back. The machine decides what really applies.
import type { ChatAccessState } from "@achoo254/chat-proto/remote/remote";
import { useEffect, useState } from "react";
import { versionAtLeast, AGENT_CHAT_ACCESS, AGENT_CHAT_ACCESS_CHAT } from "../../machines/agent-version.ts";
import { Link, paths } from "../../router.tsx";
import { useChatTitle } from "../ui/use-chat-title.ts";
import { useWorkMachine } from "../ui/use-work-machine.ts";
import { Choice, useDomId } from "../ui/parts.tsx";
import type { ReplyCopy } from "../ui/reply-copy-vi.ts";
import { useServices } from "../data/services.tsx";
import {
	type AccessAction,
	type AccessDraft,
	type AccessScope,
	chatOwnOf,
	draftOf,
	fenceIsAbsolute,
	freeAllowed,
	offered,
	relativeFolders,
	settingsOf,
	unchanged,
} from "./chat-access-model.ts";

export function ChatAccessSection({ t }: { t: ReplyCopy }) {
	const a = t.access;
	const { self, toasts } = useServices();
	const work = useWorkMachine(self.id);
	const target = work.target;
	const version = target?.state.info?.agentVersion ?? target?.entry.agentVersion ?? "";
	const supported = versionAtLeast(version, AGENT_CHAT_ACCESS);
	const live = work.status === "ready" && target !== null && supported;
	const link = live ? target.link : null;
	const state = live ? target.state.chatAccess : null;
	const id = useDomId("chat-access");
	// What the owner edited and has not saved; the form is the machine's setting with these on top.
	const [edit, setEdit] = useState<Partial<AccessDraft>>({});
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		if (link !== null) link.request({ case: "chatAccessGet", value: {} }).catch(() => undefined);
	}, [link]);
	const kept = state === null ? null : draftOf(state.settings);
	const draft = kept === null ? null : { ...kept, ...edit };

	const note = (text: string) => <p className="note pad-x as-body">{text}</p>;
	let body: React.ReactNode;
	if (work.status === "loading") body = note(a.loading);
	else if (target === null) body = note(a.offline);
	else if (work.status === "none") body = note(a.offline);
	else if (!supported && target.state.info !== null) body = note(a.outdated);
	else if (state === null || draft === null || kept === null) body = note(a.loading);
	else {
		const { scopes, actions } = offered(state);
		const freeOk = freeAllowed(state, draft.scope);
		const scopeOptions = scopes.map((value): { value: AccessScope; label: string } => ({ value, label: a.scopes[value].label }));
		const actionOptions = actions
			.filter((value) => value !== "free" || freeOk || draft.action === "free")
			.map((value): { value: AccessAction; label: string } => ({ value, label: a.actions[value].label }));
		const relative = relativeFolders(`${draft.folders}\n${draft.blocked}`);
		const change = (next: Partial<AccessDraft>) => {
			const merged = { ...draft, ...next };
			// Never asking goes only with the whole machine: leaving it for a narrower scope asks again.
			setEdit(merged.action === "free" && !freeAllowed(state, merged.scope) ? { ...merged, action: "ask" } : merged);
		};
		const save = () => {
			setBusy(true);
			link?.request({ case: "chatAccessSet", value: { settings: settingsOf(draft) } }).then(
				() => {
					setEdit({});
					toasts.show(a.saved);
				},
				() => toasts.show(a.failed),
			).finally(() => setBusy(false));
		};
		body = (
			<div className="pad-x stack as-body">
				<div className="field">
					<span className="label">{a.scope}</span>
					<Choice label={a.scope} value={draft.scope} options={scopeOptions} disabled={busy} onChange={(scope) => change({ scope })} />
					<p className="hint">{a.scopes[draft.scope].hint}</p>
				</div>
				<div className="field">
					<span className="label">{a.action}</span>
					<Choice label={a.action} value={draft.action} options={actionOptions} disabled={busy} onChange={(action) => change({ action })} />
					<p className="hint">{a.actions[draft.action].hint}</p>
					{!freeOk && actions.includes("free") && <p className="hint">{state.platform === "darwin" && draft.scope === "machine" ? a.freeMac : a.freeNote}</p>}
				</div>
				{draft.scope === "folders" && (
					<div className="field">
						<label className="label" htmlFor={`${id}-folders`}>{a.folders}</label>
						<textarea id={`${id}-folders`} className="input" rows={3} value={draft.folders} disabled={busy} onChange={(event) => change({ folders: event.target.value })} />
						<p className="hint">{a.foldersHint}</p>
					</div>
				)}
				<div className="field">
					<label className="label" htmlFor={`${id}-blocked`}>{a.blocked}</label>
					<textarea id={`${id}-blocked`} className="input" rows={2} value={draft.blocked} disabled={busy} onChange={(event) => change({ blocked: event.target.value })} />
					<p className="hint">{a.blockedHint}</p>
				</div>
				{draft.scope !== "chat-only" && draft.action !== "read-only" && (
					<div className="field">
						<label className="label" htmlFor={`${id}-mcp`}>{a.mcp}</label>
						<textarea id={`${id}-mcp`} className="input" rows={2} value={draft.mcp} disabled={busy} onChange={(event) => change({ mcp: event.target.value })} />
						<p className="hint">{a.mcpHint}</p>
					</div>
				)}
				{relative.length > 0 && <p className="hint" role="status">{a.relative(relative.join(", "))}</p>}
				{draft.scope !== "chat-only" && <p className="hint">{fenceIsAbsolute(state) ? a.fenceSystem : a.fenceSoft}</p>}
				<p className="hint">{a.stops}</p>
				<div className="row">
					<button type="button" className="btn btn-primary" disabled={busy || unchanged(draft, kept)} onClick={save}>
						{a.save}
					</button>
				</div>
			</div>
		);
	}

	return (
		<section className="card br-account" aria-labelledby={`${id}-title`}>
			<h2 className="br-title br-title-first" id={`${id}-title`}>
				{a.title}
			</h2>
			<p className="note pad-x as-body">{a.lede}</p>
			{work.machines.length > 1 && target !== null && (
				<div className="field pad-x">
					<label className="label" htmlFor={`${id}-machine`}>{a.machine}</label>
					<select id={`${id}-machine`} className="input" value={target.entry.ref} onChange={(event) => work.pick(event.target.value)}>
						{work.machines.map((m) => (
							<option key={m.entry.ref} value={m.entry.ref}>
								{m.entry.name}
							</option>
						))}
					</select>
				</div>
			)}
			{body}
			{state !== null && versionAtLeast(version, AGENT_CHAT_ACCESS_CHAT) && (
				<>
					<h3 className="br-title pad-x">{a.chat.own}</h3>
					{state.chats.length === 0 ? (
						<p className="note pad-x as-body">{a.chat.ownNone}</p>
					) : (
						state.chats.map((c) => <OwnChatRow key={String(c.chatId)} t={t} chatId={Number(c.chatId)} state={state} />)
					)}
				</>
			)}
		</section>
	);
}

/** One chat with access of its own on the machine, and what it narrows. */
function OwnChatRow({ t, chatId, state }: { t: ReplyCopy; chatId: number; state: ChatAccessState }) {
	const a = t.access;
	const name = useChatTitle(chatId) ?? t.assistant.unnamed;
	const own = chatOwnOf(state, chatId);
	const parts = [
		own?.scope === undefined ? "" : a.scopes[own.scope].label,
		own?.action === undefined ? "" : a.actions[own.action].label,
		own?.folders === undefined ? "" : a.folders,
		own?.mcp === undefined ? "" : a.mcp,
	];
	return (
		<Link to={paths.chat(chatId)} className="row link-row pad-x">
			<span className="grow">
				{name}
				<small>{parts.filter((part) => part !== "").join(" · ")}</small>
			</span>
		</Link>
	);
}
