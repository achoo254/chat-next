// What the AI remembered (kb_remember), as a chip under the tool calls of its
// turn, visible without opening them: "Đã ghi nhớ: <topic>" with «Xem» (the
// memory note) and «Hoàn tác» (the Knowledge Base's undo page). kb_remember
// writes at once, without an approval card: this chip is how the user sees
// it and takes it back. Links show only when they are https links of the
// Knowledge Base's own origin; an answer of another shape shows nothing.
import type { Item } from "@achoo254/chat-proto/remote/remote";
import { brand } from "../../brand.ts";
import type { MachinesCopy } from "../copy-vi.ts";
import type { ToolRun } from "../transcript/tool-fold.ts";
import { answersOf, isKbTool, kbLink } from "./kb-answer.ts";

export interface KbMemory {
	/** True when the topic's note took a new section, false when a new note was created. */
	readonly appended: boolean;
	readonly topic: string;
	/** The memory note on the Knowledge Base; "" when the answer had none of its own origin. */
	readonly url: string;
	/** The page that takes the memory back; "" likewise. */
	readonly undoUrl: string;
}

export function isKbRemember(name: string): boolean {
	return isKbTool(name, ["kb_remember"]);
}

/** The memory a kb_remember output reports; null for any other output. */
export function kbMemory(output: string, origin = brand.kbOrigin): KbMemory | null {
	for (const answer of answersOf(output)) {
		if (answer.remembered !== true) continue;
		const topic = typeof answer.topic === "string" ? answer.topic.trim() : "";
		if (topic === "") continue;
		return {
			appended: answer.action === "appended",
			topic,
			url: kbLink(answer.url, origin) ?? "",
			undoUrl: kbLink(answer.undo_url, origin) ?? "",
		};
	}
	return null;
}

/** The memories of a fold's runs, in order: each finished kb_remember call with an ok result. */
export function runMemories(runs: readonly ToolRun[], full: ReadonlyMap<string, Item>, origin = brand.kbOrigin): KbMemory[] {
	const found: KbMemory[] = [];
	for (const run of runs) {
		if (run.call === null || !isKbRemember(run.call.name)) continue;
		const fetched = run.resultId === null ? undefined : full.get(run.resultId);
		const result = fetched?.body.case === "toolResult" ? fetched.body.value : run.result;
		if (result === null || !result.ok) continue;
		const memory = kbMemory(result.output, origin);
		if (memory !== null) found.push(memory);
	}
	return found;
}

export function KbMemoryChips({ memories, t }: { memories: readonly KbMemory[]; t: MachinesCopy }) {
	if (memories.length === 0) return null;
	const m = t.transcript.memory;
	return (
		<ul className="mx-kb-memory" aria-label={m.label}>
			{memories.map((memory, i) => (
				<li key={`${i}:${memory.topic}`}>
					<span aria-hidden="true">🧠</span>
					<span className="topic">{memory.appended ? m.appended(memory.topic) : m.created(memory.topic)}</span>
					{memory.url !== "" && (
						<a href={memory.url} target="_blank" rel="noopener noreferrer">
							{m.view}
						</a>
					)}
					{memory.undoUrl !== "" && (
						<a href={memory.undoUrl} target="_blank" rel="noopener noreferrer">
							{m.undo}
						</a>
					)}
				</li>
			))}
		</ul>
	);
}
