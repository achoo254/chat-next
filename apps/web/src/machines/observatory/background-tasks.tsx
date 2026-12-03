// "Tác vụ chạy nền": the box under the detail, beside the Live Map's scene,
// that lists the shells Claude Code moved to the background in this session
// (background-tasks-model.ts): each with its status, its command (what the
// privacy filter kept; nothing with "Ẩn chi tiết"), how long it has run or
// ran, and its exit code once told. A row opens the call's detail.
import { backgroundTasksOf, type BackgroundTask } from "./background-tasks-model.ts";
import { callLabel, clock, duration } from "./drill-format.ts";
import type { LiveMapEvent } from "./live-map-types.ts";
import { useObservatoryCopy, type ObservatoryCopy } from "./observatory-copy.ts";

/** Rows shown; older ones are counted. */
const SHOWN = 6;

const TONE = { run: "run", ok: "ok", err: "err", stopped: "err", unknown: "" } as const;

function took(c: ObservatoryCopy, task: BackgroundTask, now: number): string {
	if (task.status === "run") return duration(c, Math.max(0, now - task.startedAt));
	return task.endedAt === null ? "–" : duration(c, Math.max(0, task.endedAt - task.startedAt));
}

export interface BackgroundTasksProps {
	readonly log: readonly LiveMapEvent[];
	/** Machine ms. */
	readonly now: number;
	readonly hide: boolean;
	/** The picked event, marked in the list. */
	readonly picked: string | null;
	readonly onEvent: (eventId: string) => void;
}

export function BackgroundTasks({ log, now, hide, picked, onEvent }: BackgroundTasksProps) {
	const c = useObservatoryCopy();
	const t = c.side.background;
	const tasks = backgroundTasksOf(log, now);
	const running = tasks.filter((x) => x.status === "run").length;
	return (
		<div className="lm-box" data-id="observe-background">
			<h2>
				<span>{t.title}</span>
				<span data-id="observe-background-count">{t.running(running)}</span>
			</h2>
			{tasks.length === 0 ? (
				<p className="lm-bg-none">{t.none}</p>
			) : (
				<ul className="lm-bg">
					{tasks.slice(0, SHOWN).map((task) => {
						const status = task.exitCode !== null && task.status !== "run" ? `${t.status[task.status]} · ${t.exit(task.exitCode)}` : t.status[task.status];
						return (
							<li key={task.eventId}>
								<button
									type="button"
									className="lm-bg-row"
									aria-pressed={picked === task.eventId}
									data-id="observe-background-task"
									data-status={task.status}
									title={clock(c, task.startedAt)}
									onClick={() => onEvent(task.eventId)}
								>
									<i className={`lm-bg-dot ${TONE[task.status]}`} aria-hidden="true" />
									<span className="lm-bg-what">{callLabel(task.toolName, task.mcpServer, task.target, hide, c.detail.kinds.tool)}</span>
									<span className={`lm-bg-state ${TONE[task.status]}`}>{status}</span>
									<span className="lm-bg-time">{took(c, task, now)}</span>
								</button>
							</li>
						);
					})}
					{tasks.length > SHOWN && <li className="lm-bg-more">{t.more(tasks.length - SHOWN)}</li>}
				</ul>
			)}
		</div>
	);
}
