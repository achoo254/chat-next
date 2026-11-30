// Adding or editing the contact profile of a Telegram or Zalo person (Danh bạ
// › Telegram, Zalo): what the user enters (display name, form of address,
// role, department, projects, notes) and, for an existing Telegram profile,
// what the analyses wrote (relationship summary, recent topics), editable
// here. Opened from the profile card, the person card, the info column and
// the AI box (with values filled in). Which app the person is on is the
// server's to say: someone of no connected account is refused.
import { useState, type FormEvent } from "react";
import { useServices, useUser } from "../data/services.tsx";
import { useContactProfiles } from "../data/contact-profiles.ts";
import { CONTACT_ROLES, type ContactRole, type ProfileInput, type ProfilePrefill } from "../data/reply-assistant-api.ts";
import { isNotBridgePerson, isProfilesFull } from "../data/reply-assistant-client.ts";
import { DialogHead, Modal, useDomId } from "./parts.tsx";
import { useReplyCopy } from "./use-reply-copy.ts";
import "./reply-assistant.css";

const NAME_MAX = 64;
const NOTES_MAX = 2000;
const LIST_MAX = 20;

export interface ProfileForm {
	readonly displayName: string;
	readonly addressForm: string;
	readonly role: ContactRole;
	readonly department: string;
	readonly projects: string;
	readonly notes: string;
	readonly aiSummary: string;
	readonly aiTopics: string;
}

/** "a, b, , c" → ["a", "b", "c"]: at most 20 names of at most 64 characters, no repeats. */
export function splitList(text: string): string[] {
	const names = text.split(/[,\n]/).map((name) => [...name.trim()].slice(0, NAME_MAX).join(""));
	return [...new Set(names.filter((name) => name !== ""))].slice(0, LIST_MAX);
}

/** The request for the form; null while the name or the role is missing. `withAi`: an existing Telegram profile. */
export function profileInput(userId: number, form: ProfileForm, withAi: boolean): ProfileInput | null {
	const displayName = form.displayName.trim();
	if (displayName === "" || form.role === "") return null;
	return {
		userId,
		displayName,
		addressForm: form.addressForm.trim(),
		role: form.role,
		department: form.department.trim(),
		projects: splitList(form.projects),
		notes: form.notes.trim(),
		...(withAi ? { aiSummary: form.aiSummary.trim(), aiTopics: splitList(form.aiTopics) } : {}),
	};
}

