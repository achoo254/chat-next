// The AI rules sync: what a machine sends (only what the machine-wide review
// lets go), what it writes from Chat, removals both ways, the installer's own
// files, and who wins when two machines changed the same rule.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { GateDecision, GateItem } from "../../src/memory-sync/global-gate.ts";
import { PRECEDENCE_FILE, type RulesState, syncRules } from "../../src/memory-sync/rules-sync.ts";
import { fakeKb, tempDir } from "./memory-sync-fixture.ts";

function setup(decision: GateDecision = "share") {
	const root = tempDir("tunelo-rules-");
	const home = join(root, "home");
	const claudeHome = join(home, ".claude");
	const rulesDir = join(claudeHome, "rules");
	mkdirSync(rulesDir, { recursive: true });
	const kb = fakeKb();
	const state: RulesState = { rules: {}, keptHere: {} };
	const asked: GateItem[] = [];
	const s = {
		root,
		home,
		rulesDir,
		kb,
		state,
		asked,
		decision,
		dataDir: join(root, "data"),
		file: (name: string) => join(rulesDir, name),
		write: (name: string, text: string, at?: number) => {
			writeFileSync(join(rulesDir, name), text);
			if (at !== undefined) utimesSync(join(rulesDir, name), at / 1000, at / 1000);
		},
		round: (machine = "mac") =>
			syncRules(state, {
				call: kb.call,
				machine,
				claudeHome,
				home,
				dataDir: join(root, "data"),
				now: () => Date.parse("2026-12-10T08:00:00Z"),
				log: () => undefined,
				review: async (item) => {
					asked.push(item);
					return s.decision;
				},
				topics: [],
			}),
	};
	return s;
}

const serverRule = (body: string, version: number, at = "2026-12-10T07:00:00Z") => ({ body, version, deleted: false, updatedAt: at, updatedBy: "pc" });

describe("a rule added or changed on this machine", () => {
	test("is sent once the review shares it, and tunelo's precedence rule is written beside it", async () => {
		const s = setup();
		s.write("deps.md", "# Dependency\n");
		const r = await s.round();
		expect(r.sent).toBe(1);
		expect(s.asked).toEqual([{ kind: "rule", title: "deps.md", text: "# Dependency\n" }]);
		expect(s.kb.rules.get("deps.md")).toMatchObject({ body: "# Dependency\n", version: 1, updatedBy: "mac" });
		expect(readFileSync(s.file(PRECEDENCE_FILE), "utf8")).toContain("luôn được ưu tiên cao nhất");
		// tunelo's own rule is never sent; an unchanged rule is not asked about again.
		await s.round();
		expect(s.kb.of("rules_put")).toHaveLength(1);
		expect(s.asked).toHaveLength(1);
	});

	test("stays on this machine when the review keeps it, and is not asked about again until it changes", async () => {
		const s = setup("duplicate");
		s.write("deps.md", "# Dependency\n");
		expect((await s.round()).keptHere).toBe(1);
		await s.round();
		expect(s.kb.of("rules_put")).toHaveLength(0);
		expect(s.asked).toHaveLength(1);
		expect(existsSync(s.file("deps.md"))).toBe(true);
		s.write("deps.md", "# Dependency v2\n");
		s.decision = "share";
		await s.round();
		expect(s.kb.rules.get("deps.md")?.body).toBe("# Dependency v2\n");
	});

	test("is forgotten once its file is deleted here, and asked about again if it comes back", async () => {
		const s = setup("repo_conflict");
		s.write("deps.md", "# Dependency\n");
		await s.round();
		expect(s.state.keptHere["deps.md"]).toBeDefined();
		rmSync(s.file("deps.md"));
		await s.round();
		expect(s.state.keptHere).toEqual({});
		expect(s.kb.of("rules_put")).toHaveLength(0);
		s.write("deps.md", "# Dependency\n");
		await s.round();
		expect(s.asked).toHaveLength(2);
	});

	test("waits, unsent and unmarked, while the review cannot decide (no AI, no Jev key)", async () => {
		const s = setup("unavailable");
		s.write("deps.md", "# Dependency\n");
		await s.round();
		await s.round();
		expect(s.kb.of("rules_put")).toHaveLength(0);
		expect(s.asked).toHaveLength(2);
		expect(s.state.keptHere).toEqual({});
	});

	test("an installer's own file is never sent", async () => {
		const s = setup();
		const text = "# Kit rule\n";
		s.write("primary-workflow.md", text);
		const manifest = join(s.home, ".agentkit", "adapters", "claude-code", "engineer", ".agentkit");
		mkdirSync(manifest, { recursive: true });
		writeFileSync(join(manifest, "native-skill-hashes.json"), JSON.stringify({ [s.file("primary-workflow.md")]: createHash("sha256").update(text).digest("hex") }));
		await s.round();
		expect(s.kb.of("rules_put")).toHaveLength(0);
		expect(s.asked).toHaveLength(0);
	});
});

