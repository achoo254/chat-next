// The memory sync's text rules: repository ids from git remotes, the
// machine's name, memory files' front matter, the facts a body becomes, and
// what never leaves the machine (incident records, credentials).
import { describe, expect, test } from "vitest";
import {
	bodyHash,
	factsOf,
	looksLikeIncident,
	looksLikeSecret,
	MAX_FACT_CHARS,
	machineNameOf,
	parseMemoryFile,
	readSyncMark,
	renderMemoryFile,
	repoOfRemote,
	slugOf,
	topicOf,
	untouchedRendering,
} from "../../src/memory-sync/memory-text.ts";

describe("a repository's id", () => {
	test("comes from ssh, ssh:// and https remotes alike, lower case, without .git or the user", () => {
		expect(repoOfRemote("git@github.com:Achoo254/Chat-Next.git")).toBe("github.com/achoo254/chat-next");
		expect(repoOfRemote("ssh://git@gitlab.example.vn:2222/group/sub/proj.git")).toBe("gitlab.example.vn/group/sub/proj");
		expect(repoOfRemote("https://user@github.com/achoo254/chat-next.git/")).toBe("github.com/achoo254/chat-next");
		expect(repoOfRemote("https://github.com/achoo254/chat-next")).toBe("github.com/achoo254/chat-next");
	});

	test("is none for a local path, a file URL, a host-only URL or one too long for the server", () => {
		expect(repoOfRemote("C:\\work\\repo")).toBeUndefined();
		expect(repoOfRemote("/srv/git/repo.git")).toBeUndefined();
		expect(repoOfRemote("file:///srv/git/repo.git")).toBeUndefined();
		expect(repoOfRemote("https://github.com/")).toBeUndefined();
		expect(repoOfRemote(`https://github.com/owner/${"x".repeat(60)}`)).toBeUndefined();
		expect(repoOfRemote("")).toBeUndefined();
	});
});

describe("the machine's name", () => {
	test("is the host name lower case, other characters as -, at most 40; a usable configured one wins", () => {
		expect(machineNameOf(undefined, "DESKTOP_Win 11")).toBe("desktop-win-11");
		expect(machineNameOf(undefined, "a".repeat(60))).toHaveLength(40);
		expect(machineNameOf("Mac Mini", "host")).toBe("mac-mini");
		expect(machineNameOf("---", "Host.Local")).toBe("host-local");
	});
});

describe("a memory file", () => {
	test("gives its name, description, nested type and body", () => {
		const file = parseMemoryFile("---\r\nname: Quy ước commit\r\ndescription: \"Commit: không chore\"\r\nmetadata:\r\n  type: feedback\r\n---\r\n\r\nDùng feat/fix.\r\n");
		expect(file.fields).toMatchObject({ name: "Quy ước commit", description: "Commit: không chore", "metadata.type": "feedback" });
		expect(file.body).toBe("Dùng feat/fix.");
		expect(parseMemoryFile("---\ntype: user\ndescription: >\n  một\n  hai\n---\nx").fields).toMatchObject({ type: "user", description: "một hai" });
		expect(parseMemoryFile("no front matter").body).toBe("no front matter");
	});

	test("rendered by tunelo carries a mark that tells an untouched file from an edited one", () => {
		const text = renderMemoryFile("Máy tính", "PC Windows", { topicId: "abc123", version: 4 }, "- 2026-12-01: PC Windows");
		const file = parseMemoryFile(text);
		expect(readSyncMark(file.fields)).toEqual({ topicId: "abc123", version: 4, hash: bodyHash("- 2026-12-01: PC Windows"), repo: "", machine: "" });
		const scoped = renderMemoryFile("x", "y", { topicId: "t1", version: 1, repo: "github.com/o/n", machine: "pc-1" }, "- a");
		expect(readSyncMark(parseMemoryFile(scoped).fields)).toMatchObject({ repo: "github.com/o/n", machine: "pc-1" });
		expect(untouchedRendering(file)).toBe(true);
		expect(untouchedRendering(parseMemoryFile(text.replace("PC Windows\n", "PC Windows\n- thêm một dòng\n")))).toBe(false);
		expect(untouchedRendering(parseMemoryFile(text.replace(/\n/g, "\r\n")))).toBe(true);
	});
});

describe("facts", () => {
	test("are one paragraph each, cut between sentences within the server's bound", () => {
		expect(factsOf("Dòng một.\n\n- Dòng hai.")).toEqual(["Dòng một. - Dòng hai."]);
		const sentence = `${"chữ ".repeat(150).trim()}.`;
		const facts = factsOf(Array.from({ length: 8 }, () => sentence).join(" "));
		expect(facts.length).toBeGreaterThan(1);
		for (const f of facts) {
			expect(Array.from(f).length).toBeLessThanOrEqual(MAX_FACT_CHARS);
			expect(f.endsWith(".")).toBe(true);
		}
		const words = factsOf("từ ".repeat(1500));
		expect(words.every((f) => Array.from(f).length <= MAX_FACT_CHARS)).toBe(true);
		expect(topicOf(`a\nb ${"x".repeat(200)}`)).toHaveLength(120);
		expect(slugOf("Quy ước Đặt tên!")).toBe("quy-uoc-dat-ten");
	});

	test("that read like an incident record or hold a credential stay on the machine", () => {
		expect(looksLikeIncident("Điều tra sự cố đăng nhập")).toBe(true);
		expect(looksLikeIncident("IOC list of the campaign")).toBe(true);
		expect(looksLikeIncident("server was compromised")).toBe(true);
		expect(looksLikeIncident("Phát hiện truy cập trái phép vào panel")).toBe(true);
		expect(looksLikeIncident("xử lý sự cố deploy: chạy lại ci-status")).toBe(false);
		expect(looksLikeIncident("incident runbook: restart the service first")).toBe(false);
		expect(looksLikeIncident("chặn 203.0.113.7 ở tường lửa vì tấn công")).toBe(true);
		expect(looksLikeIncident("máy chủ chính ở 203.0.113.65, deploy qua SSH")).toBe(false);
		expect(looksLikeIncident("máy lab 192.168.1.20 và tailnet 100.101.2.3, localhost 127.0.0.1")).toBe(false);
		expect(looksLikeIncident("dùng pnpm, không npm; bản 3.81.0")).toBe(false);
		expect(looksLikeSecret(`token ${"gh" + "p_"}${"a".repeat(36)}`)).toBe(true); // secret-approved: fake fixture
		expect(looksLikeSecret(`${"AK" + "IA"}ABCDEFGHIJKLMNOP`)).toBe(true); // secret-approved: fake fixture
		expect(looksLikeSecret(`${"-----BEGIN " + "PRIVATE KEY-----"}\nabc\n-----END PRIVATE KEY-----`)).toBe(true); // secret-approved: fake fixture
		expect(looksLikeSecret("dùng pnpm")).toBe(false);
	});
});
