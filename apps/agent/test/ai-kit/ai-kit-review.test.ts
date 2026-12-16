// The AI kit's review on a machine: each check that fails rejects the
// proposal with a reason; when all pass, the machine's AI proposes from what
// changed and Jev decides from its summary alone (approve, reject, or wait for
// the owner); without the AI or a Jev key nothing is decided.
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { describe, expect, test } from "vitest";
import { checkProposal, codeValidate, type KitReviewDeps, reviewProposals, reviewRoot } from "../../src/ai-kit/ai-kit-review.ts";
import type { ClaudePluginCli } from "../../src/ai-kit/claude-plugin-cli.ts";
import type { KitProposal, KitTool } from "../../src/ai-kit/kit-client.ts";
import { runProgram } from "../../src/ai-kit/kit-run.ts";

type WireFile = { path: string; content: string; encoding?: string; executable?: boolean };

const json = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
const fail = (text: string): CallToolResult => ({ isError: true, content: [{ type: "text", text }] });

const manifest = (name: string): WireFile => ({ path: ".claude-plugin/plugin.json", content: JSON.stringify({ name, description: "A sample plugin" }) });
const skill = (body = "Run the sample steps."): WireFile => ({ path: "skills/sample/SKILL.md", content: `---\nname: sample\ndescription: Does the sample task\n---\n${body}\n` });

function wireProposal(id: number, files: WireFile[], extra: { name?: string; base?: string } = {}) {
	const name = extra.name ?? "sample-kit";
	return { version: { id, name, base_version: extra.base ?? "", bump: "patch", summary: "Adds a sample step", status: "proposed" }, scope: "global", repo: "", files };
}

/** The Knowledge Base as the review calls it: a queue, base versions by name@version, and the outcomes kept. */
function fakeKit(queue: unknown[], bases: Record<string, WireFile[]> = {}) {
	const calls: { tool: KitTool; args: Record<string, unknown> }[] = [];
	const puts: Record<string, unknown>[] = [];
	const putErrors: string[] = [];
	return {
		calls,
		puts,
		putErrors,
		call: async (tool: KitTool, args: Record<string, unknown>): Promise<CallToolResult> => {
			calls.push({ tool, args });
			if (tool === "kit_review_queue") return json({ proposals: queue });
			if (tool === "kit_get") {
				const files = bases[`${String(args.name)}@${String(args.version)}`];
				return files ? json({ version: {}, scope: "global", repo: "", files }) : fail("kb_not_found: no such version");
			}
			if (tool === "kit_review_put") {
				const error = putErrors.shift();
				if (error !== undefined) return fail(error);
				puts.push(args);
				return json({ version: {} });
			}
			return fail("unexpected tool");
		},
	};
}

/** A Jev answering with these probabilities (publish, do not publish), keeping the bodies it got. */
function jevOf(probabilities: [number, number], confidence = 0.9) {
	const bodies: string[] = [];
	const fetch = (async (_url: string, init: { body: string }) => {
		bodies.push(init.body);
		const answer = { choice: probabilities[0] >= probabilities[1] ? "o1" : "o2", probabilities: { o1: probabilities[0], o2: probabilities[1] }, confidence };
		return new Response(JSON.stringify({ answers: { q: answer } }), { status: 200 });
	}) as unknown as typeof globalThis.fetch;
	return { bodies, opts: { fetch } };
}

const PUBLISH = '{"proposal":"publish","summary":"Thay đổi thêm một bước mẫu vào kỹ năng, không đụng tới dữ liệu ngoài."}';
const HOLD = '{"proposal":"hold","summary":"Thay đổi bỏ một bước kiểm tra an toàn mà không nói lý do."}';

const passingCli = (): ClaudePluginCli & { validated: string[] } => {
	const validated: string[] = [];
	return { validated, canValidate: async () => true, validate: async (dir) => (validated.push(dir), { ok: true, errors: [] }) };
};

function depsOf(kit: ReturnType<typeof fakeKit>, over: Partial<KitReviewDeps> = {}): KitReviewDeps & { prompts: string[]; lines: string[] } {
	const prompts: string[] = [];
	const lines: string[] = [];
	return {
		prompts,
		lines,
		call: kit.call,
		machine: "test-machine",
		dataDir: mkdtempSync(join(tmpdir(), "tunelo-kit-review-")),
		names: { home: "/home/kit-tester", user: "kit-tester", host: "box-alpha" },
		cli: passingCli(),
		run: runProgram,
		ai: async () => ({ ask: async (prompt: string) => (prompts.push(prompt), PUBLISH) }),
		jevKey: async () => "k",
		jev: jevOf([0.9, 0.1]).opts,
		log: (line) => lines.push(line),
		...over,
	};
}

