// The AI part of a contact profile the AI proposed (chat_draft_contact_profile), with «Xem và lưu» in the private chat's AI
// panel: it opens the profile's form with the proposal filled in. The call itself carries the proposal (tunelo sends it
// uncut); nothing was saved by it.
import { useContext } from "react";
import { Icon } from "../../components/screen-icons.tsx";
import type { MachinesCopy } from "../copy-vi.ts";
import type { ToolRun } from "../transcript/tool-fold.ts";
import { ReviewProfileContext, type ProfileDraft } from "./draft-profile-context.ts";

/** The proposal of a call's JSON input; null when it holds none. */
export function profileDraftOf(input: string): ProfileDraft | null {
	try {
		const value: unknown = JSON.parse(input);
		if (typeof value !== "object" || value === null || !("summary" in value) || !("topics" in value)) return null;
		const { summary, topics } = value;
		if (typeof summary !== "string" || summary.trim() === "" || !Array.isArray(topics)) return null;
		return { summary: summary.trim(), topics: topics.filter((topic): topic is string => typeof topic === "string") };
	} catch {
		return null;
	}
}

/** The proposal of a run of chat_draft_contact_profile, under any client prefix; null for any other run, or one the tool refused. */
export function runProfileDraft(run: ToolRun): ProfileDraft | null {
	if (run.call === null || !/(^|_)chat_draft_contact_profile$/.test(run.call.name) || run.result?.ok === false) return null;
	return profileDraftOf(run.call.input);
}

export function DraftProfileCard({ draft, t }: { draft: ProfileDraft; t: MachinesCopy }) {
	const onReview = useContext(ReviewProfileContext);
	const copy = t.transcript.draftProfile;
	return (
		<section className="mx-draft" aria-label={copy.label}>
			<span className="mx-draft-label">{copy.label}</span>
			<p className="mx-draft-text">{draft.summary}</p>
			{draft.topics.length > 0 && (
				<p className="mx-draft-text">
					{copy.topics}: {draft.topics.join(", ")}
				</p>
			)}
			{onReview !== null && (
				<button type="button" className="btn btn-sm" onClick={() => onReview(draft)}>
					<Icon name="edit" small />
					{copy.review}
				</button>
			)}
		</section>
	);
}
