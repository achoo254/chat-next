// Adding or editing the contact profile of a Telegram or Zalo person (Danh bạ
// › Telegram, Zalo): what the user enters (display name, form of address,
// role, department, projects, notes) and, for an existing Telegram profile,
// what the AI wrote (relationship summary, recent topics), editable here.
// Opened from the profile card, the person card, the info column and the AI
// panel's proposal (its AI part filled in; nothing is kept until saved). Which app the person is on is the
// server's to say: someone of no connected account is refused. A profile
// changed elsewhere since the dialog opened is never written over: what was
// entered stays, the change is brought in, and the user saves again
// (contact-profile-form.ts).
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { useServices, useUser } from "../data/services.tsx";
import { useContactProfiles } from "../data/contact-profiles.ts";
import { CONTACT_ROLES, type ProfilePrefill, type ProfileProposal } from "../data/reply-assistant-api.ts";
import { isNotBridgePerson, isProfileChanged, isProfilesFull } from "../data/reply-assistant-client.ts";
import { baseOf, mergeForm, NAME_MAX, profileInput, withProposal, type Draft, type ProfileField, type ProfileForm } from "./contact-profile-form.ts";
import { DialogHead, Modal, useDomId } from "./parts.tsx";
import { useReplyCopy } from "./use-reply-copy.ts";
import "./reply-assistant.css";

const NOTES_MAX = 2000;

interface DialogProps {
	readonly userId: number;
	readonly prefill?: ProfilePrefill | undefined;
	readonly proposal?: ProfileProposal | undefined;
	readonly onClose: () => void;
}

/**
 * The form starts from the stored profile and saving replaces all of it, so
 * it waits for the profiles: started without them, it would empty the
 * profile of someone already added.
 */
export default function ContactProfileDialog(props: DialogProps) {
	const t = useReplyCopy();
	const id = useDomId("contact-profile-wait");
	const [, profiles] = useContactProfiles();
	if (profiles.status === "ready") return <ProfileFormDialog {...props} />;
	return (
		<Modal labelledBy={id} onClose={props.onClose}>
			<DialogHead id={id} title={t.dialog.addTitle} onClose={props.onClose} />
			<div className="dlg-body">{profiles.status === "error" ? <p className="error-text" role="alert">{t.failed}</p> : <p role="status">{t.loading}</p>}</div>
		</Modal>
	);
}

