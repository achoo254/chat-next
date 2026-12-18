// The session's background tasks: every shell call moved to the background
// (station flag 64), running until its shell_finished (flag = exit code 0,
// label "killed" or "stopped" = stopped, no flag = unknown) or STALE_MS without one;
// calls that failed or never ran are left out; running ones come first.
// The box lists them with status, command and time, hides the command with
// "Ẩn chi tiết", and a row opens the call's detail.
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../src/i18n/i18n.tsx";
import { BackgroundTasks } from "../../../src/machines/observatory/background-tasks.tsx";
import { backgroundTasksOf } from "../../../src/machines/observatory/background-tasks-model.ts";
import { STALE_MS } from "../../../src/machines/observatory/pipeline-model.ts";
import { lifecycle, prompt, T0, tool } from "./live-map-fixtures.ts";

const shell = (use: string, ms: number, target: string, over: { success?: boolean; flags?: number } = {}) =>
	tool(use, ms, { toolName: "Bash", station: "SANDBOX", target, stationFlags: over.flags ?? 64, success: over.success ?? true, durationMs: 50 });
const ended = (use: string, ms: number, over: { flag?: boolean; number?: number; label?: string } = {}) =>
	lifecycle("shell_finished", `f-${use}`, ms, { toolUseId: use, label: "completed", ...over });

describe("the background tasks of a session", () => {
	it("lists only the shells moved to the background, running first then the newest, each with how it ended", () => {
		const log = [
			prompt(1, 0),
			shell("plain", 10, "ls", { flags: 0 }),
			shell("a", 100, "pnpm"),
			shell("b", 200, "gh"),
			shell("c", 300, "bash"),
			shell("d", 400, "sleep"),
			shell("e", 500, "make"),
			shell("s", 50, "tail"),
			ended("a", 9_000, { flag: true, number: 0 }),
			ended("b", 9_100, { flag: false, number: 1, label: "failed" }),
			ended("c", 9_200, { flag: false, label: "killed" }),
			ended("d", 9_300),
			ended("s", 9_400, { label: "stopped" }),
		];
		const tasks = backgroundTasksOf(log, T0 + 10_000);
		expect(tasks.map((t) => [t.target, t.status, t.exitCode])).toEqual([
			["make", "run", null],
			["sleep", "unknown", null],
			["bash", "stopped", null],
			["gh", "err", 1],
			["pnpm", "ok", 0],
			["tail", "stopped", null],
		]);
		expect(tasks.find((t) => t.target === "pnpm")).toMatchObject({ startedAt: T0 + 100, endedAt: T0 + 9_000, eventId: "tool:a" });
	});

	it("lists a Monitor watch too: its stream's end, which tells no exit code, reads done; its expiry reads stopped", () => {
		const watch = (use: string, ms: number) => tool(use, ms, { toolName: "Monitor", station: "SANDBOX", target: "gh", stationFlags: 64, success: true, durationMs: 5 });
		const log = [watch("m1", 100), watch("m2", 200), watch("m3", 300), ended("m1", 9_000), ended("m2", 9_100, { flag: false, label: "stopped" })];
		expect(backgroundTasksOf(log, T0 + 10_000).map((t) => [t.eventId, t.status])).toEqual([
			["tool:m3", "run"],
			["tool:m2", "stopped"],
			["tool:m1", "ok"],
		]);
	});

	it("leaves out a call that failed or never ran, and reads one with no end after STALE_MS as unknown", () => {
		const log = [shell("x", 0, "a", { success: false }), shell("y", 10, "b"), lifecycle("permission_denied", "deny", 20, { toolUseId: "y" }), shell("z", 30, "c")];
		expect(backgroundTasksOf(log, T0 + 1_000).map((t) => t.target)).toEqual(["c"]);
		expect(backgroundTasksOf(log, T0 + 30 + STALE_MS)[0]?.status).toBe("unknown");
		expect(backgroundTasksOf(log, T0 + 29 + STALE_MS)[0]?.status).toBe("run");
	});
});

describe("the background tasks box", () => {
	const log = [prompt(1, 0), shell("a", 1_000, "pnpm"), shell("b", 2_000, "gh"), ended("b", 5_000, { flag: false, number: 2, label: "failed" })];

	it("shows each task with its status, command and time, and opens its detail", async () => {
		const onEvent = vi.fn();
		render(
			<I18nProvider>
				<BackgroundTasks log={log} now={T0 + 61_000} hide={false} picked="tool:b" onEvent={onEvent} />
			</I18nProvider>,
		);
		expect(screen.getByText("Tác vụ chạy nền")).toBeTruthy();
		expect(screen.getByText("1 đang chạy")).toBeTruthy();
		const rows = screen.getAllByRole("button");
		expect(rows.map((r) => r.textContent)).toEqual(["Bash pnpmđang chạy1:00", "Bash ghlỗi · mã 23 s"]);
		expect(rows[1]?.getAttribute("aria-pressed")).toBe("true");
		await userEvent.click(rows[0] as HTMLElement);
		expect(onEvent).toHaveBeenCalledWith("tool:a");
	});

	it("hides the commands with hidden details, and says when nothing ran in the background", () => {
		const { rerender } = render(
			<I18nProvider>
				<BackgroundTasks log={log} now={T0 + 61_000} hide picked={null} onEvent={() => undefined} />
			</I18nProvider>,
		);
		expect(screen.getAllByRole("button").map((r) => r.querySelector(".lm-bg-what")?.textContent)).toEqual(["Bash", "Bash"]);
		rerender(
			<I18nProvider>
				<BackgroundTasks log={[prompt(1, 0)]} now={T0} hide={false} picked={null} onEvent={() => undefined} />
			</I18nProvider>,
		);
		expect(screen.getByText("Phiên chưa chạy lệnh nào ở chế độ nền.")).toBeTruthy();
		expect(screen.queryAllByRole("button")).toHaveLength(0);
	});
});