describe("a rule from another machine", () => {
	test("is written here, and a later change is written over the unchanged copy", async () => {
		const s = setup();
		s.kb.rules.set("deps.md", serverRule("v1\n", 1));
		expect((await s.round()).written).toBe(1);
		expect(readFileSync(s.file("deps.md"), "utf8")).toBe("v1\n");
		s.kb.rules.set("deps.md", serverRule("v2\n", 2));
		await s.round();
		expect(readFileSync(s.file("deps.md"), "utf8")).toBe("v2\n");
		expect(s.asked).toHaveLength(0);
		expect(existsSync(join(s.dataDir, "memory-sync", "rules-replaced"))).toBe(false);
	});

	test("removed elsewhere is removed here; removed here is removed everywhere", async () => {
		const s = setup();
		s.kb.rules.set("a.md", serverRule("a\n", 1));
		s.kb.rules.set("b.md", serverRule("b\n", 1));
		await s.round();
		s.kb.rules.set("a.md", { ...serverRule("a\n", 2), deleted: true });
		rmSync(s.file("b.md"));
		const r = await s.round();
		expect(r.removed).toBe(2);
		expect(existsSync(s.file("a.md"))).toBe(false);
		expect(s.kb.rules.get("b.md")).toMatchObject({ deleted: true, version: 2 });
	});

	test("comes back over an installer's text put over it (an install that overwrote the user's rule)", async () => {
		const s = setup();
		s.kb.rules.set("process-management.md", serverRule("user's text\n", 3));
		await s.round();
		const kit = "# Kit text\n";
		s.write("process-management.md", kit);
		const manifest = join(s.home, ".agentkit", "adapters", "claude-code", "engineer", ".agentkit");
		mkdirSync(manifest, { recursive: true });
		writeFileSync(join(manifest, "native-skill-hashes.json"), JSON.stringify({ [s.file("process-management.md")]: createHash("sha256").update(kit).digest("hex") }));
		await s.round();
		expect(readFileSync(s.file("process-management.md"), "utf8")).toBe("user's text\n");
		expect(s.kb.of("rules_put")).toHaveLength(0);
	});
});

describe("a rule changed on two machines", () => {
	test("the newer change wins; a local text it replaces is kept aside", async () => {
		const s = setup();
		s.kb.rules.set("deps.md", serverRule("v1\n", 1));
		await s.round();
		s.write("deps.md", "local\n", Date.parse("2026-12-10T06:00:00Z"));
		s.kb.rules.set("deps.md", serverRule("remote\n", 2, "2026-12-10T07:00:00Z"));
		await s.round();
		expect(readFileSync(s.file("deps.md"), "utf8")).toBe("remote\n");
		const aside = join(s.dataDir, "memory-sync", "rules-replaced");
		expect(readdirSync(aside).map((n) => readFileSync(join(aside, n), "utf8"))).toEqual(["local\n"]);
		expect(s.kb.of("rules_put")).toHaveLength(0);
	});

	test("a newer local change is reviewed and sent over Chat's", async () => {
		const s = setup();
		s.kb.rules.set("deps.md", serverRule("v1\n", 1, "2026-12-10T05:00:00Z"));
		await s.round();
		s.kb.rules.set("deps.md", serverRule("remote\n", 2, "2026-12-10T05:30:00Z"));
		s.write("deps.md", "local\n", Date.parse("2026-12-10T07:30:00Z"));
		await s.round();
		expect(s.kb.rules.get("deps.md")).toMatchObject({ body: "local\n", version: 3 });
	});

	test("a copy this machine never synced is not overwritten by another machine's: it goes to the review", async () => {
		const s = setup("repo_conflict");
		// Written here long ago; the other machine sent its older copy just now.
		s.write("deps.md", "local, newer\n", Date.parse("2026-12-07T01:00:00Z"));
		s.kb.rules.set("deps.md", serverRule("remote, older\n", 1, "2026-12-10T07:00:00Z"));
		expect((await s.round()).keptHere).toBe(1);
		expect(readFileSync(s.file("deps.md"), "utf8")).toBe("local, newer\n");
		expect(s.asked.map((i) => i.text)).toEqual(["local, newer\n"]);
	});

	test("a copy kept here by the review stays when another machine shares its own", async () => {
		const s = setup("repo_conflict");
		s.write("deps.md", "kept here\n", Date.parse("2026-12-07T01:00:00Z"));
		await s.round();
		expect(s.state.keptHere["deps.md"]).toBeDefined();
		s.kb.rules.set("deps.md", serverRule("from the pc\n", 1, "2026-12-10T07:00:00Z"));
		await s.round();
		expect(readFileSync(s.file("deps.md"), "utf8")).toBe("kept here\n");
		expect(s.kb.of("rules_put")).toHaveLength(0);
		expect(s.asked).toHaveLength(1);
	});
});
