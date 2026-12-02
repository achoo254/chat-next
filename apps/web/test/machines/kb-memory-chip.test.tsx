// The AI's memory in a session: what kb_remember wrote shows as a chip under
// the tool card, outside its fold, with «Xem» and «Hoàn tác» only for the
// Knowledge Base's links, which are this app's own /kb pages (an older
// session's link of the previous Knowledge Base opens its document here);
// the memory tools read as plain steps; and the approval card of
// kb_update_note shows the note like kb_save_note's.
import { create } from "@bufbuild/protobuf";
import { ApprovalItemSchema, ApprovalWriteSchema, PromptState, ToolKind, type ApprovalWrite, type ToolCallItem, type ToolResultItem } from "@achoo254/chat-proto/remote/remote";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { brand } from "../../src/brand.ts";
import { I18nProvider } from "../../src/i18n/i18n.tsx";
import { ApprovalCard, writeWords } from "../../src/machines/cards/approval.tsx";
import { kbMemory, runMemories } from "../../src/machines/cards/kb-memory-chip.tsx";
import { ToolRunCard } from "../../src/machines/cards/tool-run.tsx";
import { PlainStepsContext, toolStep } from "../../src/machines/cards/tool-step.ts";
import { enMachines } from "../../src/machines/copy-en.ts";
import { viMachines } from "../../src/machines/copy-vi.ts";
import { zhCNMachines } from "../../src/machines/copy-zh-CN.ts";
import type { ToolRun } from "../../src/machines/transcript/tool-fold.ts";

const ORIGIN = brand.kbOrigin;
const M1 = "0b9d6a62-3c1e-4f0a-9a4e-1f2d3c4b5a61";
const answer = (fields: Record<string, unknown> = {}) =>
	JSON.stringify({ remembered: true, action: "created", topic: "Deploy", memory_id: M1, url: `${ORIGIN}/kb/d/${M1}`, undo_url: `${ORIGIN}/kb/memory?undo=tok`, ...fields });

const run = (id: string, name: string, output: string, ok = true): ToolRun => ({
	id,
	at: Date.now(),
	call: { toolId: id, kind: ToolKind.MCP, name, summary: "", input: "{}", sensitive: false } as unknown as ToolCallItem,
	result: { toolId: id, ok, output, truncated: false } as unknown as ToolResultItem,
	subagent: null,
	resultId: `result:${id}`,
	approval: null,
	subagentFiles: [],
});

function card(runs: ToolRun[], plain = false) {
	return render(
		<I18nProvider>
			<PlainStepsContext value={plain}>
				<ToolRunCard runs={runs} full={new Map()} onFetchFull={() => Promise.resolve()} live={false} />
			</PlainStepsContext>
		</I18nProvider>,
	);
}

describe("reading kb_remember's answer", () => {
	it("reads a new memory and one added to a topic, bare or inside an MCP result", () => {
		expect(kbMemory(answer())).toEqual({
			appended: false,
			topic: "Deploy",
			url: { href: `/kb/d/${M1}`, inApp: true, documentId: M1 },
			undoUrl: { href: "/kb/memory?undo=tok", inApp: true, documentId: "" },
		});
		expect(kbMemory(JSON.stringify({ content: [{ type: "text", text: answer({ action: "appended" }) }] }))?.appended).toBe(true);
		expect(kbMemory(JSON.stringify({ structuredContent: JSON.parse(answer({ topic: " Hạ tầng " })) as unknown }))?.topic).toBe("Hạ tầng");
	});

	it("opens an older session's memory of the previous Knowledge Base here, without its expired undo link", () => {
		const legacy = brand.legacyKbOrigin;
		expect(kbMemory(answer({ url: `${legacy}/d/${M1.toUpperCase()}`, undo_url: `${legacy}/memory?undo=old` }))).toEqual({
			appended: false,
			topic: "Deploy",
			url: { href: `/kb/d/${M1}`, inApp: true, documentId: M1 },
			undoUrl: null,
		});
	});

	it("drops links of another origin or over http, and reads nothing from another answer", () => {
		expect(kbMemory(answer({ url: "https://evil.example/kb/d/m1", undo_url: `http://${new URL(ORIGIN).host}/kb/memory?undo=tok` }))).toEqual({
			appended: false,
			topic: "Deploy",
			url: null,
			undoUrl: null,
		});
		// This app's pages other than the Knowledge Base's are no memory link either.
		expect(kbMemory(answer({ url: `${ORIGIN}/settings/profile` }))?.url).toBeNull();
		expect(kbMemory(answer({ remembered: false }))).toBeNull();
		expect(kbMemory(answer({ topic: "" }))).toBeNull();
		expect(kbMemory("not json")).toBeNull();
	});

	it("takes only finished kb_remember calls that succeeded", () => {
		const runs = [run("a", "mcp__tunelo__kb_remember", answer()), run("b", "kb_remember", answer(), false), run("c", "mcp__tunelo__kb_search", answer())];
		expect(runMemories(runs, new Map()).map((m) => m.topic)).toEqual(["Deploy"]);
	});
});

