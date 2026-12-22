// What the contact profile dialog holds and saves (contact-profile-dialog.tsx):
// the form, the profile it started from, and what becomes of both when the
// profile was changed elsewhere meanwhile: a field changed on one side only
// takes that change, one changed differently on both is the user's to pick.
import type { ContactProfile, ContactRole, ProfileInput, ProfileProposal } from "../data/reply-assistant-api.ts";

export const NAME_MAX = 64;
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

export type ProfileField = keyof ProfileForm;

const FIELDS: readonly ProfileField[] = ["displayName", "addressForm", "role", "department", "projects", "notes", "aiSummary", "aiTopics"];

/** What a form was started from. */
export interface FormBase {
	readonly form: ProfileForm;
	/** The profile's revision: 0 for a new one, undefined when the server does not tell. */
	readonly revision: number | undefined;
	/** A Telegram profile, existing or with a proposal, whose AI fields may be edited. */
	readonly withAi: boolean;
}

/** "a, b, , c" → ["a", "b", "c"]: at most 20 names of at most 64 characters, no repeats. */
export function splitList(text: string): string[] {
	const names = text.split(/[,\n]/).map((name) => [...name.trim()].slice(0, NAME_MAX).join(""));
	return [...new Set(names.filter((name) => name !== ""))].slice(0, LIST_MAX);
}

export function formOf(profile: ContactProfile): ProfileForm {
	return {
		displayName: profile.displayName,
		addressForm: profile.addressForm,
		role: profile.role,
		department: profile.department,
		projects: profile.projects.join(", "),
		notes: profile.notes,
		aiSummary: profile.aiSummary,
		aiTopics: profile.aiTopics.join(", "),
	};
}

export function baseOf(profile: ContactProfile): FormBase {
	return { form: formOf(profile), revision: profile.revision, withAi: profile.app === "telegram" };
}

/** A field as it is saved: two ways to write the same are the same. */
function saved(form: ProfileForm, field: ProfileField): string {
	return field === "projects" || field === "aiTopics" ? JSON.stringify(splitList(form[field])) : form[field].trim();
}

function differs(a: ProfileForm, b: ProfileForm, field: ProfileField): boolean {
	return saved(a, field) !== saved(b, field);
}

/**
 * The request for the form; null while the name or the role is missing. The AI fields go only when changed here: the
 * stored ones stay whatever is written meanwhile. Those of a `proposal` name the chat they come from, edited or not.
 */
export function profileInput(userId: number, form: ProfileForm, base: FormBase, proposal?: ProfileProposal): ProfileInput | null {
	const displayName = form.displayName.trim();
	if (displayName === "" || form.role === "") return null;
	const summary = base.withAi && differs(form, base.form, "aiSummary");
	const topics = base.withAi && differs(form, base.form, "aiTopics");
	return {
		userId,
		displayName,
		addressForm: form.addressForm.trim(),
		role: form.role,
		department: form.department.trim(),
		projects: splitList(form.projects),
		notes: form.notes.trim(),
		...(summary ? { aiSummary: form.aiSummary.trim() } : {}),
		...(topics ? { aiTopics: splitList(form.aiTopics) } : {}),
		...(proposal !== undefined && (summary || topics) ? { aiSourceChatId: proposal.chatId } : {}),
		...(base.revision === undefined ? {} : { expectedRevision: base.revision }),
	};
}

/** The form with the AI part an AI proposed, for the user to check and save. */
export function withProposal(form: ProfileForm, proposal: ProfileProposal | undefined): ProfileForm {
	return proposal === undefined ? form : { ...form, aiSummary: proposal.summary, aiTopics: proposal.topics.join(", ") };
}

export interface MergedForm {
	readonly form: ProfileForm;
	/** Changed differently on both sides: the form keeps the user's until they pick. */
	readonly conflicts: readonly ProfileField[];
}

/** The dialog's form with what it was started from, or last brought onto. */
export interface Draft extends MergedForm {
	readonly base: FormBase;
}

/** The user's form (`mine`, started from `base`) brought onto the profile as it is now (`theirs`). */
export function mergeForm(base: ProfileForm, mine: ProfileForm, theirs: ProfileForm): MergedForm {
	const takeTheirs = FIELDS.filter((field) => !differs(mine, base, field));
	const conflicts = FIELDS.filter((field) => differs(mine, base, field) && differs(theirs, base, field) && differs(mine, theirs, field));
	return { form: takeTheirs.reduce((form, field) => ({ ...form, [field]: theirs[field] }), mine), conflicts };
}
