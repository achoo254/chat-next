// The interest profile: direct dependency names of go.mod and package.json
// under the folders AI may use, never under a blocked folder, never the
// owner's own packages or modules, then the owner's keywords; built once a day.
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { ArchProfile, goModNames, mentionsInterest, packageNames, PROFILE_TTL_MS } from "../../src/arch-intel/arch-profile.ts";

const GO_MOD = `module github.com/someone/app

go 1.24

require (
	github.com/jackc/pgx/v5 v5.7.1
	connectrpc.com/connect v1.18.0
	github.com/someone/shared v0.1.0
	golang.org/x/sync v0.10.0 // indirect
)

require github.com/redis/go-redis/v9 v9.7.0
`;

const PACKAGE = JSON.stringify({
	name: "@someone/web",
	dependencies: { react: "19.0.0", "@someone/ui": "workspace:*", "local-lib": "file:../lib", private: "github:someone/private" },
	devDependencies: { vitest: "^5.0.0", "@types/node": "22.0.0" },
});

describe("manifests", () => {
	test("go.mod: direct requirements only, without the owner's own modules", () => {
		expect(goModNames(GO_MOD)).toEqual(["jackc/pgx", "connect", "redis/go-redis"]);
	});

	test("package.json: published packages only", () => {
		expect(packageNames(PACKAGE)).toEqual(["react", "vitest"]);
		expect(packageNames("not json")).toEqual([]);
	});
});

describe("ArchProfile", () => {
	test("reads the allowed folders, not the blocked ones, and keeps the names a day", () => {
		const root = mkdtempSync(join(tmpdir(), "arch-profile-"));
		const app = join(root, "app");
		const blocked = join(root, "app", "secret");
		mkdirSync(join(app, "server"), { recursive: true });
		mkdirSync(join(app, "node_modules", "x"), { recursive: true });
		mkdirSync(blocked, { recursive: true });
		writeFileSync(join(app, "package.json"), PACKAGE);
		writeFileSync(join(app, "server", "go.mod"), GO_MOD);
		writeFileSync(join(app, "node_modules", "x", "package.json"), JSON.stringify({ dependencies: { leftpad: "1.0.0" } }));
		writeFileSync(join(blocked, "package.json"), JSON.stringify({ dependencies: { "hidden-dep": "1.0.0" } }));
		let now = 0;
		const profile = new ArchProfile({ folders: () => [app], blockedFolders: () => [blocked], isSensitive: () => false, now: () => now });
		const names = profile.names(["rate limiting"]);
		expect(names[0]).toBe("rate limiting");
		expect(names.slice(1).sort()).toEqual(["connect", "jackc/pgx", "react", "redis/go-redis", "vitest"]);
		writeFileSync(join(app, "package.json"), JSON.stringify({ dependencies: { hono: "4.0.0" } }));
		expect(profile.names([])).not.toContain("hono");
		now += PROFILE_TTL_MS;
		expect(profile.names([])).toContain("hono");
	});

	test("matches interest names as words", () => {
		expect(mentionsInterest("Tuning the pgx pool for 10k RPS", ["jackc/pgx"])).toBe(true);
		expect(mentionsInterest("pgxtra is unrelated", ["jackc/pgx"])).toBe(false);
		expect(mentionsInterest("Rate limiting at the edge", ["rate limiting"])).toBe(true);
	});
});
