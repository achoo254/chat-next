// The chip under a message a source of the user read: how many figures it
// gave, or that it did not match the template; a click opens the board's
// figures. Only the source's owner ever sees it (the server answers reads
// of the user's own sources only).
import { useServices } from "../messaging/data/services.tsx";
import { navigate } from "../router.tsx";
import type { MessageRead } from "./metrics-api.ts";
import { useSourceChat } from "./metrics-gate.ts";
import { metricsPaths } from "./metrics-paths.ts";
import { useMetricsCopy } from "./use-metrics-copy.ts";
import "./metrics-chip.css";

export default function MetricChip({ chatId, read }: { chatId: number; read: MessageRead }) {
	const copy = useMetricsCopy();
	const { transport, self } = useServices();
	const source = useSourceChat(transport, self.id, chatId);
	if (source === null) return null;
	const text = read.status === "read" ? copy.chip.read(read.points, source.sourceName) : copy.chip.unmatched(source.sourceName);
	return (
		<button
			type="button"
			className={`metric-chip ${read.status}`}
			title={copy.chip.open}
			onClick={(event) => {
				event.stopPropagation();
				navigate(metricsPaths.board(source.boardId, "points"));
			}}
		>
			<span aria-hidden="true">{read.status === "read" ? "✓" : "!"}</span>
			{text}
		</button>
	);
}
