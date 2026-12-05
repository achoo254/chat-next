// Where a memory topic is true (ADR 0040) and the filter of «Trí nhớ»: the
// scope a topic reads as, owner/name of a repository, the filter options.
import { describe, expect, it } from "vitest";
import { enKb } from "../../src/kb/copy-en.ts";
import { viKb } from "../../src/kb/copy-vi.ts";
import { scopeLabel } from "../../src/kb/kb-memory.tsx";
import { ALL_SCOPES, GENERAL_SCOPE, matchesScope, scopeOf, scopeOptions, shortRepo } from "../../src/kb/kb-memory-scope.ts";

const topic = (fields: { chatId?: number; repo?: string; machine?: string }) => ({ chatId: fields.chatId ?? 0, repo: fields.repo ?? "", machine: fields.machine ?? "" });

describe("memory scopes", () => {
	it("reads a topic's scope: a repository, a machine, a chat or everywhere", () => {
		expect(scopeOf(topic({ repo: "github.com/acme/app" }))).toEqual({ kind: "repo", repo: "github.com/acme/app" });
		expect(scopeOf(topic({ machine: "mac-mini" }))).toEqual({ kind: "machine", machine: "mac-mini" });
		expect(scopeOf(topic({ chatId: 4 }))).toEqual({ kind: "chat", chatId: 4 });
		expect(scopeOf(topic({}))).toEqual({ kind: "general" });
	});

	it("shortens a repository to owner/name, keeping deeper paths and ids without a host", () => {
		expect(shortRepo("github.com/acme/app")).toBe("acme/app");
		expect(shortRepo("gitlab.example/group/sub/app")).toBe("group/sub/app");
		expect(shortRepo("acme/app")).toBe("acme/app");
	});

	it("offers each repository then each machine once, sorted, and filters by them", () => {
		const topics = [topic({ repo: "github.com/zed/b" }), topic({ machine: "win" }), topic({ repo: "github.com/acme/a" }), topic({ repo: "github.com/zed/b" }), topic({ chatId: 3 }), topic({})];
		expect(scopeOptions(topics).map((o) => o.value)).toEqual(["repo:github.com/acme/a", "repo:github.com/zed/b", "machine:win"]);
		expect(topics.filter((t) => matchesScope(t, GENERAL_SCOPE))).toHaveLength(1);
		expect(topics.filter((t) => matchesScope(t, "repo:github.com/zed/b"))).toHaveLength(2);
		expect(topics.filter((t) => matchesScope(t, ALL_SCOPES))).toHaveLength(6);
	});

	it("names the scopes in each language", () => {
		expect(scopeLabel({ kind: "repo", repo: "github.com/acme/app" }, viKb)).toBe("Repo acme/app");
		expect(scopeLabel({ kind: "machine", machine: "mac" }, enKb)).toBe("Machine mac");
		expect(scopeLabel({ kind: "general" }, enKb)).toBe("General");
	});
});
