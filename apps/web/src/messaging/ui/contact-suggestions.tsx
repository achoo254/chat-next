// «Gợi ý danh bạ»: up to 20 people of the user's Telegram and Zalo chats who
// wrote the most lately and have no profile (ListContactCandidates). One of
// the user's machines guesses their roles (ContactSuggest; it stores the
// guesses, and the list is read again); the user ticks who to add, changes a
// role if needed and approves. Without a machine online, or with a tunelo too
// old, the list is approved with roles chosen by hand.
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { ContactSuggestStatus, type Frame } from "@achoo254/chat-proto/remote/remote";
import { useContactProfiles } from "../data/contact-profiles.ts";
import { CONTACT_ROLES, type ContactCandidate, type ContactRole } from "../data/reply-assistant-api.ts";
import { isProfileChanged } from "../data/reply-assistant-client.ts";
import { useServices } from "../data/services.tsx";
import { DialogHead, Modal, useDomId } from "./parts.tsx";
import { useReplyCopy } from "./use-reply-copy.ts";
import { useWorkMachine } from "./use-work-machine.ts";
import "./reply-assistant.css";

/** Where the role guesses stand. */
type Guess = "idle" | "running" | "done" | "failed";

/** What each candidate's row holds: ticked, and the role to save. */
export interface Choice {
	readonly picked: boolean;
	readonly role: ContactRole;
}

/** The rows' first state: a guessed role ticks its row; an edit of the user is kept when the list comes again. */
export function initialChoices(candidates: readonly ContactCandidate[], kept: ReadonlyMap<number, Choice>): Map<number, Choice> {
	return new Map(candidates.map((c) => [c.userId, kept.get(c.userId) ?? { picked: c.suggestedRole !== "", role: c.suggestedRole }]));
}

/** The people to add: ticked and with a role. */
export function approved(candidates: readonly ContactCandidate[], choices: ReadonlyMap<number, Choice>): { candidate: ContactCandidate; role: Exclude<ContactRole, ""> }[] {
	return candidates.flatMap((candidate) => {
		const choice = choices.get(candidate.userId);
		return choice?.picked === true && choice.role !== "" ? [{ candidate, role: choice.role }] : [];
	});
}

