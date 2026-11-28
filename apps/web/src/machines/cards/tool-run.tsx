// Tool calls in the transcript. One call is one row; two or more in a row
// fold under "Đã chạy 3 tool" (or "Đang chạy Bash" while one runs), opened
// to see each call. A row shows the call's command wrapped and clamped to
// three lines ("Xem thêm" shows the rest), the answered permission prompt
// as a short status under it, the files a subagent edited, and its output
// behind "Kết quả". A Localman request the AI sent shows as its own card
// (localman-result.tsx), and the Knowledge Base documents a kb tool answered
// with as source chips (kb-sources.tsx). What the AI remembered (kb_remember)
// shows as a chip under the whole card, outside the fold (kb-memory-chip.tsx).
import { useContext, useLayoutEffect, useRef, useState } from "react";
import type { Item } from "@achoo254/chat-proto/remote/remote";
import { useI18n } from "../../i18n/i18n.tsx";
import { MachineIcon } from "../machine-icons.tsx";
import { clockText, toolTimeoutMs, useNow } from "../transcript/run-time.ts";
import type { ToolRun } from "../transcript/tool-fold.ts";
import { useMachinesCopy } from "../use-machines-copy.ts";
import { approvalOutcome, toolIcon } from "./approval.tsx";
import { KbMemoryChips, runMemories } from "./kb-memory-chip.tsx";
import { isKbDocumentsTool, kbSources, KbSourceChips } from "./kb-sources.tsx";
import { isLocalmanSend, LocalmanResultCard, parseLocalmanResult } from "./localman-result.tsx";
import { PlainStepsContext, toolStep } from "./tool-step.ts";

interface ToolRunCardProps {
	runs: readonly ToolRun[];
	/** Items fetched in full, by id (long outputs). */
	full: ReadonlyMap<string, Item>;
	onFetchFull: (itemId: string) => Promise<void>;
	/** The turn is still going: a call without a result is running. */
	live: boolean;
}

export function ToolRunCard({ runs, full, onFetchFull, live }: ToolRunCardProps) {
	// The Chat app's AI panel: calls read as plain steps, folded under one line even when alone.
	const plain = useContext(PlainStepsContext);
	const t = useMachinesCopy();
	const running = live ? runs.find((r) => r.call !== null && r.result === null) : undefined;
	const rows = runs.map((run) => (
		<RunRow
			key={run.id}
			run={run}
			running={run === running}
			full={run.resultId === null ? null : (full.get(run.resultId) ?? null)}
			onFetchFull={onFetchFull}
			plain={plain}
		/>
	));
	// Once per card, outside the fold: seen without opening the steps.
	const memories = <KbMemoryChips memories={runMemories(runs, full)} t={t} />;
	if (runs.length === 1 && !plain) {
		return (
			<>
				<div className="mx-tools single">
					<ul>{rows}</ul>
				</div>
				{memories}
			</>
		);
	}
	// One icon per kind of tool: "☰ ☰" for two reads read as a glitch.
	const icons = [...new Set(runs.map((r) => (r.call === null ? "cpu" : toolIcon(r.call.kind))))].slice(0, 4);
	return (
		<>
			<details className="mx-tools">
				<summary>
					<span className="icons">
						{icons.map((icon) => (
							<MachineIcon key={icon} name={icon} small />
						))}
					</span>
					<span>
						{plain
							? running?.call
								? t.transcript.runningStep(toolStep(running.call.name, t.transcript.step))
								: t.transcript.ranSteps(runs.length)
							: running?.call
								? t.transcript.runningTool(running.call.name)
								: t.transcript.ranTools(runs.length)}
					</span>
					{running !== undefined && <span className="spin" aria-hidden="true" />}
				</summary>
				<ul>{rows}</ul>
			</details>
			{memories}
		</>
	);
}

interface RunRowProps {
	run: ToolRun;
	running: boolean;
	full: Item | null;
	onFetchFull: (itemId: string) => Promise<void>;
	plain: boolean;
}

