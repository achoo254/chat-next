// A chat's own AI settings, in its info under «Trợ lý AI»: when its reply
// analysis runs and on which model (Telegram chats only; each follows the
// default until set), and the user's instructions for the AI there (every
// chat: the AI panel reads them too). The choices are kept at once, the
// instructions when saved. A text that looks like a secret is refused before
// it leaves the device (not every secret can be recognised). Another device's
// change shows at once, but never takes away what is being typed.
import { EventKeys, type Chat } from "@achoo254/chat-core";
import { secretShapeIn } from "@achoo254/chat-remote-protocol";
import { useEffect, useEffectEvent, useRef, useState, type FormEvent } from "react";
import { eventsOf } from "../data/contact-profiles.ts";
import { INSTRUCTIONS_MAX, type ChatAiSettings, type ReplyModel, type ReplySettings, type ReplyTrigger } from "../data/reply-assistant-api.ts";
import { replyAssistantClient } from "../data/reply-assistant-client.ts";
import { useServices } from "../data/services.tsx";
import { takeChatAiFormRequest } from "./chat-ai-form-request.ts";
import { ChatAccessPicker } from "./chat-access-picker.tsx";
import { ChatRepoPicker } from "./chat-repo-picker.tsx";
import { useDomId } from "./parts.tsx";
import type { ReplyCopy } from "./reply-copy-vi.ts";
import { useReplyCopy } from "./use-reply-copy.ts";
import "./reply-assistant.css";

export const TRIGGERS: readonly ReplyTrigger[] = ["open", "manual"];
export const MODELS: readonly ReplyModel[] = ["auto", "sonnet", "opus"];

/** Why the instructions cannot be kept; "" when they can. */
export function instructionsProblem(t: ReplyCopy, text: string): string {
	if ([...text].length > INSTRUCTIONS_MAX) return t.assistant.instructionsLong;
	return secretShapeIn(text) === undefined ? "" : t.assistant.instructionsSecret;
}

