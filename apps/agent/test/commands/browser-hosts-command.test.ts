// `tunelo config hosts`: a domain goes to a chosen address only for a person
// at a terminal who types yes, and an untrusted certificate only by its key.
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:tls";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { type BrowserHostsDeps, HOSTS_NEEDS_TERMINAL, runBrowserHosts } from "../../src/commands/browser-hosts.ts";
import { BROWSER_HOSTS_FILE, browserHostArgs, BrowserHosts, parseHost, parseIp, readCertificate, type SiteCertificate } from "../../src/remote-browser/browser-hosts.ts";
import { browserArgs } from "../../src/remote-browser/browser-profile.ts";

const KEY = `${"A".repeat(43)}=`;
const UNTRUSTED: SiteCertificate = { state: "untrusted", reason: "SELF_SIGNED", certKey: KEY, subject: "CN=x", issuer: "CN=ca", validTo: "2027" };

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "tunelo-hosts-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function setup(answers: string[], opts: { interactive?: boolean; cert?: SiteCertificate; running?: boolean } = {}) {
	const out: string[] = [];
	const err: string[] = [];
	const seen = { asked: 0, probed: 0, stopped: 0 };
	const deps: BrowserHostsDeps = {
		dir,
		term: {
			interactive: opts.interactive ?? true,
			ask: async () => {
				seen.asked++;
				return answers.shift() ?? "";
			},
			print: (l) => void out.push(l),
			printError: (l) => void err.push(l),
		},
		certificate: async () => {
			seen.probed++;
			return opts.cert ?? { state: "trusted" };
		},
		browser: { running: async () => opts.running ?? false, stop: async () => void seen.stopped++ },
	};
	return { deps, out, err, seen };
}
const audit = () => readFileSync(join(dir, "audit.jsonl"), "utf8");
const kept = () => new BrowserHosts(dir).list();

describe("tunelo config hosts", () => {
	test("add without a terminal is refused before asking or connecting", async () => {
		const { deps, err, seen } = setup(["yes"], { interactive: false });
		expect(await runBrowserHosts("add", ["mail.example.com", "192.0.2.1"], deps)).toBe(1);
		expect(err).toEqual([HOSTS_NEEDS_TERMINAL]);
		expect(seen).toEqual({ asked: 0, probed: 0, stopped: 0 });
		expect(kept()).toEqual([]);
	});

	test("anything but yes adds nothing", async () => {
		const { deps, seen } = setup(["y"]);
		expect(await runBrowserHosts("add", ["mail.example.com", "192.0.2.1"], deps)).toBe(1);
		expect(seen.probed).toBe(0);
		expect(kept()).toEqual([]);
	});

	test("add keeps the domain, replaces its old address and logs the consent", async () => {
		await runBrowserHosts("add", ["Mail.Example.com", "192.0.2.1"], setup(["yes"]).deps);
		expect(await runBrowserHosts("add", ["mail.example.com", "192.0.2.2"], setup(["yes"]).deps)).toBe(0);
		expect(kept()).toEqual([{ host: "mail.example.com", ip: "192.0.2.2" }]);
		expect(audit()).toMatch(/"action":"browser_hosts","path":"mail.example.com","detail":"add 192.0.2.2"/);
	});

	test("an untrusted certificate is accepted only after its own yes", async () => {
		await runBrowserHosts("add", ["a.example.com", "192.0.2.1"], setup(["yes", "no"], { cert: UNTRUSTED }).deps);
		expect(kept()).toEqual([{ host: "a.example.com", ip: "192.0.2.1" }]);
		await runBrowserHosts("add", ["a.example.com", "192.0.2.1"], setup(["yes", "yes"], { cert: UNTRUSTED }).deps);
		expect(kept()).toEqual([{ host: "a.example.com", ip: "192.0.2.1", certKey: KEY }]);
	});

	test("remove and the list need no terminal; a running browser is left alone then", async () => {
		await new BrowserHosts(dir).put({ host: "a.example.com", ip: "192.0.2.1" });
		const listed = setup([], { interactive: false });
		expect(await runBrowserHosts(undefined, [], listed.deps)).toBe(0);
		expect(listed.out.join("\n")).toContain("a.example.com -> 192.0.2.1");
		const { deps, seen } = setup([], { interactive: false, running: true });
		expect(await runBrowserHosts("remove", ["a.example.com"], deps)).toBe(0);
		expect(seen.stopped).toBe(0);
		expect(kept()).toEqual([]);
		expect(await runBrowserHosts("remove", ["a.example.com"], deps)).toBe(1);
	});

	test("a running browser closes only when the person says so", async () => {
		const no = setup(["yes", ""], { running: true });
		await runBrowserHosts("add", ["a.example.com", "192.0.2.1"], no.deps);
		expect(no.seen.stopped).toBe(0);
		const yes = setup(["yes", "yes"], { running: true });
		await runBrowserHosts("add", ["a.example.com", "192.0.2.1"], yes.deps);
		expect(yes.seen.stopped).toBe(1);
	});

	test("wrong usage is an error", async () => {
		await expect(runBrowserHosts("add", ["a.example.com"], setup([]).deps)).rejects.toThrow(/tunelo config hosts/);
		await expect(runBrowserHosts("maybe", [], setup([]).deps)).rejects.toThrow(/tunelo config hosts/);
	});
});