function RunRow({ run, running, full, onFetchFull, plain }: RunRowProps) {
	const t = useMachinesCopy();
	const { locale } = useI18n();
	const now = useNow(running);
	const [busy, setBusy] = useState(false);
	const [expanded, setExpanded] = useState(false);
	const [clamped, setClamped] = useState(false);
	const command = useRef<HTMLSpanElement>(null);
	const name = run.call === null ? t.transcript.subagent : plain ? toolStep(run.call.name, t.transcript.step) : run.call.name;
	const summary = run.call?.summary || run.subagent?.description || "";
	const result = full?.body.case === "toolResult" ? full.body.value : run.result;
	const resultId = run.resultId;
	// "Xem thêm" only when the clamped command really hides lines.
	useLayoutEffect(() => {
		const el = command.current;
		if (el === null || expanded) return;
		const check = () => setClamped(el.scrollHeight > el.clientHeight + 1);
		check();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(check);
		observer.observe(el);
		return () => observer.disconnect();
	}, [summary, expanded]);
	const call = run.call;
	// Read from the output as it came; anything not recognised keeps the generic "Kết quả".
	const localman = call !== null && result !== null && result.ok && isLocalmanSend(call.name) ? parseLocalmanResult(call.input, result.output) : null;
	const sources = call !== null && result !== null && result.ok && isKbDocumentsTool(call.name) ? kbSources(result.output) : [];
	const output = localman === null && result !== null && (result.output !== "" || result.truncated) ? result : null;
	const showToggle = clamped || expanded;
	const edited = run.subagentFiles.length;
	const timeout = run.call === null ? undefined : toolTimeoutMs(run.call.input);
	const clock = running
		? [t.transcript.runningFor(clockText(now - run.at, t, locale)), ...(timeout === undefined ? [] : [t.transcript.toolTimeout(clockText(timeout, t, locale))])].join(" · ")
		: "";
	return (
		<li className="mx-run">
			<MachineIcon name={run.call === null ? "cpu" : toolIcon(run.call.kind)} small />
			<div className="mx-run-body">
				<span ref={command} className={expanded ? "mx-run-cmd" : "mx-run-cmd clamp"}>
					<b className="name">{name}</b>
					{summary !== "" && <span className="mono"> {summary}</span>}
				</span>
				{(showToggle || clock !== "" || run.approval !== null || run.call?.sensitive === true || output !== null || edited > 0) && (
					<div className="mx-run-sub">
						{showToggle && (
							<button type="button" className="mx-link" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
								{expanded ? t.transcript.less : t.transcript.more}
							</button>
						)}
						{clock !== "" && <span className="mx-run-clock">{clock}</span>}
						{run.approval !== null && <span className="mx-run-approval">{approvalOutcome(t, run.approval)}</span>}
						{edited > 0 && (
							<span className="mx-run-approval" title={run.subagentFiles.join("\n")}>
								<MachineIcon name="pencil" small />
								{t.transcript.subagentFiles(edited)}
							</span>
						)}
						{run.call?.sensitive === true && <span className="mx-tag danger">{t.approval.sensitive}</span>}
						{output !== null && (
							<details className="mx-run-out">
								<summary>
									<MachineIcon name="chevron-right" small />
									{t.transcript.output}
								</summary>
								{output.output !== "" && <pre className="mx-pre">{output.output}</pre>}
								{output.truncated && resultId !== null && (
									<button
										type="button"
										className="btn btn-sm"
										disabled={busy}
										onClick={() => {
											setBusy(true);
											onFetchFull(resultId)
												.catch(() => undefined)
												.finally(() => setBusy(false));
										}}
									>
										{busy ? t.transcript.loadingFull : t.transcript.showFull}
									</button>
								)}
							</details>
						)}
					</div>
				)}
				{localman !== null && <LocalmanResultCard result={localman} />}
				<KbSourceChips sources={sources} label={t.transcript.kbSources} />
			</div>
			<span className="mx-run-state">
				{running ? (
					<span className="spin" aria-label={t.transcript.runningTool(name)} role="img" />
				) : result === null ? null : result.ok ? (
					<span className="ok" role="img" aria-label={t.transcript.ok}>
						✓
					</span>
				) : (
					<span className="fail">{t.transcript.failed}</span>
				)}
			</span>
		</li>
	);
}