/** `groupTitle`: the group of the topic whose info shows them ("" elsewhere): they are the whole group's. */
export default function ChatAiForm({ chat, groupTitle, hidden }: { chat: Pick<Chat, "id" | "type" | "externalApp">; groupTitle: string; hidden: boolean }) {
	const t = useReplyCopy();
	const services = useServices();
	const { transport, toasts } = services;
	const events = eventsOf(services);
	const api = replyAssistantClient(transport);
	const [kept, setKept] = useState<ChatAiSettings | null>(null);
	const [defaults, setDefaults] = useState<ReplySettings | null>(null);
	const [failed, setFailed] = useState(false);
	/** The instructions being typed; null while they are the kept ones. */
	const [typed, setTyped] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState("");
	const id = useDomId("chat-ai");
	const top = useRef<HTMLDivElement>(null);
	const telegram = chat.externalApp === "telegram";

	/** The newest read only: an answer overtaken by another read, or by a save, is dropped. */
	const reads = useRef(0);
	const load = useEffectEvent(() => {
		const read = ++reads.current;
		Promise.all([api.chatSettings(chat.id), telegram ? api.settings() : null]).then(
			([settings, all]) => {
				if (read !== reads.current) return;
				setKept(settings);
				setDefaults(all?.settings ?? null);
				setFailed(false);
			},
			() => {
				if (read === reads.current) setFailed(true);
			},
		);
	});
	useEffect(() => {
		load();
		const offs = [EventKeys.chatAnalysis(chat.id), EventKeys.accountReset].map((key) => events?.subscribe(key, () => load()));
		return () => {
			reads.current = -1;
			for (const off of offs) off?.();
		};
	}, [events, chat.id]);
	// Asked for from the AI panel: shown, with the focus in it.
	const ready = kept !== null;
	useEffect(() => {
		if (!ready || !takeChatAiFormRequest(chat.id)) return;
		top.current?.scrollIntoView?.({ block: "start" });
		top.current?.focus();
	}, [ready, chat.id]);

	if (kept === null) {
		return failed ? (
			<p className="ra-status" role="alert" data-tone="warn">
				{t.failed}
			</p>
		) : null;
	}
	const save = (next: ChatAiSettings, done?: () => void) => {
		if (busy) return;
		setBusy(true);
		reads.current += 1;
		api.setChatSettings(next).then(
			(settings) => {
				setKept(settings);
				setBusy(false);
				done?.();
				toasts.show(t.assistant.saved);
			},
			() => {
				setBusy(false);
				toasts.show(t.failed);
			},
		);
	};
	const text = typed ?? kept.instructions;
	const saveText = (event: FormEvent) => {
		event.preventDefault();
		const instructions = text.trim();
		const why = instructionsProblem(t, instructions);
		setProblem(why);
		if (why === "") save({ ...kept, instructions }, () => setTyped(null));
	};
	const trigger = defaults === null ? "" : t.assistant.triggers[chat.type === "private" ? defaults.privateTrigger : defaults.groupTrigger];
	const model = defaults === null ? "" : t.assistant.models[defaults.model];

	return (
		<div className="ca-form" ref={top} tabIndex={-1} role="group" aria-label={t.assistant.section} data-id="chat-ai-form">
			{groupTitle !== "" && <p className="ra-status">{t.assistant.wholeGroup(groupTitle)}</p>}
			{hidden && <p className="ra-status">{t.assistant.hiddenNote}</p>}
			{!hidden && <ChatRepoPicker chat={chat} t={t} />}
			{!hidden && <ChatAccessPicker chat={chat} t={t} />}
			{telegram && (
				<>
					<div className="field">
						<label htmlFor={`${id}-trigger`}>{t.assistant.trigger}</label>
						<select id={`${id}-trigger`} className="input" value={kept.trigger} disabled={busy} onChange={(event) => save({ ...kept, trigger: TRIGGERS.find((x) => x === event.target.value) ?? "" })}>
							<option value="">{t.assistant.byDefault(trigger)}</option>
							{TRIGGERS.map((x) => (
								<option key={x} value={x}>
									{t.assistant.triggers[x]}
								</option>
							))}
						</select>
					</div>
					<div className="field">
						<label htmlFor={`${id}-model`}>{t.assistant.model}</label>
						<select id={`${id}-model`} className="input" value={kept.model} disabled={busy} onChange={(event) => save({ ...kept, model: MODELS.find((x) => x === event.target.value) ?? "" })}>
							<option value="">{t.assistant.byDefault(model)}</option>
							{MODELS.map((x) => (
								<option key={x} value={x}>
									{t.assistant.models[x]}
								</option>
							))}
						</select>
					</div>
					{(kept.trigger !== "" || kept.model !== "") && (
						<div>
							<button type="button" className="btn btn-sm" disabled={busy} onClick={() => save({ ...kept, trigger: "", model: "" })}>
								{t.assistant.reset}
							</button>
						</div>
					)}
				</>
			)}
			<form className="field" onSubmit={saveText}>
				<label htmlFor={`${id}-text`}>{t.assistant.instructions}</label>
				<textarea
					id={`${id}-text`}
					className="input"
					rows={4}
					value={text}
					aria-invalid={problem !== ""}
					aria-describedby={`${id}-hint ${id}-count`}
					onChange={(event) => {
						setTyped(event.target.value);
						setProblem("");
					}}
				/>
				<p className="ra-status" id={`${id}-count`}>
					{t.assistant.instructionsCount([...text].length, INSTRUCTIONS_MAX)}
				</p>
				<p className="ra-status" id={`${id}-hint`}>
					{t.assistant.instructionsHint}
				</p>
				{problem !== "" && (
					<p className="error-text" role="alert">
						{problem}
					</p>
				)}
				<div>
					<button type="submit" className="btn btn-primary btn-sm" disabled={busy || text.trim() === kept.instructions} aria-busy={busy}>
						{t.assistant.saveInstructions}
					</button>
				</div>
			</form>
		</div>
	);
}
