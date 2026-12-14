// The approval card of the memory check (kb_memory_apply): the machine lists every change of the batch as JSON in
// `text`; the card says how many in the device's language and shows each with its topic, the lines before (dated),
// what stays after, why and the lines it cites. A batch is never allowed for the session.
import { create } from "@bufbuild/protobuf";
import { ApprovalItemSchema, ApprovalWriteSchema, PromptState, ToolKind } from "@achoo254/chat-proto/remote/remote";
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { I18nProvider } from "../../src/i18n/i18n.tsx";
import { ApprovalCard, memoryCheck, writeWords } from "../../src/machines/cards/approval.tsx";
import { enMachines } from "../../src/machines/copy-en.ts";
import { viMachines } from "../../src/machines/copy-vi.ts";
import { zhCNMachines } from "../../src/machines/copy-zh-CN.ts";

const CHANGES = {
	changes: [
		{
			kind: "remove_line",
			topic: "Máy tính",
			lines: [{ line: 1, text: "- 2026-01-05: Dùng MacBook Pro M1." }],
			after: "",
			sourceTopic: "",
			reason: "trùng",
			evidence: [{ topic: "Máy tính", line: 2, text: "- 2026-03-10: Dùng MacBook Pro M1." }],
		},
		{
			kind: "rewrite_line",
			topic: "Thói quen",
			lines: [{ line: 3, text: "- 2026-04-01: Commit theo conventional commits." }],
			after: "Từng commit theo conventional commits, đã bỏ.",
			sourceTopic: "",
			reason: "mâu thuẫn với mục sau",
			evidence: [{ topic: "Thói quen", line: 4, text: "- 2026-05-01: Không dùng conventional commits nữa." }],
		},
		{ kind: "merge_topics", topic: "Máy tính", lines: [], after: "", sourceTopic: "Máy móc", reason: "cùng chủ đề", evidence: [] },
	],
};

const write = (text: string) => create(ApprovalWriteSchema, { tool: "kb_memory_apply", visibility: "private", text, textLength: text.length });

