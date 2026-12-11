// "Chuyển sang phiên…" under a message of the session: the owner picks one of
// the account's machines online and one of its sessions, and the text goes
// straight into that session (SessionMessageForward to that machine's link),
// labelled as the owner's forward from this session. Only machines whose
// tunelo takes it are offered; with none online the button is not shown.
import { createContext, useContext, useState, type FormEvent } from "react";
import type { ThreadSummary } from "@achoo254/chat-proto/remote/remote";
import { Icon } from "../components/screen-icons.tsx";
import { DialogHead, Modal, useDomId } from "../messaging/ui/parts.tsx";
import { useServices } from "../messaging/data/services.tsx";
import { AGENT_SESSION_MESSAGES, versionAtLeast } from "./agent-version.ts";
import type { MachineLink } from "./link/machine-link.ts";
import { errorText, useHub, useMachineViews, useNow, type MachineView } from "./use-machines.ts";
import { useMachinesCopy } from "./use-machines-copy.ts";

/** Offers a text of the transcript for forwarding; null where nothing is forwarded (the Chat app's AI panel). */
export const ForwardContext = createContext<((text: string) => void) | null>(null);

/** The machine takes 1 to 32768 bytes of UTF-8. */
export const FORWARD_MAX_BYTES = 32_768;
/** Names of the source the machine takes, in characters. */
const NAME_MAX = 200;

/** A machine the text can go to, with the sessions it lists. */
export interface ForwardTarget {
	readonly ref: string;
	readonly name: string;
	readonly link: Pick<MachineLink, "request">;
	readonly threads: readonly Pick<ThreadSummary, "id" | "title" | "archived">[];
}

/** Where the text comes from: this machine's name, this session's id and title. */
export interface ForwardSource {
	readonly machineRef: string;
	readonly machine: string;
	readonly threadId: string;
	readonly title: string;
}

/** The button under a message: shown only where forwarding is offered. */
export function ForwardButton({ text }: { text: string }) {
	const t = useMachinesCopy();
	const forward = useContext(ForwardContext);
	if (forward === null || text.trim() === "") return null;
	return (
		<div className="mx-msg-acts">
			<button type="button" className="btn btn-sm mx-btn-ghost" onClick={() => forward(text)} data-id="session-forward">
				<Icon name="send" small />
				{t.sessionMessages.forward}
			</button>
		</div>
	);
}

/** The machines online whose tunelo takes a forwarded text (this one included). */
export function forwardTargets(views: readonly MachineView[]): ForwardTarget[] {
	return views
		.filter((v) => v.conn.kind === "on" && versionAtLeast(v.state.info?.agentVersion || v.entry.agentVersion, AGENT_SESSION_MESSAGES))
		.map((v) => ({ ref: v.entry.ref, name: v.entry.name, link: v.link, threads: v.state.threads }));
}

/** Whether some machine online takes a forwarded text, so the button is worth showing. */
export function useForwardOffered(): boolean {
	return forwardTargets(useMachineViews(useHub(), useNow())).length > 0;
}

/** The dialog over the account's machines online that take it, with a toast once the text went. */
export function ForwardHost({ text, source, onClose }: { text: string; source: ForwardSource; onClose: () => void }) {
	const views = useMachineViews(useHub(), useNow());
	const { toasts } = useServices();
	const targets = forwardTargets(views);
	return <ForwardDialog text={text} source={source} targets={targets} onClose={onClose} onForwarded={(words) => toasts.show(words)} />;
}

function clip(value: string): string {
	return [...value].slice(0, NAME_MAX).join("");
}

export function ForwardDialog({
	text,
	source,
	targets,
	onClose,
	onForwarded,
}: {
	text: string;
	source: ForwardSource;
	targets: readonly ForwardTarget[];
	onClose: () => void;
	/** The text went: what to tell the user. */
	onForwarded: (words: string) => void;
}) {
	const t = useMachinesCopy();
	const s = t.sessionMessages;
	const id = useDomId("forward-session");
	const [machineRef, setMachineRef] = useState(() => targets.find((x) => x.ref !== source.machineRef)?.ref ?? targets[0]?.ref ?? "");
	const [threadId, setThreadId] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const target = targets.find((x) => x.ref === machineRef);
	// Any session but this one and the archived ones.
	const sessions = (target?.threads ?? []).filter((x) => !x.archived && !(machineRef === source.machineRef && x.id === source.threadId));
	const picked = sessions.find((x) => x.id === threadId) ?? sessions[0];
	const tooLong = new TextEncoder().encode(text).length > FORWARD_MAX_BYTES;
	const submit = (event: FormEvent) => {
		event.preventDefault();
		if (target === undefined || picked === undefined || tooLong || busy) return;
		setBusy(true);
		setError("");
		target.link
			.request({
				case: "sessionMessageForward",
				value: { toThread: picked.id, text, fromMachine: clip(source.machine), fromThread: source.threadId, fromTitle: clip(source.title) },
			})
			.then(
				() => {
					setBusy(false);
					onForwarded(s.forwarded(picked.title || s.untitled, target.name));
					onClose();
				},
				(err: unknown) => {
					setBusy(false);
					setError(errorText(t, err, ""));
				},
			);
	};
	return (
		<Modal labelledBy={id} onClose={onClose}>
			<DialogHead id={id} title={s.forwardTitle} onClose={onClose} />
			<form onSubmit={submit}>
				<div className="dlg-body stack">
					<p className="muted">{s.forwardBody}</p>
					<div className="mx-session-msg-text">{text}</div>
					{targets.length === 0 ? (
						<p className="note">{s.forwardNoMachine}</p>
					) : (
						<>
							<label className="mx-field-row">
								<span>{s.forwardMachine}</span>
								<select
									className="input"
									value={machineRef}
									onChange={(event) => {
										setMachineRef(event.target.value);
										setThreadId("");
										setError("");
									}}
									data-id="forward-machine"
								>
									{targets.map((x) => (
										<option key={x.ref} value={x.ref}>
											{x.name}
										</option>
									))}
								</select>
							</label>
							{sessions.length === 0 ? (
								<p className="note">{s.forwardNoSession}</p>
							) : (
								<label className="mx-field-row">
									<span>{s.forwardSession}</span>
									<select className="input" value={picked?.id ?? ""} onChange={(event) => setThreadId(event.target.value)} data-id="forward-session-pick">
										{sessions.map((x) => (
											<option key={x.id} value={x.id}>
												{x.title || s.untitled}
											</option>
										))}
									</select>
								</label>
							)}
						</>
					)}
					{tooLong && <p className="mx-error">{s.tooLong}</p>}
					{error !== "" && (
						<p className="mx-error" role="alert">
							{error}
						</p>
					)}
				</div>
				<div className="dlg-foot">
					<button type="button" className="btn" onClick={onClose}>
						{s.cancel}
					</button>
					<button type="submit" className="btn btn-primary" disabled={busy || picked === undefined || tooLong}>
						{busy ? s.forwarding : s.forwardSend}
					</button>
				</div>
			</form>
		</Modal>
	);
}
