// «Nguồn dữ liệu» in a group's info panel: when the chat is a source of
// one of the user's boards, which one, with «Mở nguồn» (the board's «Nguồn
// dữ liệu» tab, where sources are managed) and pause or
// resume; otherwise «Dùng làm nguồn cho bảng…», which opens «Thêm nguồn»
// with this chat picked: the board, the filter (bots, chosen senders or a
// keyword) and the days of history to read back.
import { useState } from "react";
import { useServices } from "../messaging/data/services.tsx";
import { navigate } from "../router.tsx";
import { metricsClient } from "./metrics-client.ts";
import { errorText } from "./metrics-data.ts";
import { refreshSourceChats, useSourceChat } from "./metrics-gate.ts";
import { requestAddSource } from "./metrics-host.tsx";
import { metricsPaths } from "./metrics-paths.ts";
import { useMetricsCopy } from "./use-metrics-copy.ts";

export default function ChatSourceBlock({ chatId }: { chatId: number }) {
	const copy = useMetricsCopy();
	const { transport, self, toasts } = useServices();
	const source = useSourceChat(transport, self.id, chatId);
	const [busy, setBusy] = useState(false);
	if (source === null) {
		return (
			<div className="info-sec">
				<h3>{copy.chat.block}</h3>
				<button type="button" className="btn btn-sm" onClick={() => requestAddSource({ chatId })}>
					+ {copy.chat.use}
				</button>
			</div>
		);
	}
	const toggle = () => {
		setBusy(true);
		metricsClient(transport)
			.setSourcePaused(source.sourceId, !source.paused)
			.then(
				() => {
					setBusy(false);
					refreshSourceChats(transport, self.id);
				},
				(err: unknown) => {
					setBusy(false);
					toasts.show(errorText(copy, err));
				},
			);
	};
	return (
		<div className="info-sec">
			<h3>{copy.chat.block}</h3>
			<p className="note">
				<span>
					{copy.chat.isSource(source.sourceName, source.boardName)}
					{source.paused && ` · ${copy.chat.paused}`}
				</span>
			</p>
			<div className="row">
				<button type="button" className="btn btn-sm" onClick={() => navigate(metricsPaths.board(source.boardId, "sources"))}>
					{copy.chat.openSource}
				</button>
				<button type="button" className="btn btn-sm" onClick={toggle} aria-busy={busy}>
					{source.paused ? copy.chat.resume : copy.chat.pause}
				</button>
			</div>
		</div>
	);
}