async function rejectReason(files: WireFile[], over: Partial<KitReviewDeps> = {}): Promise<string> {
	const kit = fakeKit([wireProposal(7, files)]);
	const deps = depsOf(kit, over);
	const r = await reviewProposals(deps);
	expect(r).toMatchObject({ rejected: 1, approved: 0 });
	expect(kit.puts).toHaveLength(1);
	expect(kit.puts[0]).toMatchObject({ id: 7, outcome: "reject", machine: "test-machine" });
	// A failed check needs no Jev, and the machine's AI is never asked.
	expect(kit.puts[0]?.jev).toBeUndefined();
	expect(deps.prompts).toHaveLength(0);
	return String(kit.puts[0]?.reason);
}

describe("the AI kit review's checks", () => {
	test("refuses a path that leaves the plugin's folder, writing nothing outside", async () => {
		const deps = depsOf(fakeKit([]));
		const reason = await rejectReason([manifest("sample-kit"), { path: "../escape.sh", content: "echo hi\n" }], { dataDir: deps.dataDir });
		expect(reason).toContain("ra ngoài");
		expect(existsSync(join(deps.dataDir, "ai-kit", "escape.sh"))).toBe(false);
		expect(existsSync(join(reviewRoot(deps.dataDir), "escape.sh"))).toBe(false);
		for (const bad of ["/etc/x", "a/../../b", "a\\b", "C:/x", "a//b"]) {
			expect(await rejectReason([manifest("sample-kit"), { path: bad, content: "x" }])).toContain("ra ngoài");
		}
	});

	test("rejects what claude plugin validate refuses, with its errors", async () => {
		const cli: ClaudePluginCli = { canValidate: async () => true, validate: async () => ({ ok: false, errors: ["./.claude-plugin/plugin.json json: Invalid JSON"] }) };
		expect(await rejectReason([manifest("sample-kit"), skill()], { cli })).toContain("Invalid JSON");
	});

	test("checks plugin.json and skill front matter by code when the command is missing", async () => {
		const cli: ClaudePluginCli = { canValidate: async () => false, validate: async () => ({ ok: true, errors: [] }) };
		expect(await rejectReason([manifest("sample-kit"), { path: "skills/sample/SKILL.md", content: "no front matter\n" }], { cli })).toContain("no front matter");
		expect(await rejectReason([manifest("other-kit"), skill()], { cli })).toContain("does not name the plugin");
		expect(codeValidate([], "sample-kit")).toEqual([".claude-plugin/plugin.json is missing"]);
	});

	test("rejects a secret, an incident record, an IP address and the machine's own names", async () => {
		const token = `${"gh" + "p_"}${"a".repeat(36)}`; // secret-approved: fake fixture
		expect(await rejectReason([manifest("sample-kit"), skill(`Use ${token} to sign in.`)])).toContain("bí mật");
		expect(await rejectReason([manifest("sample-kit"), skill("Ghi lại diễn biến vụ tấn công và IOC.")])).toContain("sự cố");
		expect(await rejectReason([manifest("sample-kit"), skill("Connect to 10.20.30.40 first.")])).toContain("IP");
		expect(await rejectReason([manifest("sample-kit"), skill("Run it on box-alpha only.")])).toContain("tên máy");
		expect(await rejectReason([manifest("sample-kit"), skill("Files live in /home/kit-tester/notes.")])).toContain("tên máy");
	});

	test("lets the account's user name through where it names a domain or project", async () => {
		const kit = fakeKit([wireProposal(9, [manifest("sample-kit"), skill("Deploy to kit-tester.example and open the kit-tester-app repo.")])]);
		expect(await reviewProposals(depsOf(kit))).toMatchObject({ approved: 1 });
	});

	test("lets loopback addresses through", async () => {
		const kit = fakeKit([wireProposal(8, [manifest("sample-kit"), skill("Open http://127.0.0.1:3000 or bind 0.0.0.0.")])]);
		expect(await reviewProposals(depsOf(kit))).toMatchObject({ approved: 1 });
	});

	test("rejects a script that does not parse: bash, python, node", async () => {
		expect(await rejectReason([manifest("sample-kit"), { path: "scripts/run.sh", content: "if then fi (\n", executable: true }])).toContain("scripts/run.sh");
		expect(await rejectReason([manifest("sample-kit"), { path: "scripts/run.py", content: "def broken(:\n" }])).toContain("python3");
		expect(await rejectReason([manifest("sample-kit"), { path: "scripts/run.mjs", content: "export const = 1;\n" }])).toContain("node");
	});

	test("compiles Python outside the plugin's folder and records evals as skipped", async () => {
		const deps = depsOf(fakeKit([]));
		const p: KitProposal = {
			id: 11,
			name: "sample-kit",
			baseVersion: "",
			bump: "patch",
			summary: "",
			scope: "global",
			repo: "",
			files: [manifest("sample-kit"), skill(), { path: "scripts/ok.py", content: "print('ok')\n" }, { path: "evals/case/prompt.md", content: "try it\n" }].map((f) => ({
				path: f.path,
				content: Buffer.from(f.content),
				executable: false,
			})),
		};
		const { report, failure } = await checkProposal(p, deps, true);
		expect(failure).toBeUndefined();
		expect(report.scripts).toMatchObject({ ok: true, checked: 1 });
		expect(report.eval?.status).toBe("skipped");
		expect(report.eval?.reason).toContain("never runs");
		expect(readdirSync(join(reviewRoot(deps.dataDir), "11", "scripts"))).toEqual(["ok.py"]);
	});
});