export default function ContactSuggestionsDialog({ onClose }: { onClose: () => void }) {
	const t = useReplyCopy();
	const { self, toasts } = useServices();
	const [store] = useContactProfiles();
	const machine = useWorkMachine(self.id);
	const [candidates, setCandidates] = useState<readonly ContactCandidate[] | null>(null);
	const [failed, setFailed] = useState(false);
	const [choices, setChoices] = useState<ReadonlyMap<number, Choice>>(new Map());
	const [guess, setGuess] = useState<Guess>("idle");
	const [busy, setBusy] = useState(false);
	const id = useDomId("contact-suggest");

	const list = () => {
		store.api.candidates().then(
			(next) => {
				setCandidates(next);
				setChoices((kept) => initialChoices(next, kept));
			},
			() => setFailed(true),
		);
	};
	const relist = useEffectEvent(list);
	useEffect(() => relist(), [store]);

	// The machine's answers: DONE reads the list again with the guesses in it.
	const link = machine.target?.link ?? null;
	useEffect(() => {
		if (link === null) return;
		return link.onFrame((body: Frame["body"]) => {
			if (body.case !== "contactSuggestState") return;
			if (body.value.state === ContactSuggestStatus.DONE) {
				setGuess("done");
				relist();
			} else if (body.value.state !== ContactSuggestStatus.RUNNING) setGuess("failed");
		});
	}, [link]);

	const askGuess = () => {
		if (link === null || candidates === null || machine.status !== "ready") return;
		setGuess("running");
		link.request({ case: "contactSuggest", value: { userIds: candidates.map((c) => BigInt(c.userId)) } }).then(
			(frame) => {
				if (frame.body.case === "contactSuggestState" && frame.body.value.state !== ContactSuggestStatus.RUNNING && frame.body.value.state !== ContactSuggestStatus.DONE) setGuess("failed");
			},
			() => setGuess("failed"),
		);
	};

	// Asked once, as soon as a machine can take it, when someone has no guessed role.
	const autoAsked = useRef(false);
	const autoGuess = useEffectEvent(askGuess);
	const unguessed = candidates?.some((c) => c.suggestedRole === "") === true;
	useEffect(() => {
		if (autoAsked.current || machine.status !== "ready" || !unguessed) return;
		autoAsked.current = true;
		autoGuess();
	}, [machine.status, unguessed]);

	const choose = (userId: number, change: Partial<Choice>) =>
		setChoices((current) => new Map(current).set(userId, { ...(current.get(userId) ?? { picked: false, role: "" }), ...change }));
	const toAdd = candidates === null ? [] : approved(candidates, choices);

	const approve = async () => {
		if (toAdd.length === 0 || busy) return;
		setBusy(true);
		const results = await Promise.allSettled(toAdd.map(({ candidate, role }) => store.save({ userId: candidate.userId, displayName: candidate.name, addressForm: "", role, department: "", projects: [], notes: "", expectedRevision: 0 })));
		const added = results.filter((r) => r.status === "fulfilled").length;
		// Added elsewhere meanwhile: that profile stays as it is.
		const had = results.filter((r) => r.status === "rejected" && isProfileChanged(r.reason)).length;
		const lost = results.length - added - had;
		if (had > 0) void store.load(true);
		toasts.show(lost > 0 ? t.suggest.partly(added, lost) : had > 0 ? t.suggest.alreadyIn(added, had) : t.suggest.added(added));
		setBusy(false);
		if (lost === 0) onClose();
		else list();
	};

	let status = "";
	if (guess === "running") status = t.suggest.guessing(machine.target?.entry.name ?? "");
	else if (guess === "done") status = t.suggest.guessed;
	else if (guess === "failed") status = t.suggest.guessFailed;
	else if (machine.status === "none") status = t.suggest.noMachine;
	else if (machine.status === "outdated") status = t.suggest.outdated(machine.target?.entry.name ?? "");

	return (
		<Modal labelledBy={id} onClose={onClose}>
			<DialogHead id={id} title={t.suggest.title} onClose={onClose} />
			<div className="dlg-body stack">
				<p className="note">{t.suggest.intro}</p>
				{status !== "" && (
					<p className="ra-status" role="status">
						{status}
					</p>
				)}
				{failed && <p className="error-text">{t.failed}</p>}
				{candidates === null && !failed && <p className="note" aria-busy="true">{t.loading}</p>}
				{candidates !== null && candidates.length === 0 && <p className="note">{t.suggest.empty}</p>}
				{candidates !== null && candidates.length > 0 && (
					<ul className="cp-suggest">
						{candidates.map((c) => {
							const choice = choices.get(c.userId) ?? { picked: false, role: "" };
							return (
								<li key={c.userId}>
									<input type="checkbox" aria-label={t.suggest.pick(c.name)} checked={choice.picked} onChange={(event) => choose(c.userId, { picked: event.target.checked })} />
									<span className="grow">
										{c.name}
										<small>{[c.app === "" ? "" : t.apps[c.app], t.suggest.messages(c.messageCount)].filter((x) => x !== "").join(" · ")}</small>
									</span>
									<select
										className="input"
										aria-label={t.suggest.roleOf(c.name)}
										value={choice.role}
										onChange={(event) => choose(c.userId, { role: CONTACT_ROLES.find((r) => r === event.target.value) ?? "", picked: true })}
									>
										<option value="">{t.dialog.pickRole}</option>
										{CONTACT_ROLES.map((role) => (
											<option key={role} value={role}>
												{t.roles[role]}
											</option>
										))}
									</select>
								</li>
							);
						})}
					</ul>
				)}
			</div>
			<div className="dlg-foot">
				{machine.status === "ready" && candidates !== null && candidates.length > 0 && (
					<button type="button" className="btn" disabled={guess === "running"} aria-busy={guess === "running"} onClick={askGuess}>
						{t.suggest.guess}
					</button>
				)}
				<button type="button" className="btn" onClick={onClose}>
					{t.cancel}
				</button>
				<button type="button" className="btn btn-primary" disabled={busy || toAdd.length === 0} aria-busy={busy} onClick={() => void approve()}>
					{t.suggest.approve(toAdd.length)}
				</button>
			</div>
		</Modal>
	);
}