describe("domains of the tunelo browser", () => {
	test("only a bare domain and a plain IP are taken", () => {
		expect(parseHost("OxMail.Example.com")).toBe("oxmail.example.com");
		for (const bad of ["https://a.example.com", "a.example.com:8443", "a.example.com/x", "*.example.com", "a.com,MAP b.com", "a.com b", "192.0.2.1", "2130706433", "localhost", ""]) expect(() => parseHost(bad), bad).toThrow();
		expect(parseIp("2001:db8::1")).toBe("2001:db8::1");
		for (const bad of ["192.0.2", "192.0.2.1:443", "example.com", "fe80::1%en0"]) expect(() => parseIp(bad), bad).toThrow();
	});

	test("they become browser flags; none leaves the command line as it was", () => {
		expect(browserHostArgs([])).toEqual([]);
		const hosts = [
			{ host: "a.example.com", ip: "192.0.2.1", certKey: KEY },
			{ host: "b.example.com", ip: "2001:db8::1", certKey: KEY },
		];
		expect(browserArgs("/x", true, "linux", hosts)).toEqual(
			expect.arrayContaining(["--host-resolver-rules=MAP a.example.com 192.0.2.1,MAP b.example.com [2001:db8::1]", `--ignore-certificate-errors-spki-list=${KEY}`]),
		);
	});

	test("a file edited into something else gives no flags", () => {
		writeFileSync(join(dir, BROWSER_HOSTS_FILE), JSON.stringify({ hosts: [{ host: "a.com,MAP * 192.0.2.9", ip: "192.0.2.1" }] }));
		expect(kept()).toEqual([]);
	});

	test("the certificate's key is read from the address, by the domain's name", async () => {
		const key = join(dir, "key.pem");
		const crt = join(dir, "crt.pem");
		execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=a.example.com", "-keyout", key, "-out", crt], { stdio: "ignore" });
		const names: unknown[] = [];
		const server = createServer({
			key: readFileSync(key),
			cert: readFileSync(crt),
			// Asked during the handshake, so before the client has its answer.
			SNICallback: (name, done) => {
				names.push(name);
				done(null);
			},
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
		const { port } = server.address() as AddressInfo;
		const spki = new X509Certificate(readFileSync(crt)).publicKey.export({ type: "spki", format: "der" });
		expect(await readCertificate("a.example.com", "127.0.0.1", port)).toMatchObject({ state: "untrusted", certKey: createHash("sha256").update(spki).digest("base64"), subject: "CN=a.example.com" });
		expect(names).toEqual(["a.example.com"]);
		await new Promise((r) => server.close(r));
		expect((await readCertificate("a.example.com", "127.0.0.1", port)).state).toBe("none");
	});
});
