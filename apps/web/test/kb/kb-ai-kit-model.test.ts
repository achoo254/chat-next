// «Bộ AI»: which proposals wait for the user or for a machine, each check
// step of a machine's report, Jev's answer, and the JSON the server passes
// as text.
import { describe, expect, it } from "vitest";
import type { KbAiKitVersion } from "../../src/kb/kb-api.ts";
import { checkRows, decidedVersions, jevView, openProposals, percent, proposalState, scanFindings } from "../../src/kb/kb-ai-kit-model.ts";
import { jsonObject } from "../../src/kb/kb-client.ts";

function version(fields: Partial<KbAiKitVersion>): KbAiKitVersion {
	return {
		id: 1,
		name: "demo-tools",
		version: "",
		status: "proposed",
		files: 2,
		baseVersion: "",
		bump: "patch",
		summary: "Demo change",
		proposedBy: "session",
		checkReport: null,
		reviewedBy: "",
		decision: "",
		jev: null,
		reason: "",
		rollbackOf: "",
		proposedAt: 100,
		decidedAt: 0,
		publishedAt: 0,
		...fields,
	};
}

describe("proposals", () => {
	it("waits for the user only once a machine checked it", () => {
		expect(proposalState(version({}))).toBe("waiting_machine");
		expect(proposalState(version({ checkReport: { paths: { ok: true } }, reviewedBy: "machine-1" }))).toBe("waiting_owner");
		expect(proposalState(version({ status: "rejected", checkReport: { paths: { ok: false } } }))).toBe("decided");
		expect(proposalState(version({ status: "approved", version: "1.0.0" }))).toBe("decided");
	});

	it("lists the open ones oldest first and the decided ones newest first", () => {
		const all = [
			version({ id: 5, proposedAt: 500 }),
			version({ id: 4, status: "published", version: "1.0.1" }),
			version({ id: 3, proposedAt: 300, reviewedBy: "machine-1", checkReport: {} }),
			version({ id: 2, status: "rejected" }),
		];
		expect(openProposals(all).map((v) => v.id)).toEqual([3, 5]);
		expect(decidedVersions(all).map((v) => v.id)).toEqual([4, 2]);
	});
});

describe("check report", () => {
	it("reads each step of a report that passed", () => {
		const rows = checkRows({
			checker: "tunelo",
			paths: { ok: true },
			validate: { ok: true, via: "claude", errors: [] },
			scan: { ok: true, findings: [], binaryFiles: 1 },
			scripts: { ok: true, checked: 3, failed: [], skipped: [] },
			eval: { status: "skipped", reason: "the plugin has no evals" },
		});
		expect(rows.map((r) => [r.step, r.state])).toEqual([
			["paths", "passed"],
			["validate", "passed"],
			["scan", "passed"],
			["scripts", "passed"],
			["eval", "skipped"],
		]);
		expect(rows.find((r) => r.step === "scripts")?.count).toBe(3);
		expect(rows.find((r) => r.step === "scan")?.count).toBe(1);
		expect(rows.find((r) => r.step === "eval")?.details).toEqual(["the plugin has no evals"]);
	});

	it("tells what failed and marks the steps after it not run", () => {
		const report = { paths: { ok: true }, validate: { ok: true, via: "code", errors: [] }, scan: { ok: false, findings: [{ path: "skills/a/SKILL.md", kind: "ip" }] } };
		const rows = checkRows(report);
		expect(rows.find((r) => r.step === "scan")).toMatchObject({ state: "failed", details: ["skills/a/SKILL.md"] });
		expect(rows.filter((r) => r.state === "absent").map((r) => r.step)).toEqual(["scripts", "eval"]);
		expect(scanFindings(report)).toEqual([{ path: "skills/a/SKILL.md", kind: "ip" }]);
		const scripts = checkRows({ scripts: { ok: false, checked: 2, failed: [{ path: "run.sh", tool: "bash", error: "syntax error" }] } });
		expect(scripts.find((r) => r.step === "scripts")?.details).toEqual(["run.sh (bash: syntax error)"]);
	});

	it("reads a missing or odd report as steps not run, never failing", () => {
		expect(checkRows(null).every((r) => r.state === "absent")).toBe(true);
		const odd = checkRows({ paths: "yes", validate: { ok: "true", errors: "x" }, scripts: { ok: true, checked: -4, failed: [null, 3] } });
		expect(odd.find((r) => r.step === "paths")?.state).toBe("absent");
		expect(odd.find((r) => r.step === "validate")).toMatchObject({ state: "failed", details: [] });
		expect(odd.find((r) => r.step === "scripts")).toMatchObject({ state: "passed", details: [], count: 0 });
	});
});

describe("Jev's answer", () => {
	it("pairs each option with its probability and marks the choice", () => {
		const view = jevView({
			proposal: "publish",
			summary: "Thêm một bước kiểm.",
			options: ["Phát hành bản mới", "Không phát hành"],
			asked: true,
			choice: 0,
			probabilities: [0.55, 0.45],
			confidence: 0.4,
			verdict: "unsure",
		});
		expect(view).toMatchObject({ asked: true, verdict: "unsure", proposal: "publish", confidence: 0.4 });
		expect(view?.options).toEqual([
			{ label: "Phát hành bản mới", probability: 0.55, chosen: true },
			{ label: "Không phát hành", probability: 0.45, chosen: false },
		]);
		expect(percent(0.555)).toBe("56%");
	});

	it("tells when Jev was not asked, and reads nothing as none", () => {
		const view = jevView({ proposal: "hold", options: ["a", "b"], asked: false, why: "summary_refused" });
		expect(view).toMatchObject({ asked: false, verdict: "", confidence: null });
		expect(view?.options.map((o) => o.probability)).toEqual([null, null]);
		expect(jevView(null)).toBeNull();
		expect(jevView({ probabilities: [2, "x"] })?.options).toEqual([
			{ label: "", probability: null, chosen: false },
			{ label: "", probability: null, chosen: false },
		]);
	});
});

describe("JSON passed as text", () => {
	it("keeps objects only", () => {
		expect(jsonObject('{"paths":{"ok":true}}')).toEqual({ paths: { ok: true } });
		expect(jsonObject("")).toBeNull();
		expect(jsonObject("[1]")).toBeNull();
		expect(jsonObject("not json")).toBeNull();
	});
});