describe("the memory chip", () => {
	it("shows under a single tool row, once, with «Xem» and «Hoàn tác» opening this app's Knowledge Base", () => {
		card([run("a", "mcp__tunelo__kb_remember", answer())]);
		const list = screen.getByRole("list", { name: "AI đã ghi nhớ" });
		expect(within(list).getByText("Đã ghi nhớ: Deploy")).toBeTruthy();
		const view = within(list).getByRole("link", { name: "Xem" });
		expect(view.getAttribute("href")).toBe(`/kb/d/${M1}`);
		expect(view.getAttribute("target")).toBeNull();
		expect(within(list).getByRole("link", { name: "Hoàn tác" }).getAttribute("href")).toBe("/kb/memory?undo=tok");
		expect(screen.getAllByRole("list", { name: "AI đã ghi nhớ" })).toHaveLength(1);
	});

	it("shows outside the folded steps of the AI panel, one chip per memory", () => {
		const { container } = card([run("a", "mcp__tunelo__kb_memory_index", "{}"), run("b", "mcp__tunelo__kb_remember", answer({ action: "appended", topic: "Hạ tầng" }))], true);
		const list = screen.getByRole("list", { name: "AI đã ghi nhớ" });
		expect(list.closest("details")).toBeNull();
		expect(container.querySelector("details.mx-tools")).not.toBeNull();
		expect(within(list).getByText("Đã ghi thêm vào: Hạ tầng")).toBeTruthy();
	});

	it("shows the topic without links of another origin", () => {
		card([run("a", "kb_remember", answer({ url: "https://evil.example/x", undo_url: "https://evil.example/u" }))]);
		const list = screen.getByRole("list", { name: "AI đã ghi nhớ" });
		expect(within(list).getByText("Đã ghi nhớ: Deploy")).toBeTruthy();
		expect(within(list).queryAllByRole("link")).toHaveLength(0);
	});

	it("shows nothing when the call failed", () => {
		card([run("a", "kb_remember", answer(), false)]);
		expect(screen.queryByRole("list", { name: "AI đã ghi nhớ" })).toBeNull();
	});
});

describe("memory tools as plain steps", () => {
	it("names them in every language", () => {
		expect(toolStep("mcp__tunelo__kb_remember", viMachines.transcript.step)).toBe("Ghi nhớ");
		expect(toolStep("kb_memory_index", viMachines.transcript.step)).toBe("Đọc trí nhớ");
		expect(toolStep("mcp__tunelo__kb_update_note", viMachines.transcript.step)).toBe("Sửa ghi chú");
		expect(toolStep("kb_remember", enMachines.transcript.step)).toBe("Remembering");
		expect(toolStep("kb_update_note", zhCNMachines.transcript.step)).toBe("编辑笔记");
		expect(viMachines.transcript.runningStep(toolStep("kb_remember", viMachines.transcript.step))).toBe("Đang ghi nhớ");
	});
});

describe("the approval card of a note kb_update_note changes", () => {
	const update = (fields: Partial<Omit<ApprovalWrite, "$typeName">> = {}): ApprovalWrite =>
		create(ApprovalWriteSchema, { tool: "kb_update_note", title: "", visibility: "private", text: "Thêm bước", textLength: 9, ...fields });

	it("says which note changes and how, in every language", () => {
		expect(writeWords(viMachines, update(), "", JSON.stringify({ id: "n1", mode: "append", markdown: "Thêm bước" })).summary).toBe("Sửa ghi chú riêng tư: thêm vào cuối");
		expect(writeWords(viMachines, update({ title: "Deploy" }), "", JSON.stringify({ mode: "replace" })).summary).toBe("Sửa ghi chú riêng tư «Deploy»: viết lại toàn bộ");
		expect(writeWords(enMachines, update(), "", JSON.stringify({ mode: "append" })).summary).toBe("Edit your private note: add to the end");
		expect(writeWords(zhCNMachines, update({ title: "Deploy" }), "", "{}").summary).toBe("编辑私人笔记「Deploy」");
		// An older machine that describes nothing keeps its own line.
		expect(writeWords(viMachines, create(ApprovalWriteSchema, { tool: "kb_update_note" }), "").summary).toBeNull();
	});

	it("shows the new title when there is one, who reads it and the start of the text, no Space", () => {
		render(
			<I18nProvider>
				<ApprovalCard
					approval={create(ApprovalItemSchema, {
						toolId: "t",
						kind: ToolKind.MCP,
						name: "mcp__tunelo__kb_update_note",
						input: JSON.stringify({ id: "n1", mode: "append" }),
						summary: "Add to your private note",
						reason: "It acts as you",
						state: PromptState.PENDING,
						write: update({ title: "Deploy mới", textLength: 900 }),
					})}
					ai="Claude"
					sessionAllow={false}
					onDecide={async () => undefined}
				/>
			</I18nProvider>,
		);
		expect(screen.getByText("Sửa ghi chú riêng tư «Deploy mới»: thêm vào cuối")).toBeTruthy();
		expect(screen.getByText("Deploy mới")).toBeTruthy();
		expect(screen.getByText("Riêng tư — chỉ bạn đọc được")).toBeTruthy();
		expect(screen.getByText("Thêm bước… (900 ký tự)")).toBeTruthy();
		expect(screen.queryByText("Space")).toBeNull();
		expect(screen.queryByText("Add to your private note")).toBeNull();
	});
});
