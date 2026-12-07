// «Dùng làm nguồn tình báo» in the info panel of a group, forum or channel
// read through another app, or a channel of Chat itself: turns the chat on as
// a source the «Tình báo» bot reads (ADR 0041), or says it already is one. A
// chat hidden from AI cannot be turned on. The bot's /nguon manages the rest.
// Loaded with the panel only while Knowledge is writable for the user.
import type { Chat } from "@achoo254/chat-core";
import { useEffect, useState } from "react";
import { Icon } from "../../components/screen-icons.tsx";
import { kbErrorKind } from "../../kb/kb-api.ts";
import { useScreensCopy } from "../copy/use-screens-copy.ts";
import { intelSourceClient } from "../data/intel-source-client.ts";
import { useDialog, useServices } from "../data/services.tsx";

/** "unknown": the list could not be read; the button still shows, the server decides. */
type State = "loading" | "unknown" | "off" | "on";

export default function IntelSourceRow({ chat }: { chat: Chat }) {
	const copy = useScreensCopy().info;
	const { transport, toasts } = useServices();
	const hidden = useDialog(chat.id)?.dialog.hiddenFromAi === true;
	const [state, setState] = useState<State>("loading");
	const [disabled, setDisabled] = useState(false);
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		let live = true;
		intelSourceClient(transport)
			.sourceIds()
			.then(
				(ids) => live && setState(ids.has(chat.id) ? "on" : "off"),
				(err: unknown) => {
					if (!live) return;
					// Knowledge is off for the account: there are no intelligence sources to add to.
					if (kbErrorKind(err) === "disabled") setDisabled(true);
					else setState("unknown");
				},
			);
		return () => {
			live = false;
		};
	}, [transport, chat.id]);

	if (disabled || state === "loading") return null;
	const add = () => {
		setBusy(true);
		intelSourceClient(transport)
			.add({ chatId: chat.id, title: chat.title, app: chat.externalApp ?? "" })
			.then(
				(ids) => {
					setBusy(false);
					setState(ids.has(chat.id) ? "on" : "off");
					toasts.show(copy.intelSourceAdded);
				},
				(err: unknown) => {
					setBusy(false);
					toasts.show(kbErrorKind(err) === "invalid" ? copy.intelSourceRefused : copy.intelSourceFailed);
				},
			);
	};
	return (
		<div className="info-sec" data-id="intel-source">
			<h3>{copy.intelSourceTitle}</h3>
			{state === "on" ? (
				<p className="row" role="status">
					<Icon name="check" />
					<span className="grow">
						{copy.intelSourceOn}
						<small>{copy.intelSourceHint}</small>
					</span>
				</p>
			) : (
				<>
					<button type="button" className="btn btn-sm" onClick={add} disabled={busy || hidden} aria-busy={busy}>
						{copy.intelSourceUse}
					</button>
					<p className="note">{hidden ? copy.intelSourceHidden : copy.intelSourceHint}</p>
				</>
			)}
		</div>
	);
}
