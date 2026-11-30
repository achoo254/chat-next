// The reply assistant's bar, always above the AI's conversation: who asks and
// what for, how many drafts there are, or how the run goes (the machine, the
// seconds, why it failed), and a mark for an analysis not looked at yet. It
// shows the suggestions (reply-assistant-card.tsx) in place of the
// conversation and folds them again. It touches no machine.
import type { Chat } from "@achoo254/chat-core";
import { Icon } from "../../components/screen-icons.tsx";
import { activeRun, type ReplyChat } from "../data/reply-analyses-store.ts";
import { Elapsed, runNotice } from "./reply-status.tsx";
import type { ReplyCopy } from "./reply-copy-vi.ts";
import { useReplyChat } from "./use-reply-assistant.ts";
import { useReplyCopy } from "./use-reply-copy.ts";
import { useReplyAsker, type ReplyPanel } from "./use-reply-panel.ts";
import "./reply-assistant.css";

/** What the bar says of a chat with nothing under way: the question in short, else that there is none. */
function summary(t: ReplyCopy, reply: ReplyChat, name: string, need: string): string {
	if (reply.load.status === "error") return t.reply.loadFailed;
	const asked = [name, need].filter((part) => part !== "").join(": ");
	return asked === "" ? t.reply.title : asked;
}

export default function ReplyAssistantBar({ chat, panel, controls }: { chat: Chat; panel: ReplyPanel; controls: string }) {
	const t = useReplyCopy();
	const [, reply] = useReplyChat(chat.id);
	const { asker, result } = useReplyAsker(chat, reply);
	const run = activeRun(reply.run);
	const notice = runNotice(t, reply.run);
	const analysisId = reply.load.status === "ready" ? (reply.load.value.analysis?.id ?? 0) : 0;
	const drafts = result?.drafts.filter((_, index) => !panel.dropped.has(`${analysisId}:${index}`)).length ?? 0;
	const text = run !== null ? t.reply.barRunning(run.machine.name, run.deep) : (notice?.text ?? summary(t, reply, asker.name, result?.intent ?? ""));
	return (
		<div className="ra-bar">
			<button type="button" aria-expanded={panel.open} aria-controls={controls} onClick={panel.toggle} data-id="reply-bar">
				<Icon name={panel.open ? "chevron-down" : "chevron-right"} small />
				{run !== null && <span className="spin" aria-hidden="true" />}
				<span className="sr-only">{t.reply.title}: </span>
				<span className="ra-bar-text" data-tone={run === null && notice?.warn === true ? "warn" : undefined} title={text}>
					{text}
				</span>
				{run !== null && <Elapsed since={run.startedAt} />}
				{run === null && drafts > 0 && <span className="ra-bar-count">{t.reply.draftCount(drafts)}</span>}
				{panel.unseen && <span className="badge">{t.reply.fresh}</span>}
			</button>
			{/* Folded, the card's own status line is hidden: the run's news is said here (without the seconds). */}
			<p className="sr-only" role="status">
				{!panel.open && (run !== null || notice !== null) ? text : ""}
			</p>
		</div>
	);
}
