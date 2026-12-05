// `tunelo login` signs in again when a real access token lacks what tunelo
// needs, keeps the session when the IdP cannot tell, and names each gap.
import { describe, expect, test } from "vitest";
import { type AppName, APP_SCOPES, ResourceNotGrantedError, SessionExpiredError } from "../../src/identity/session.ts";
import { type ScopeSource, checkSignIn, describeGaps } from "../../src/identity/sign-in-check.ts";

function source(answers: Partial<Record<AppName, string[] | Error>>): ScopeSource & { asked: AppName[]; required: Partial<Record<AppName, readonly string[]>> } {
  const asked: AppName[] = [];
  const required: Partial<Record<AppName, readonly string[]>> = {};
  return {
    asked,
    required,
    missingScopes: async (app, scopes) => {
      asked.push(app);
      required[app] = scopes;
      const answer = answers[app] ?? [];
      if (answer instanceof Error) throw answer;
      return answer;
    },
  };
}

describe("checking the sign-in at tunelo login", () => {
  test("every app holds what it needs: complete", async () => {
    const s = source({});
    expect(await checkSignIn(s, "on")).toEqual({ kind: "complete" });
    expect(s.asked).toEqual(["tunnel", "chat", "localman", "hanhtrinh"]);
    expect(s.required.hanhtrinh).toEqual(["ht:read", "ht:write", "ht:intel"]);
    expect(s.required.chat).toEqual(APP_SCOPES.chat);
  });

  test("Hành Trình off: the check skips it, a grant without it is complete", async () => {
    const s = source({ hanhtrinh: new ResourceNotGrantedError("https://hanhtrinh.example/mcp") });
    expect(await checkSignIn(s, "off")).toEqual({ kind: "complete" });
    expect(s.asked).toEqual(["tunnel", "chat", "localman"]);
  });

  test("Hành Trình money: ht:money is required, so a grant without it is lacking", async () => {
    const s = source({ hanhtrinh: ["ht:money"] });
    expect(await checkSignIn(s, "money")).toEqual({ kind: "lacking", gaps: [{ app: "hanhtrinh", missing: ["ht:money"] }] });
    expect(s.required.hanhtrinh).toEqual(["ht:read", "ht:write", "ht:money", "ht:intel"]);
  });

  test("Hành Trình money outside the grant: every scope of the level is missing", async () => {
    const s = source({ hanhtrinh: new ResourceNotGrantedError("https://hanhtrinh.example/mcp") });
    expect(await checkSignIn(s, "money")).toEqual({ kind: "lacking", gaps: [{ app: "hanhtrinh", missing: ["ht:read", "ht:write", "ht:money", "ht:intel"] }] });
  });

  test("Chat lacking the Knowledge Base scopes, and an app outside the grant, are gaps", async () => {
    const s = source({ chat: ["kb:read", "kb:write"], hanhtrinh: new ResourceNotGrantedError("https://hanhtrinh.example/mcp") });
    const check = await checkSignIn(s, "on");
    expect(check).toEqual({
      kind: "lacking",
      gaps: [
        { app: "chat", missing: ["kb:read", "kb:write"] },
        { app: "hanhtrinh", missing: ["ht:read", "ht:write", "ht:intel"] },
      ],
    });
    expect(describeGaps(check.kind === "lacking" ? check.gaps : [])).toEqual([
      "This machine's sign-in lacks for Chat and its Knowledge Base: kb:read kb:write",
      "This machine's sign-in lacks for Hành Trình: ht:read ht:write ht:intel",
    ]);
  });

  test("a session that is gone needs a sign-in", async () => {
    expect(await checkSignIn(source({ tunnel: new SessionExpiredError("expired") }), "on")).toEqual({ kind: "expired" });
  });

  test("an IdP that fails keeps the session: unknown, and the other apps are not asked", async () => {
    const s = source({ tunnel: new Error("fetch failed") });
    expect(await checkSignIn(s, "on")).toEqual({ kind: "unknown", reason: "fetch failed" });
    expect(s.asked).toEqual(["tunnel"]);
  });

  test("an IdP that does not answer in time keeps the session", async () => {
    const slow: ScopeSource = { missingScopes: () => new Promise(() => undefined) };
    expect(await checkSignIn(slow, "on", { limitMs: 5 })).toEqual({ kind: "unknown", reason: "the identity provider did not answer in time" });
  });
});