describe("the AI kit review's decision", () => {
	test("approves on Jev's confident publish; Jev reads only the abstract summary", async () => {
		const base = [manifest("sample-kit"), skill("Old step.")];
		const kit = fakeKit([wireProposal(21, [manifest("sample-kit"), skill("New step with a private-marker word.")], { base: "1.0.0" })], { "sample-kit@1.0.0": base });
		const jev = jevOf([0.85, 0.15]);
		const deps = depsOf(kit, { jev: jev.opts });
		expect(await reviewProposals(deps)).toMatchObject({ approved: 1 });
		expect(kit.calls.find((c) => c.tool === "kit_get")?.args).toEqual({ name: "sample-kit", version: "1.0.0" });
		// The AI read both versions of the changed file.
		expect(deps.prompts[0]).toContain("Old step.");
		expect(deps.prompts[0]).toContain("private-marker");
		expect(jev.bodies).toHaveLength(1);
		expect(jev.bodies[0]).toContain("không đụng tới dữ liệu ngoài");
		expect(jev.bodies[0]).not.toContain("private-marker");
		expect(jev.bodies[0]).not.toContain("sample-kit");
		const put = kit.puts[0];
		expect(put).toMatchObject({ id: 21, outcome: "approve", jev: { verdict: "confident", choice: 0 } });
		expect(put?.report).toMatchObject({ checker: "tunelo", validate: { ok: true, via: "claude" }, scan: { ok: true }, eval: { status: "skipped" } });
		expect(String(put?.op_id)).toMatch(/^kit:review:/);
		// The proposal's folder is gone.
		expect(readdirSync(reviewRoot(deps.dataDir))).toEqual([]);
	});

	test("the same proposal and outcome give the same op_id", async () => {
		const first = fakeKit([wireProposal(22, [manifest("sample-kit"), skill()])]);
		const second = fakeKit([wireProposal(22, [manifest("sample-kit"), skill()])]);
		await reviewProposals(depsOf(first));
		await reviewProposals(depsOf(second));
		expect(first.puts[0]?.op_id).toBe(second.puts[0]?.op_id);
	});

	test("rejects with a reason on Jev's confident no", async () => {
		const kit = fakeKit([wireProposal(23, [manifest("sample-kit"), skill()])]);
		const deps = depsOf(kit, { ai: async () => ({ ask: async () => HOLD }), jev: jevOf([0.1, 0.9]).opts });
		expect(await reviewProposals(deps)).toMatchObject({ rejected: 1 });
		expect(kit.puts[0]).toMatchObject({ outcome: "reject", jev: { verdict: "confident", choice: 1 } });
		expect(String(kit.puts[0]?.reason)).toContain("Jev chọn không phát hành");
	});

	test("leaves the decision to the owner when Jev is unsure", async () => {
		const kit = fakeKit([wireProposal(24, [manifest("sample-kit"), skill()])]);
		expect(await reviewProposals(depsOf(kit, { jev: jevOf([0.55, 0.45]).opts }))).toMatchObject({ waiting: 1 });
		expect(kit.puts[0]).toMatchObject({ outcome: "wait", jev: { verdict: "unsure" } });
	});

	test("decides nothing without the AI or a Jev key, nor when they do not answer", async () => {
		for (const over of [{ ai: async () => undefined }, { jevKey: async () => undefined }]) {
			const kit = fakeKit([wireProposal(25, [manifest("sample-kit"), skill()])]);
			expect(await reviewProposals(depsOf(kit, over))).toEqual({ approved: 0, rejected: 0, waiting: 0, left: 0 });
			expect(kit.calls).toHaveLength(0);
		}
		const kit = fakeKit([wireProposal(26, [manifest("sample-kit"), skill()])]);
		expect(await reviewProposals(depsOf(kit, { ai: async () => ({ ask: async () => "không biết" }) }))).toMatchObject({ left: 1 });
		expect(kit.puts).toHaveLength(0);
	});

	test("goes on when the server says the proposal was decided elsewhere", async () => {
		const kit = fakeKit([wireProposal(27, [manifest("sample-kit"), skill()]), wireProposal(28, [manifest("sample-kit"), skill()])]);
		kit.putErrors.push("kb_kit_not_pending: decided already");
		expect(await reviewProposals(depsOf(kit))).toMatchObject({ approved: 1, left: 1 });
		expect(kit.puts.map((p) => p.id)).toEqual([28]);
	});
});
