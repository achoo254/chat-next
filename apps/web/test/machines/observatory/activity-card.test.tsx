// The activity card as the person reads it: its status, kind line and the
// call in large type, Runtime and the p95 history with their own labels, the
// indeterminate bar while a call runs (no percentage), the output pending
// while it runs, the description and last output line asked by id once it
// ended (and not asked at all with "Ẩn chi tiết", the reason said instead),
// "content off" for a project that stores none, MCP names hidden with "Ẩn chi
// tiết", a status for screen readers that changes only with the subject, the
// journey (modules as chips that open them, the model as a stop) and "Xem chi
// tiết".
import { create } from "@bufbuild/protobuf";
import { ObservatoryContentResultSchema, ObservatoryContentState } from "@achoo254/chat-proto/remote/remote";
import { act, cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { I18nProvider } from "../../../src/i18n/i18n.tsx";
import { viMachines } from "../../../src/machines/copy-vi.ts";
import { activityCardOf } from "../../../src/machines/observatory/activity-card-model.ts";
import { ActivityCard } from "../../../src/machines/observatory/activity-card.tsx";
import type { LiveMapState } from "../../../src/machines/observatory/live-map-state.ts";
import { OBSERVATORY_COPY } from "../../../src/machines/observatory/observatory-copy.ts";
import { placeNames } from "../../../src/machines/observatory/place-names.ts";
import { played } from "../../observatory/render-fixtures.ts";
import { FakeLink } from "./fake-observatory-link.ts";
import { api, lifecycle, prompt, T0, tool } from "./live-map-fixtures.ts";

const c = OBSERVATORY_COPY.vi;
const names = placeNames(viMachines.observe);

function show(state: LiveMapState, now: number, { hide = false, fake = null as FakeLink | null } = {}) {
	const onDetail = vi.fn();
	const onPlace = vi.fn();
	const source = fake === null ? null : { link: fake.link, sessionId: "s1", online: true };
	const view = render(
		<I18nProvider>
			<ActivityCard card={activityCardOf(state, now)} names={names} hide={hide} source={source} onDetail={onDetail} onPlace={onPlace} />
		</I18nProvider>,
	);
	const text = (id: string): string => view.container.querySelector(`[data-id=${id}]`)?.textContent ?? "";
	return { ...view, onDetail, onPlace, text };
}

const flush = async (): Promise<void> => {
	await act(async () => {
		for (let i = 0; i < 4; i++) await Promise.resolve();
	});
};

const bash = (ms: number, end?: { ok: boolean; took: number }) =>
	tool("b1", ms, { toolName: "Bash", target: "pnpm", station: "TESTING", ...(end === undefined ? {} : { success: end.ok, durationMs: end.took }) });

describe("the activity card", () => {
	it("while a call runs: running, the call large, its runtime, an indeterminate bar, the output still pending", () => {
		const { text, container } = show(played([prompt(1, 0), bash(10)]).state, T0 + 2_010);
		expect(container.querySelector("[data-id=observe-card]")?.getAttribute("data-status")).toBe("run");
		expect(text("observe-card-status")).toBe(c.card.status.run);
		expect(text("observe-card-kind")).toBe(`${c.card.running} · ${names.testing}`);
		expect(text("observe-card-what")).toBe("Bash pnpm");
		expect(text("observe-card-runtime")).toBe("2 s");
		expect(text("observe-card-history")).toBe(c.side.none);
		expect(text("observe-card-calls")).toBe("1");
		const bar = container.querySelector("[data-id=observe-card-bar]");
		expect(bar?.getAttribute("role")).toBe("progressbar");
		expect(bar?.hasAttribute("aria-valuenow")).toBe(false);
		expect(text("observe-card-output")).toBe(`${c.card.output}: ${c.card.outputPending}`);
	});

	it("keeps Runtime and the p95 history apart, and says when the run is longer than that p95", () => {
		const { text } = show(played([prompt(1, 0), tool("a", 10, { station: "TESTING", success: true, durationMs: 1_000 }), bash(2_000)]).state, T0 + 6_000);
		expect(text("observe-card-runtime")).toBe("4 s");
		expect(text("observe-card-history")).toBe(`1 s ${c.card.historyCount(1)}`);
		expect(text("observe-card-calls")).toBe("2");
		expect(text("observe-card-over")).toBe(c.card.overP95);
	});

	it("once the call ended asks its content by id and shows the description and the output's last line", async () => {
		const fake = new FakeLink();
		const { text } = show(played([prompt(1, 0), bash(10, { ok: false, took: 4_500 })]).state, T0 + 4_600, { fake });
		expect(fake.sent).toEqual([{ case: "observatoryContent", value: { sessionId: "s1", eventId: "tool:b1" } }]);
		act(() =>
			fake.answer({
				case: "observatoryContentResult",
				value: create(ObservatoryContentResultSchema, { eventId: "tool:b1", state: ObservatoryContentState.STORED, text: JSON.stringify({ input: JSON.stringify({ description: "Chạy test Live Map" }), output: "FAIL a.test.ts\n1 failed, 41 passed" }) }),
			}),
		);
		await flush();
		expect(text("observe-card-status")).toBe(c.card.status.err);
		expect(text("observe-card-desc")).toBe("Chạy test Live Map");
		expect(text("observe-card-output")).toBe(`${c.card.output}: 1 failed, 41 passed`);
	});

	it("says the project stores no content when it is off", async () => {
		const fake = new FakeLink();
		const { text } = show(played([prompt(1, 0), bash(10, { ok: true, took: 100 })]).state, T0 + 200, { fake });
		act(() => fake.answer({ case: "observatoryContentResult", value: create(ObservatoryContentResultSchema, { eventId: "tool:b1", state: ObservatoryContentState.OFF }) }));
		await flush();
		expect(text("observe-card-output")).toBe(`${c.card.output}: ${c.card.outputOff}`);
	});

	it("with 'Ẩn chi tiết' asks no content and hides the target", () => {
		const fake = new FakeLink();
		const { text } = show(played([prompt(1, 0), bash(10, { ok: true, took: 100 })]).state, T0 + 200, { fake, hide: true });
		expect(fake.sent).toEqual([]);
		expect(text("observe-card-what")).toBe("Bash");
		expect(text("observe-card-output")).toBe(`${c.card.output}: ${c.card.outputHidden}`);
	});

	it("waiting for permission, thinking and idle each say so", () => {
		const wait = show(played([prompt(1, 0), lifecycle("permission_request", "q", 10, { label: "Bash" })]).state, T0 + 3_010);
		expect(wait.text("observe-card-status")).toBe(c.card.status.wait);
		expect(wait.text("observe-card-what")).toBe("Bash");
		wait.unmount();
		const think = show(played([prompt(1, 0)]).state, T0 + 500);
		expect(think.text("observe-card-status")).toBe(c.card.status.think);
		expect(think.container.querySelector("[data-id=observe-card-bar]")).not.toBeNull();
		think.unmount();
		const idle = show(played([prompt(1, 0), bash(10, { ok: true, took: 100 }), lifecycle("stop", "s", 200)]).state, T0 + 60_000);
		expect(idle.text("observe-card-status")).toBe(c.card.status.idle);
		expect(idle.text("observe-card-desc")).toBe(c.card.lastJob("Bash pnpm", true, "100 ms"));
	});

	it("with Ẩn chi tiết, never shows an MCP tool's name: running, done and as the idle card's last job", () => {
		const mcp = (end?: { ok: boolean; took: number }) =>
			tool("m1", 10, { toolName: "mcp__acme-crm__lookup_customer", mcpServer: "acme-crm", target: "acme-crm › lookup_customer", station: "MCP", ...(end === undefined ? {} : { success: end.ok, durationMs: end.took }) });
		const running = show(played([prompt(1, 0), mcp()]).state, T0 + 1_010, { hide: true });
		expect(running.text("observe-card-what")).toBe(c.detail.kinds.tool);
		expect(running.container.textContent).not.toContain("acme-crm");
		running.unmount();
		const idle = show(played([prompt(1, 0), mcp({ ok: true, took: 100 }), lifecycle("stop", "s", 200)]).state, T0 + 60_000, { hide: true });
		expect(idle.text("observe-card-desc")).toBe(c.card.lastJob(c.detail.kinds.tool, true, "100 ms"));
		expect(idle.container.textContent).not.toContain("acme-crm");
		idle.unmount();
		// Shown, the MCP tool reads `server › tool`, once; a built-in tool keeps its own name when hidden.
		const shown = show(played([prompt(1, 0), mcp()]).state, T0 + 1_010);
		expect(shown.text("observe-card-what")).toBe("acme-crm › lookup_customer");
		shown.unmount();
		expect(show(played([prompt(1, 0), bash(10)]).state, T0 + 1_010, { hide: true }).text("observe-card-what")).toBe("Bash");
	});

	it("keeps every row in place whatever it shows, so the card does not jump: description, bar, output, details button", () => {
		const rows = (state: LiveMapState, now: number): string[] => {
			const { container, unmount } = show(state, now);
			const card = container.querySelector("[data-id=observe-card]");
			// The row each child is (its first class); a modifier such as an idle bar's `is-off` keeps the row.
			const rowOf = (el: Element): string => el.className.split(" ")[0] ?? "";
			const out = [...(card?.children ?? [])].flatMap((el) => [rowOf(el), ...(rowOf(el) === "lm-card-main" ? [...el.children].map(rowOf) : [])]);
			unmount();
			return out;
		};
		const idle = rows(played([]).state, T0);
		expect(idle).toEqual(rows(played([prompt(1, 0), bash(10)]).state, T0 + 2_010));
		expect(idle).toEqual(rows(played([prompt(1, 0), api("a", 5)]).state, T0 + 100));
		expect(idle).toEqual(["sr-only", "lm-card-main", "lm-card-k", "lm-card-what", "lm-card-desc", "lm-bar", "lm-card-out", "lm-card-stats", "lm-card-trail"]);
	});

	it("lists the whole journey as chips (no step cut with … when they fit), its label once", () => {
		const reads = Array.from({ length: 6 }, (_, i) => [tool(`f${i}`, 10 + i * 100, { success: true, durationMs: 5 }), tool(`b${i}`, 60 + i * 100, { toolName: "Bash", station: "SANDBOX", success: true, durationMs: 5 })]).flat();
		const { container } = show(played([prompt(1, 0), ...reads]).state, T0 + 5_000);
		const journey = container.querySelector("[data-id=observe-card-journey]");
		expect(journey?.querySelectorAll(".lm-trail-step")).toHaveLength(12);
		expect(journey?.textContent).not.toContain("…");
		expect(container.querySelector(".lm-card-journey-label")?.textContent).toBe(c.card.journey);
	});

	it("names a subagent of an unknown type from the copy, and says its status to screen readers only when the subject changes", () => {
		const sub = played([prompt(1, 0), tool("x1", 10, { toolName: "Bash", station: "SANDBOX", agentId: "agent-1" })]);
		const { text, container, rerender } = show(sub.state, T0 + 1_000);
		expect(text("observe-card-kind")).toContain(c.card.subagentUnknown);
		const card = container.querySelector("[data-id=observe-card]");
		expect(card?.hasAttribute("aria-live")).toBe(false);
		const live = container.querySelector("[data-id=observe-card-live]");
		expect(live?.getAttribute("role")).toBe("status");
		const spoken = live?.textContent;
		// The runtime ticks; the spoken status does not.
		rerender(
			<I18nProvider>
				<ActivityCard card={activityCardOf(sub.state, T0 + 5_000)} names={names} hide={false} source={null} onDetail={() => undefined} onPlace={() => undefined} />
			</I18nProvider>,
		);
		expect(text("observe-card-runtime")).toBe("5 s");
		expect(container.querySelector("[data-id=observe-card-live]")?.textContent).toBe(spoken);
		expect(spoken).not.toContain("5 s");
	});

	it("says Claude waits for your answer while it asks you", () => {
		const { text, container } = show(played([prompt(1, 0), tool("q", 10, { toolName: "AskUserQuestion", station: "USER" })]).state, T0 + 2_010);
		expect(container.querySelector("[data-id=observe-card]")?.getAttribute("data-status")).toBe("wait");
		expect(text("observe-card-kind")).toBe(c.card.askKind);
		expect(text("observe-card-what")).toBe(c.card.askWhat);
		expect(text("observe-card-runtime")).toBe("2 s");
		expect(text("observe-card-journey")).toContain(c.card.journeyWaiting);
	});

	it("shows the journey, the model as a stop and each module as a chip that opens it, and opens the event's detail", async () => {
		const { text, container, onDetail, onPlace } = show(played([prompt(1, 0), tool("r", 5, { success: true, durationMs: 1 }), bash(10)]).state, T0 + 100);
		expect(container.querySelector(".lm-trail-pause[data-place=core]")).not.toBeNull();
		expect(text("observe-card-journey")).toContain(names.files);
		expect(text("observe-card-journey")).toContain(c.card.journeyFiles(1, 0));
		expect(text("observe-card-journey")).toContain(names.testing);
		await userEvent.click(container.querySelector(".lm-trail-step[data-place=files]") as HTMLElement);
		expect(onPlace).toHaveBeenCalledWith("files");
		await userEvent.click(screen.getByRole("button", { name: c.card.more }));
		expect(onDetail).toHaveBeenCalledWith("tool:b1");
	});

	it("leaves MCP servers and targets off the chips under \"Ẩn chi tiết\"", () => {
		const state = played([prompt(1, 0), tool("m", 5, { toolName: "mcp__hanhtrinh__x", mcpServer: "hanhtrinh", station: "MCP", success: true, durationMs: 1 })]).state;
		expect(show(state, T0 + 100).text("observe-card-journey")).toContain("hanhtrinh");
		cleanup();
		expect(show(state, T0 + 100, { hide: true }).text("observe-card-journey")).not.toContain("hanhtrinh");
	});
});
