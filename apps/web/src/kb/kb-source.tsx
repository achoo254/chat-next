// The lasting address of the message a document was saved from
// (/kb/m/<chat>/<seq>): it opens the chat at that message when the user may
// still read it there. When the message was deleted or the user left the
// chat, it says so and shows nothing of the message: the check is the
// chat's own (the chat list, then a history lookup), so no other path to
// the message's content exists here.
import { useEffect } from "react";
import { useChat, useMessage, useServices } from "../messaging/data/services.tsx";
import { Link, navigate, paths } from "../router.tsx";
import { PageHead } from "./kb-page-head.tsx";
import { LoadingState, StatePanel } from "./kb-states.tsx";
import { useKbCopy } from "./use-kb-copy.ts";

export function SourcePage({ chatId, seq }: { chatId: number; seq: number }) {
	const copy = useKbCopy();
	const { store } = useServices();
	const chat = useChat(chatId);
	const message = useMessage(chatId, chat === null || chat === undefined ? 0 : seq);
	const open = chat !== null && chat !== undefined && message !== null && message !== undefined && !message.recalled;
	useEffect(() => {
		if (!open) return;
		store.openWindow(chatId, seq);
		navigate(paths.chat(chatId), { replace: true });
	}, [open, store, chatId, seq]);
	const gone = chat === null || (chat !== undefined && (message === null || message?.recalled === true));
	if (!gone) {
		return (
			<div className="kb-page">
				<LoadingState />
			</div>
		);
	}
	return (
		<div className="kb-page">
			<PageHead title={copy.reader.source} />
			<StatePanel
				art="gone"
				title={copy.source.goneTitle}
				body={copy.source.goneBody}
				alert
				id="kb-source-gone"
				action={
					<Link to={paths.kb()} className="btn">
						{copy.source.back}
					</Link>
				}
			/>
		</div>
	);
}
