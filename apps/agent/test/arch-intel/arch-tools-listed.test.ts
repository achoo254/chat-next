// Every tool the Architecture code calls through the machine's own sign-in
// must be one of the kb group's internal tools: a name missing there is
// refused at run time ("is not an internal tool of kb"), which the fakes of
// the other tests cannot see.
import { describe, expect, test } from "vitest";
import { ARCH_TOOLS } from "../../src/arch-intel/arch-remote.ts";
import { toolGroup } from "../../src/mcp/groups.ts";

describe("Architecture tools", () => {
	test("each one the reader, scout, translator and notes writer call is an internal kb tool", () => {
		const internal = toolGroup("kb")?.internalTools ?? [];
		for (const name of Object.values(ARCH_TOOLS)) expect(internal, name).toContain(name);
	});
});