function ProfileFormDialog({ userId, prefill, proposal, onClose }: DialogProps) {
	const t = useReplyCopy();
	const { toasts } = useServices();
	const user = useUser(userId);
	const [store, profiles] = useContactProfiles();
	// One state: bringing in a change merges it with whatever was typed until then.
	const [draft, setDraft] = useState<Draft>(() => {
		const existing = profiles.byId.get(userId);
		if (existing !== undefined) {
			const base = baseOf(existing);
			return { base, form: withProposal(base.form, proposal), conflicts: [] };
		}
		const form: ProfileForm = {
			displayName: prefill?.displayName ?? user?.name ?? "",
			addressForm: "",
			role: prefill?.role ?? "",
			department: prefill?.department ?? "",
			projects: (prefill?.projects ?? []).join(", "),
			notes: "",
			aiSummary: "",
			aiTopics: "",
		};
		return { base: { form, revision: 0, withAi: proposal !== undefined }, form: withProposal(form, proposal), conflicts: [] };
	});
	/** `conflicts`: changed elsewhere and here, waiting for the user to pick. */
	const { base, form, conflicts } = draft;
	const [busy, setBusy] = useState(false);
	const [tried, setTried] = useState(false);
	const [error, setError] = useState("");
	/** The profile was changed elsewhere, and the change brought in. */
	const [changed, setChanged] = useState(false);
	/** The profile was removed elsewhere: saving would add it again. */
	const [gone, setGone] = useState(false);
	const id = useDomId("contact-profile");
	const isNew = base.revision === 0;
	const field = (key: Exclude<ProfileField, "role">) => (event: { target: { value: string } }) => setDraft((current) => ({ ...current, form: { ...current.form, [key]: event.target.value } }));
	const pickRole = (value: string) => setDraft((current) => ({ ...current, form: { ...current.form, role: CONTACT_ROLES.find((role) => role === value) ?? "" } }));

	// The form is longer than a phone: what is left to pick comes into view.
	const toPick = conflicts[0];
	useEffect(() => {
		if (toPick !== undefined) document.getElementById(`${id}-pick-${toPick}`)?.scrollIntoView?.({ block: "center" });
	}, [id, toPick]);

	/** Brings the form onto the profile as it is now. */
	const bringIn = async () => {
		const latest = await store.latest(userId);
		if (latest === undefined) {
			setGone(true);
			setError(t.dialog.gone);
			return;
		}
		const next = baseOf(latest);
		setDraft((current) => ({ base: next, ...mergeForm(current.base.form, current.form, next.form) }));
		setChanged(true);
	};
	const save = async (event?: FormEvent) => {
		event?.preventDefault();
		setTried(true);
		const input = profileInput(userId, form, base, proposal);
		if (input === null || busy || gone || conflicts.length > 0) return;
		setBusy(true);
		setError("");
		setChanged(false);
		try {
			const saved = await store.save(input);
			toasts.show(t.dialog.saved(saved.displayName));
			onClose();
			return;
		} catch (err) {
			if (isProfileChanged(err)) await bringIn().catch(() => setError(t.failed));
			else setError(isNotBridgePerson(err) ? t.dialog.notBridgePerson : isProfilesFull(err) ? t.dialog.full : t.failed);
		}
		setBusy(false);
	};
	const nameMissing = tried && form.displayName.trim() === "";
	const roleMissing = tried && form.role === "";
	const message = error !== "" || !changed ? error : conflicts.length > 0 ? t.dialog.changedPick : t.dialog.changed;
	const fieldIds: Readonly<Record<ProfileField, string>> = {
		displayName: `${id}-name`,
		addressForm: `${id}-address`,
		role: `${id}-role`,
		department: `${id}-dept`,
		projects: `${id}-projects`,
		notes: `${id}-notes`,
		aiSummary: `${id}-summary`,
		aiTopics: `${id}-topics`,
	};
	/** Under a field changed on both sides: the new version, and which one to keep. */
	const conflict = (key: ProfileField, label: string): ReactNode => {
		if (!conflicts.includes(key)) return null;
		const theirs = key === "role" ? (base.form.role === "" ? "" : t.roles[base.form.role]) : base.form[key];
		const settle = (keepMine: boolean) => {
			setDraft((current) => ({
				...current,
				form: keepMine ? current.form : { ...current.form, [key]: current.base.form[key] },
				conflicts: current.conflicts.filter((other) => other !== key),
			}));
			// The button pressed goes away.
			document.getElementById(fieldIds[key])?.focus();
		};
		return (
			<div className="cp-conflict" id={`${id}-pick-${key}`}>
				<p>{t.dialog.theirs(theirs === "" ? t.dialog.emptied : theirs)}</p>
				<div className="ra-actions">
					{[false, true].map((keepMine) => {
						const action = keepMine ? t.dialog.keepMine : t.dialog.useTheirs;
						return (
							<button key={action} type="button" className="btn btn-sm" aria-label={t.dialog.ofField(action, label)} onClick={() => settle(keepMine)}>
								{action}
							</button>
						);
					})}
				</div>
			</div>
		);
	};

	return (
		<Modal labelledBy={id} onClose={onClose}>
			<DialogHead id={id} title={isNew ? t.dialog.addTitle : t.dialog.editTitle} onClose={onClose} />
			<form className="dlg-body stack cp-form" onSubmit={(event) => void save(event)}>
				<div className="field">
					<label htmlFor={`${id}-name`}>{t.dialog.displayName}</label>
					<input id={`${id}-name`} className="input" maxLength={NAME_MAX} value={form.displayName} aria-invalid={nameMissing} onChange={field("displayName")} />
					{nameMissing && <span className="error-text">{t.dialog.nameRequired}</span>}
					{conflict("displayName", t.dialog.displayName)}
				</div>
				<div className="field">
					<label htmlFor={`${id}-address`}>
						{t.dialog.addressForm} <span className="muted">{t.dialog.optional}</span>
					</label>
					<input id={`${id}-address`} className="input" maxLength={NAME_MAX} placeholder={t.dialog.addressHint} value={form.addressForm} onChange={field("addressForm")} />
					{conflict("addressForm", t.dialog.addressForm)}
				</div>
				<div className="field">
					<label htmlFor={`${id}-role`}>{t.dialog.role}</label>
					<select id={`${id}-role`} className="input" value={form.role} aria-invalid={roleMissing} onChange={(event) => pickRole(event.target.value)}>
						<option value="">{t.dialog.pickRole}</option>
						{CONTACT_ROLES.map((role) => (
							<option key={role} value={role}>
								{t.roles[role]}
							</option>
						))}
					</select>
					{conflict("role", t.dialog.role)}
					{roleMissing && <span className="error-text">{t.dialog.pickRole}</span>}
				</div>
				<div className="field">
					<label htmlFor={`${id}-dept`}>
						{t.dialog.department} <span className="muted">{t.dialog.optional}</span>
					</label>
					<input id={`${id}-dept`} className="input" maxLength={NAME_MAX} value={form.department} onChange={field("department")} />
					{conflict("department", t.dialog.department)}
				</div>
				<div className="field">
					<label htmlFor={`${id}-projects`}>
						{t.dialog.projects} <span className="muted">{t.dialog.optional}</span>
					</label>
					<input id={`${id}-projects`} className="input" placeholder={t.dialog.projectsHint} value={form.projects} onChange={field("projects")} />
					{conflict("projects", t.dialog.projects)}
				</div>
				<div className="field">
					<label htmlFor={`${id}-notes`}>
						{t.dialog.notes} <span className="muted">{t.dialog.optional}</span>
					</label>
					<textarea id={`${id}-notes`} className="input" rows={3} maxLength={NOTES_MAX} value={form.notes} onChange={field("notes")} />
					{conflict("notes", t.dialog.notes)}
				</div>
				{base.withAi && (
					<>
						{proposal !== undefined && <p className="note">{t.dialog.proposed}</p>}
						<div className="field">
							<label htmlFor={`${id}-summary`}>{t.dialog.aiSummary}</label>
							<textarea id={`${id}-summary`} className="input" rows={3} maxLength={NOTES_MAX} value={form.aiSummary} onChange={field("aiSummary")} />
							{conflict("aiSummary", t.dialog.aiSummary)}
						</div>
						<div className="field">
							<label htmlFor={`${id}-topics`}>{t.dialog.aiTopics}</label>
							<input id={`${id}-topics`} className="input" placeholder={t.dialog.projectsHint} value={form.aiTopics} onChange={field("aiTopics")} />
							{conflict("aiTopics", t.dialog.aiTopics)}
						</div>
					</>
				)}
				{message !== "" && (
					<p className="error-text" role="alert">
						{message}
					</p>
				)}
				{/* Enter in a field saves, like the buttons below. */}
				<button type="submit" hidden aria-hidden="true" tabIndex={-1} />
			</form>
			<div className="dlg-foot">
				<button type="button" className="btn" onClick={onClose}>
					{t.cancel}
				</button>
				<button type="button" className="btn btn-primary" aria-busy={busy} disabled={busy || gone || conflicts.length > 0} onClick={() => void save()}>
					{busy ? t.dialog.saving : t.dialog.save}
				</button>
			</div>
		</Modal>
	);
}