describe("the approval card of a memory check", () => {
	it("counts the changes in every language, and keeps the machine's line when it lists none", () => {
		const w = write(JSON.stringify(CHANGES));
		expect(writeWords(viMachines, w, "").summary).toBe("Sửa trí nhớ của bạn: 3 thay đổi, áp dụng cùng lúc (hoàn tác cả lô được trong 24 giờ)");
		expect(writeWords(enMachines, w, "").summary).toBe("Change your memory: 3 changes, applied together (the whole batch can be undone for 24 hours)");
		expect(writeWords(zhCNMachines, w, "").summary).toBe("修改你的记忆：3 项更改，一起应用（整批可在 24 小时内撤销）");
		expect(writeWords(viMachines, w, "").reason).toContain("tunelo hỏi bạn mỗi lần");
		expect(writeWords(viMachines, write("not json"), "").summary).toBeNull();
		expect(memoryCheck(write(JSON.stringify({ changes: [] })))).toBeNull();
	});

	it("lists every change with its topic, the dated lines before, what stays after, why and its evidence; never for the session", () => {
		render(
			<I18nProvider>
				<ApprovalCard
					approval={create(ApprovalItemSchema, {
						toolId: "t",
						kind: ToolKind.MCP,
						name: "mcp__tunelo__kb_memory_apply",
						input: "{}",
						summary: "Change your AI memory (3 changes)",
						reason: "It changes your Knowledge Base",
						state: PromptState.PENDING,
						write: write(JSON.stringify(CHANGES)),
					})}
					ai="Claude"
					sessionAllow
					onDecide={async () => undefined}
				/>
			</I18nProvider>,
		);
		const items = screen.getAllByRole("listitem");
		expect(items).toHaveLength(3);
		const [remove, rewrite, merge] = items;
		if (!remove || !rewrite || !merge) throw new Error("missing items");
		expect(within(remove).getByText("Bỏ dòng")).toBeTruthy();
		expect(within(remove).getByText("Chủ đề: «Máy tính»")).toBeTruthy();
		expect(within(remove).getByText("dòng 1: - 2026-01-05: Dùng MacBook Pro M1.")).toBeTruthy();
		expect(within(remove).getByText("(bỏ)")).toBeTruthy();
		expect(within(remove).getByText("trùng")).toBeTruthy();
		expect(within(remove).getByText("«Máy tính» dòng 2: - 2026-03-10: Dùng MacBook Pro M1.")).toBeTruthy();
		expect(within(rewrite).getByText("Từng commit theo conventional commits, đã bỏ.")).toBeTruthy();
		expect(within(merge).getByText("Chuyển các dòng của «Máy móc» vào «Máy tính», rồi bỏ «Máy móc» vào thùng rác")).toBeTruthy();
		expect(screen.getByRole("button", { name: /^Cho phép$|1Cho phép$/ })).toBeTruthy();
		expect(screen.queryByRole("button", { name: /Cho phép trong phiên này/ })).toBeNull();
	});
	it("shows a long fact whole, and names a kind it does not know as it came without breaking", () => {
		const after = `Dùng Mac mini M4 ${"rất ".repeat(490)}ổn.`;
		const odd = { changes: [{ ...CHANGES.changes[1], after }, { ...CHANGES.changes[0], kind: "__proto__" }, { ...CHANGES.changes[0], kind: "toString" }] };
		render(
			<I18nProvider>
				<ApprovalCard
					approval={create(ApprovalItemSchema, {
						toolId: "t",
						kind: ToolKind.MCP,
						name: "mcp__tunelo__kb_memory_apply",
						input: "{}",
						summary: "Change your AI memory (3 changes)",
						reason: "It changes your Knowledge Base",
						state: PromptState.PENDING,
						write: write(JSON.stringify(odd)),
					})}
					ai="Claude"
					sessionAllow={false}
					onDecide={async () => undefined}
				/>
			</I18nProvider>,
		);
		const items = screen.getAllByRole("listitem");
		expect(items).toHaveLength(3);
		const [long, proto, inherited] = items;
		if (!long || !proto || !inherited) throw new Error("missing items");
		expect(after.length).toBeGreaterThan(1900);
		expect(within(long).getByText(after)).toBeTruthy();
		expect(within(proto).getByText("__proto__")).toBeTruthy();
		expect(within(inherited).getByText("toString")).toBeTruthy();
	});
	it("names a topic's new scope: a machine, a repository, or everywhere, with no line before or after", () => {
		const scoped = (scope: { repo: string; machine: string }) => ({ kind: "set_scope", topic: "Xcode trên Mac", lines: [], after: "", sourceTopic: "", scope, reason: "chỉ đúng cho máy Mac", evidence: [] });
		render(
			<I18nProvider>
				<ApprovalCard
					approval={create(ApprovalItemSchema, {
						toolId: "t",
						kind: ToolKind.MCP,
						name: "mcp__tunelo__kb_memory_apply",
						input: "{}",
						summary: "Change your AI memory (3 changes)",
						reason: "It changes your Knowledge Base",
						state: PromptState.PENDING,
						write: write(JSON.stringify({ changes: [scoped({ repo: "", machine: "mac-mini" }), scoped({ repo: "github.com/a/b", machine: "" }), scoped({ repo: "", machine: "" })] })),
					})}
					ai="Claude"
					sessionAllow={false}
					onDecide={async () => undefined}
				/>
			</I18nProvider>,
		);
		const [machine, repo, everywhere] = screen.getAllByRole("listitem");
		if (!machine || !repo || !everywhere) throw new Error("missing items");
		expect(within(machine).getByText("Đổi phạm vi")).toBeTruthy();
		expect(within(machine).getByText("Phạm vi mới")).toBeTruthy();
		expect(within(machine).getByText("Máy mac-mini")).toBeTruthy();
		expect(within(machine).queryByText("Sau")).toBeNull();
		expect(within(repo).getByText("Repo github.com/a/b")).toBeTruthy();
		expect(within(everywhere).getByText("Chung (mọi nơi)")).toBeTruthy();
	});
});
