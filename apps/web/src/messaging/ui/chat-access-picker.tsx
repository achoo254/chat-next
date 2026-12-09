// A chat's info › «Trợ lý AI»: the chat's own access on the machine its panel uses, only ever narrower than the access
// the machine gives every chat (Settings › Trợ lý AI). Each choice starts at «Theo máy»; «Về mặc định» drops the chat's
// own access. The machine keeps it (over the sealed link) and checks it again when a session opens.
import type { Chat } from "@achoo254/chat-core";
import { useEffect, useState } from "react";
import { AGENT_CHAT_ACCESS_CHAT } from "../../machines/agent-version.ts";
import { useServices } from "../data/services.tsx";
import { type AccessAction, type AccessScope, type ChatOwn, chatApplied, chatBody, chatChoices, chatOwnOf } from "../settings/chat-access-model.ts";
import { useDomId } from "./parts.tsx";
import type { ReplyCopy } from "./reply-copy-vi.ts";
import { useChatMachine } from "./use-chat-machine.ts";

/** A browser keeps the device's key in IndexedDB; without it there is no link to a machine. */
export function ChatAccessPicker(props: { chat: Pick<Chat, "id">; t: ReplyCopy }) {
	return typeof indexedDB === "undefined" ? null : <AccessPicker {...props} />;
}

function AccessPicker({ chat, t }: { chat: Pick<Chat, "id">; t: ReplyCopy }) {
	const a = t.access;
	const { toasts } = useServices();
	const machine = useChatMachine(AGENT_CHAT_ACCESS_CHAT);
	const link = machine.link;
	const [busy, setBusy] = useState(false);
	const id = useDomId("chat-access-own");

	useEffect(() => {
		if (link === null) return;
		link.request({ case: "chatAccessGet", value: {} }).catch(() => undefined);
	}, [link]);

	if (machine.target === null) return null;
	if (machine.outdated) return <p className="ra-status">{a.chat.outdated}</p>;
	const state = machine.target.state.chatAccess;
	const settings = state?.settings;
	if (link === null || state === null || settings === undefined) return null;
	const own = chatOwnOf(state, chat.id) ?? {};
	const applied = chatApplied(state, chat.id, false);
	if (applied === null) return null;
	const choices = chatChoices(state, applied.scope);
	// A level kept from before the machine changed stays listed as itself, so the menu never reads «Theo máy» for it.
	const scopeOptions = own.scope !== undefined && !choices.scopes.includes(own.scope) ? [...choices.scopes, own.scope] : choices.scopes;
	const actionOptions = own.action !== undefined && !choices.actions.includes(own.action) ? [...choices.actions, own.action] : choices.actions;

	const save = (next: ChatOwn) => {
		if (busy) return;
		setBusy(true);
		link.request({ case: "chatAccessSet", value: chatBody(chat.id, next) }).then(
			() => toasts.show(a.chat.saved),
			() => toasts.show(a.chat.failed),
		).finally(() => setBusy(false));
	};
	const pickScope = (value: string) => {
		const scope = scopeOptions.find((s) => s === value);
		const { scope: _old, ...rest } = own;
		save(scope === undefined ? rest : { ...rest, scope });
	};
	const pickAction = (value: string) => {
		const action = actionOptions.find((x) => x === value);
		const { action: _old, ...rest } = own;
		save(action === undefined ? rest : { ...rest, action });
	};
	const toggleList = (key: "folders" | "mcp", all: readonly string[], on: boolean) => {
		const { [key]: _old, ...rest } = own;
		save(on ? { ...rest, [key]: [...all] } : rest);
	};
	const toggleItem = (key: "folders" | "mcp", item: string, on: boolean) => {
		const list = own[key] ?? [];
		save({ ...own, [key]: on ? [...list, item] : list.filter((x) => x !== item) });
	};
	const scopeLabel = (s: AccessScope) => a.scopes[s].label;
	const actionLabel = (x: AccessAction) => a.actions[x].label;
	// Lists the chat can narrow: the machine's own, as far as the chat's scope and action let them be used at all.
	const folderList = applied.scope === "folders" ? settings.folders : [];
	const mcpList = applied.scope === "chat-only" || applied.action === "read-only" ? [] : settings.mcp;

	return (
		<fieldset className="field" disabled={busy} data-id="chat-access-own">
			<legend>{a.chat.title(machine.target.entry.name)}</legend>
			<label htmlFor={`${id}-scope`}>{a.scope}</label>
			<select id={`${id}-scope`} className="input" value={own.scope ?? ""} onChange={(event) => pickScope(event.target.value)}>
				<option value="">{a.chat.byMachine(scopeLabel(choices.machineScope))}</option>
				{scopeOptions.map((s) => (
					<option key={s} value={s}>
						{scopeLabel(s)}
					</option>
				))}
			</select>
			<label htmlFor={`${id}-action`}>{a.action}</label>
			<select id={`${id}-action`} className="input" value={own.action ?? ""} onChange={(event) => pickAction(event.target.value)}>
				<option value="">{a.chat.byMachine(actionLabel(choices.machineAction))}</option>
				{actionOptions.map((x) => (
					<option key={x} value={x}>
						{actionLabel(x)}
					</option>
				))}
			</select>
			{folderList.length > 1 && (
				<NarrowList label={a.chat.folders} all={folderList} picked={own.folders} onAll={(on) => toggleList("folders", folderList, on)} onItem={(item, on) => toggleItem("folders", item, on)} />
			)}
			{mcpList.length > 0 && <NarrowList label={a.chat.mcp} all={mcpList} picked={own.mcp} onAll={(on) => toggleList("mcp", mcpList, on)} onItem={(item, on) => toggleItem("mcp", item, on)} />}
			<p className="ra-status">{a.chat.hint}</p>
			{applied.own && (
				<button type="button" className="btn btn-sm" onClick={() => save({})}>
					{a.chat.reset}
				</button>
			)}
		</fieldset>
	);
}

/** A list the chat can use only part of: off means all of the machine's, on shows each item to keep. */
function NarrowList(props: { label: string; all: readonly string[]; picked: readonly string[] | undefined; onAll: (on: boolean) => void; onItem: (item: string, on: boolean) => void }) {
	const { label, all, picked, onAll, onItem } = props;
	return (
		<div className="stack">
			<label>
				<input type="checkbox" checked={picked !== undefined} onChange={(event) => onAll(event.target.checked)} /> {label}
			</label>
			{picked !== undefined &&
				all.map((item) => (
					<label key={item} className="muted">
						<input type="checkbox" checked={picked.includes(item)} onChange={(event) => onItem(item, event.target.checked)} /> {item}
					</label>
				))}
		</div>
	);
}
