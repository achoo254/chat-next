// Search by meaning on the machine, against a fake chat server and a fake
// Jev (never the real services): the poll carries only the machine secret,
// the reads also the owner's token, the key goes only to Jev, a text that
// looks like a secret never reaches Jev, and a failure ends the search.
import { describe, expect, it } from "vitest";
import { type KbMeaningDeps, runOneSearch } from "../src/kb/meaning-search.ts";

const KEY = "ts_live_0123456789abcdefABCDEF0123456789abcdef";
const SECRET = "s".repeat(43);
const TOKEN = "header.payload.signature";
const JEV = "https://jev.test/v1/systemone";

type Call = { method: string; headers: Record<string, string>; body: Record<string, unknown> };

const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

function fakeServices(opts: { documents?: { ref: string; title: string; summary: string }[]; jevStatus?: number } = {}) {
  const server: Call[] = [];
  const jev: Call[] = [];
  const documents = opts.documents ?? [
    { ref: "D1", title: "Cách pha cà phê phin", summary: "Xay hạt vừa" },
    { ref: "D2", title: "Ghi chú họp", summary: "Họp tuần" },
  ];
  const fn = (async (url: string | URL | Request, init?: RequestInit) => {
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    const u = String(url);
    if (u === JEV) {
      jev.push({ method: "jev", headers, body });
      if (opts.jevStatus) return json({}, opts.jevStatus);
      const questions = body.questions as Record<string, { type: string }>;
      if (questions.document) return json({ answers: { document: { choice: "D1", probabilities: { D1: 0.8, D2: 0.15, D9: 0.05 } } } });
      return json({ answers: Object.fromEntries(Object.keys(questions).map((ref) => [ref, { score: ref === "P1" ? 3 : 0.5 }])) });
    }
    const method = u.split("/").pop() ?? "";
    server.push({ method, headers, body });
    switch (method) {
      case "ClaimKbSearch":
        return json({ workId: "w1", query: "pha cà phê thế nào", documents, msLeft: 3500, validForMs: 500 });
      case "GetKbSearchPassages":
        return json({
          passages: [
            { ref: "P1", title: "Cách pha cà phê phin", heading: "Pha", text: "Ủ 30 giây rồi rót" },
            { ref: "P2", title: "Cách pha cà phê phin", heading: "Chuẩn bị", text: "Xay hạt vừa" },
          ],
        });
      case "PutKbSearchResult":
        return json({});
    }
    return json({ code: "not_found", message: "no such method" }, 404);
  }) as typeof fetch;
  return { fetch: fn, server, jev };
}

function deps(fetchFn: typeof fetch, over: Partial<KbMeaningDeps> = {}): KbMeaningDeps & { lines: string[] } {
  const lines: string[] = [];
  return {
    keySet: () => true,
    key: async () => KEY,
    enabled: () => true,
    secret: () => SECRET,
    token: async () => TOKEN,
    log: (l) => lines.push(l),
    fetch: fetchFn,
    jevUrl: JEV,
    lines,
    ...over,
  };
}

describe("search by meaning on the machine", () => {
  it("claims with both credentials, asks Jev twice with the key only, and puts back the passages that answer", async () => {
    const s = fakeServices();
    await runOneSearch(deps(s.fetch));
    expect(s.server.map((c) => c.method)).toEqual(["ClaimKbSearch", "GetKbSearchPassages", "PutKbSearchResult"]);
    for (const c of s.server) {
      expect(c.headers.authorization).toBe(`Bearer ${SECRET}`);
      expect(c.headers["x-account-token"]).toBe(TOKEN);
    }
    // D9 was never sent: only the documents of the claim are asked for.
    expect(s.server[1]?.body).toEqual({ workId: "w1", refs: ["D1", "D2"] });
    expect(s.server[2]?.body).toEqual({ workId: "w1", hits: [{ ref: "P1", relevance: 1 }] });
    expect(s.jev).toHaveLength(2);
    for (const c of s.jev) {
      expect(c.headers.authorization).toBe(`Bearer ${KEY}`);
      expect(JSON.stringify(c.body)).not.toContain(SECRET);
      expect(JSON.stringify(c.body)).not.toContain(TOKEN);
    }
    expect(JSON.stringify(s.server)).not.toContain(KEY);
  });

  it("never sends a document that looks like it holds a secret to Jev", async () => {
    const leak = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
    const s = fakeServices({ documents: [{ ref: "D1", title: "Khoá", summary: `token ${leak}` }] });
    await runOneSearch(deps(s.fetch));
    expect(s.jev).toHaveLength(0);
    expect(s.server.at(-1)).toMatchObject({ method: "PutKbSearchResult", body: { workId: "w1", hits: [] } });
  });

  it("ends the search as failed when Jev fails, without quoting the service", async () => {
    const s = fakeServices({ jevStatus: 401 });
    const d = deps(s.fetch);
    await runOneSearch(d);
    expect(s.server.at(-1)).toMatchObject({ method: "PutKbSearchResult", body: { workId: "w1", failed: true } });
    expect(d.lines.join("\n")).not.toContain(KEY);
  });

  it("reads the claim again before Jev when it got old", async () => {
    const s = fakeServices();
    let t = 0;
    // Each clock read moves 600 ms: the claim is past its 500 ms when checked.
    await runOneSearch(deps(s.fetch, { now: () => (t += 600) }));
    expect(s.server.filter((c) => c.method === "ClaimKbSearch").map((c) => c.body)).toEqual([{}, { workId: "w1" }]);
  });

  it("asks nothing of the server when the sign-in cannot be read", async () => {
    const s = fakeServices();
    const d = deps(s.fetch, {
      token: async () => {
        throw new Error("signed out");
      },
    });
    await runOneSearch(d);
    expect(s.server).toHaveLength(0);
    expect(d.lines[0]).toContain("could not be read");
  });
});