interface DialogProps {
	readonly userId: number;
	readonly prefill?: ProfilePrefill | undefined;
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

function ProfileFormDialog({ userId, prefill, onClose }: DialogProps) {
	const t = useReplyCopy();
	const { toasts } = useServices();
	const user = useUser(userId);
	const [store, profiles] = useContactProfiles();
	const existing = profiles.byId.get(userId);
	const withAi = existing?.app === "telegram";
	const [form, setForm] = useState<ProfileForm>(() => ({
		displayName: existing?.displayName ?? prefill?.displayName ?? user?.name ?? "",
		addressForm: existing?.addressForm ?? "",
		role: existing?.role ?? prefill?.role ?? "",
		department: existing?.department ?? prefill?.department ?? "",
		projects: (existing?.projects ?? prefill?.projects ?? []).join(", "),
		notes: existing?.notes ?? "",
		aiSummary: existing?.aiSummary ?? "",
		aiTopics: (existing?.aiTopics ?? []).join(", "),
	}));
	const [busy, setBusy] = useState(false);
	const [tried, setTried] = useState(false);
	const [error, setError] = useState("");
	const id = useDomId("contact-profile");
	const field = (key: Exclude<keyof ProfileForm, "role">) => (event: { target: { value: string } }) => setForm((current) => ({ ...current, [key]: event.target.value }));
	const pickRole = (value: string) => setForm((current) => ({ ...current, role: CONTACT_ROLES.find((role) => role === value) ?? "" }));

	const save = async (event?: FormEvent) => {
		event?.preventDefault();
		setTried(true);
		const input = profileInput(userId, form, withAi);
		if (input === null || busy) return;
		setBusy(true);
		setError("");
		try {
			const saved = await store.save(input);
			toasts.show(t.dialog.saved(saved.displayName));
			onClose();
		} catch (err) {
			setError(isNotBridgePerson(err) ? t.dialog.notBridgePerson : isProfilesFull(err) ? t.dialog.full : t.failed);
			setBusy(false);
		}
	};
	const nameMissing = tried && form.displayName.trim() === "";
	const roleMissing = tried && form.role === "";

	return (
		<Modal labelledBy={id} onClose={onClose}>
			<DialogHead id={id} title={existing === undefined ? t.dialog.addTitle : t.dialog.editTitle} onClose={onClose} />
			<form className="dlg-body stack cp-form" onSubmit={(event) => void save(event)}>
				<div className="field">
					<label htmlFor={`${id}-name`}>{t.dialog.displayName}</label>
					<input id={`${id}-name`} className="input" maxLength={NAME_MAX} value={form.displayName} aria-invalid={nameMissing} onChange={field("displayName")} />
					{nameMissing && <span className="error-text">{t.dialog.nameRequired}</span>}
				</div>
				<div className="field">
					<label htmlFor={`${id}-address`}>
						{t.dialog.addressForm} <span className="muted">{t.dialog.optional}</span>
					</label>
					<input id={`${id}-address`} className="input" maxLength={NAME_MAX} placeholder={t.dialog.addressHint} value={form.addressForm} onChange={field("addressForm")} />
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
					{roleMissing && <span className="error-text">{t.dialog.pickRole}</span>}
				</div>
				<div className="field">
					<label htmlFor={`${id}-dept`}>
						{t.dialog.department} <span className="muted">{t.dialog.optional}</span>
					</label>
					<input id={`${id}-dept`} className="input" maxLength={NAME_MAX} value={form.department} onChange={field("department")} />
				</div>
				<div className="field">
					<label htmlFor={`${id}-projects`}>
						{t.dialog.projects} <span className="muted">{t.dialog.optional}</span>
					</label>
					<input id={`${id}-projects`} className="input" placeholder={t.dialog.projectsHint} value={form.projects} onChange={field("projects")} />
				</div>
				<div className="field">
					<label htmlFor={`${id}-notes`}>
						{t.dialog.notes} <span className="muted">{t.dialog.optional}</span>
					</label>
					<textarea id={`${id}-notes`} className="input" rows={3} maxLength={NOTES_MAX} value={form.notes} onChange={field("notes")} />
				</div>
				{withAi && (
					<>
						<div className="field">
							<label htmlFor={`${id}-summary`}>{t.dialog.aiSummary}</label>
							<textarea id={`${id}-summary`} className="input" rows={3} maxLength={NOTES_MAX} value={form.aiSummary} onChange={field("aiSummary")} />
						</div>
						<div className="field">
							<label htmlFor={`${id}-topics`}>{t.dialog.aiTopics}</label>
							<input id={`${id}-topics`} className="input" placeholder={t.dialog.projectsHint} value={form.aiTopics} onChange={field("aiTopics")} />
						</div>
					</>
				)}
				{error !== "" && (
					<p className="error-text" role="alert">
						{error}
					</p>
				)}
				{/* Enter in a field saves, like the buttons below. */}
				<button type="submit" hidden aria-hidden="true" tabIndex={-1} />
			</form>
			<div className="dlg-foot">
				<button type="button" className="btn" onClick={onClose}>
					{t.cancel}
				</button>
				<button type="button" className="btn btn-primary" aria-busy={busy} disabled={busy} onClick={() => void save()}>
					{busy ? t.dialog.saving : t.dialog.save}
				</button>
			</div>
		</Modal>
	);
}
