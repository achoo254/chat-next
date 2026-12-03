// A sample text whose numbers are buttons that mark them, used to teach a
// text template from a chat message or from a body a webhook would send.
import type { ReactNode } from "react";
import { metricTextNumbers, type MetricMark } from "@achoo254/chat-core";

/** The words before the first number of the line holding offset, as the text writes them (bullets, emoji and the colon left out). */
export function lineLabel(text: string, offset: number): string {
	const start = text.lastIndexOf("\n", offset - 1) + 1;
	const line = text.slice(start);
	const first = metricTextNumbers(line)[0];
	const words = line.slice(0, first === undefined ? line.length : first.start);
	return words
		.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N})]+$/gu, "")
		.replace(/\s+/g, " ")
		.trim();
}

/** The sample with every number a button that marks it. */
export function SampleText({ text, marks, onToggle }: { text: string; marks: readonly MetricMark[]; onToggle: (start: number, end: number) => void }) {
	const numbers = metricTextNumbers(text);
	const parts: ReactNode[] = [];
	let at = 0;
	for (const n of numbers) {
		if (n.start > at) parts.push(text.slice(at, n.start));
		const marked = marks.some((m) => m.start >= n.start && m.start < n.end);
		parts.push(
			<button key={n.start} type="button" className="mb-num" aria-pressed={marked} onClick={() => onToggle(n.start, n.end)}>
				{text.slice(n.start, n.end)}
			</button>,
		);
		at = n.end;
	}
	if (at < text.length) parts.push(text.slice(at));
	return <div className="mb-sample">{parts}</div>;
}
