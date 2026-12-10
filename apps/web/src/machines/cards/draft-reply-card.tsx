// A reply the AI drafted for the user to send (chat_draft_reply): the draft whole, as the chat will show it, with
// «Đưa vào ô soạn tin» when the session shows in the Chat app's AI panel. The call itself carries the draft (tunelo
// sends it uncut); nothing was sent by it.
import { useContext } from "react";
import type { MachinesCopy } from "../copy-vi.ts";
import type { ToolRun } from "../transcript/tool-fold.ts";
import { UseTextButton } from "./use-text-button.tsx";
import { UseTextContext } from "./use-text-context.ts";

/** The tool, under any client prefix ("mcp__tunelo__chat_draft_reply"). */
export function isDraftReply(name: string): boolean {
	return name === "chat_draft_reply" || name.endsWith("__chat_draft_reply") || name.endsWith("_tunelo_chat_draft_reply");
}

/** The draft of a call's JSON input; null when it holds none. */
export function draftOf(input: string): string | null {
	try {
		const value: unknown = JSON.parse(input);
		if (typeof value !== "object" || value === null || !("text" in value)) return null;
		const text = value.text;
		return typeof text === "string" && text.trim() !== "" ? text.trim() : null;
	} catch {
		return null;
	}
}

/** The draft of a run of chat_draft_reply; null for any other run, or one whose draft did not come whole. */
export function runDraft(run: ToolRun): string | null {
	return run.call !== null && isDraftReply(run.call.name) ? draftOf(run.call.input) : null;
}

export function DraftReplyCard({ text, t }: { text: string; t: MachinesCopy }) {
	const onUseText = useContext(UseTextContext);
	return (
		<section className="mx-draft" aria-label={t.transcript.draftReply}>
			<span className="mx-draft-label">{t.transcript.draftReply}</span>
			<p className="mx-draft-text">{text}</p>
			{onUseText !== null && <UseTextButton text={text} onUseText={onUseText} t={t} plain />}
		</section>
	);
}
