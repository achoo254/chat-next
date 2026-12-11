// Messages another machine's AI session sent to this session, waiting for the
// owner above the composer: where it came from (written by an AI, not the
// owner), the text as it came (never rendered as markdown), when the machine
// drops it, and "Đưa vào phiên" for this message only or for the whole pair of
// sessions, or "Bỏ". Under them, the sessions allowed to write here without
// asking, each with "Thu hồi". The machine answers every decision with the
// thread's new state; a tunelo that does not know these messages answers the
// list with UNSUPPORTED_REQUEST and nothing shows.
import { useEffect, useId, useState } from "react";
import type { PendingSessionMessage, SessionMessagesState, SessionPair } from "@achoo254/chat-proto/remote/remote";
import { useI18n } from "../../i18n/i18n.tsx";
import type { MachineLink } from "../link/machine-link.ts";
import { MachineIcon } from "../machine-icons.tsx";
import { errorText } from "../use-machines.ts";
import { useMachinesCopy } from "../use-machines-copy.ts";

type RequestLink = Pick<MachineLink, "request">;

/** Asks the machine for the thread's waiting messages whenever the link (re)opens on it; later changes come unasked. */
export function useSessionMessages(link: RequestLink, threadId: string, online: boolean): void {
	useEffect(() => {
		if (!online || threadId === "") return;
		// An older tunelo refuses (UNSUPPORTED_REQUEST) and offline drops it: either way nothing shows.
		link.request({ case: "sessionMessagesList", value: { threadId } }).catch(() => undefined);
	}, [link, threadId, online]);
}

/** The waiting messages and allowed pairs of one thread, above the composer; nothing when there are none. */
export function SessionMessagesDock({ link, threadId, state, ai }: { link: RequestLink; threadId: string; state: SessionMessagesState | undefined; ai: string }) {
	const t = useMachinesCopy();
	const [error, setError] = useState("");
	if (state === undefined || (state.messages.length === 0 && state.pairs.length === 0)) return null;
	const run = async (body: Parameters<RequestLink["request"]>[0]): Promise<void> => {
		setError("");
		try {
			await link.request(body);
		} catch (err) {
			setError(errorText(t, err, ai));
			throw err;
		}
	};
	return (
		<section className="mx-dock mx-session-msgs" aria-label={t.sessionMessages.label} data-id="session-messages">
			<div className="mx-dock-inner">
				{state.messages.map((message) => (
					<SessionMessageCard
						key={message.id}
						message={message}
						onDecide={(accept, wholeSession) => run({ case: "sessionMessageDecide", value: { id: message.id, accept, wholeSession: accept && wholeSession } })}
					/>
				))}
				{state.pairs.map((pair) => (
					<PairRow
						key={`${pair.peerMachineId}/${pair.peerThread}`}
						pair={pair}
						onRevoke={() => run({ case: "sessionPairRevoke", value: { threadId, peerMachineId: pair.peerMachineId, peerThread: pair.peerThread } })}
					/>
				))}
				{error !== "" && (
					<p className="mx-error" role="alert">
						{error}
					</p>
				)}
			</div>
		</section>
	);
}

function SessionMessageCard({ message, onDecide }: { message: PendingSessionMessage; onDecide: (accept: boolean, wholeSession: boolean) => Promise<void> }) {
	const t = useMachinesCopy();
	const s = t.sessionMessages;
	const { locale } = useI18n();
	const scope = useId();
	const [whole, setWhole] = useState(false);
	const [busy, setBusy] = useState(false);
	const expires = new Date(Number(message.expiresAt)).toLocaleString(locale, { day: "numeric", month: "numeric", hour: "2-digit", minute: "2-digit" });
	const decide = (accept: boolean) => {
		setBusy(true);
		// Decided: the machine's new state takes the card away; a refusal leaves it for another try.
		onDecide(accept, whole).then(
			() => setBusy(false),
			() => setBusy(false),
		);
	};
	return (
		<div className="mx-action mx-session-msg" role="group" aria-label={s.label} data-id="session-message">
			<h4>
				<MachineIcon name="monitor" small />
				<span>{s.from(message.fromTitle || s.untitled, message.fromMachine)}</span>
			</h4>
			<div className="mx-session-msg-text">{message.text}</div>
			<fieldset className="mx-session-msg-scope" disabled={busy}>
				<label className="mx-opt">
					<input type="radio" name={scope} checked={!whole} onChange={() => setWhole(false)} />
					<span>{s.onlyThis}</span>
				</label>
				<label className="mx-opt">
					<input type="radio" name={scope} checked={whole} onChange={() => setWhole(true)} />
					<span>
						{s.wholeSession}
						<small>{s.wholeSessionHint}</small>
					</span>
				</label>
			</fieldset>
			<div className="acts">
				<button type="button" className="btn btn-primary btn-sm" disabled={busy} onClick={() => decide(true)}>
					{s.accept}
				</button>
				<button type="button" className="btn btn-sm" disabled={busy} onClick={() => decide(false)}>
					{s.drop}
				</button>
				<span className="muted mx-takeover-expires">{s.expires(expires)}</span>
			</div>
		</div>
	);
}

function PairRow({ pair, onRevoke }: { pair: SessionPair; onRevoke: () => Promise<void> }) {
	const t = useMachinesCopy();
	const s = t.sessionMessages;
	const [busy, setBusy] = useState(false);
	return (
		<div className="mx-session-pair" data-id="session-pair">
			<MachineIcon name="monitor" small />
			<span>{s.pair(pair.peerTitle || s.untitled, pair.peerMachine)}</span>
			<button
				type="button"
				className="btn btn-sm"
				disabled={busy}
				onClick={() => {
					setBusy(true);
					onRevoke().then(
						() => setBusy(false),
						() => setBusy(false),
					);
				}}
			>
				{s.revoke}
			</button>
		</div>
	);
}
