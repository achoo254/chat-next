// `tunelo config hosts [list|add|remove]`: domains the tunelo browser opens at
// a chosen IP address instead of asking DNS (remote-browser/browser-hosts.ts).
//
// Adding one asks the person at a terminal to type "yes": a domain sent to
// the wrong server gets the sign-ins typed there, so an AI client's shell
// tool or a script cannot add one (the same speed bump as
// `config mcp-local-writes`). Listing and removing always work.
import { join } from "node:path";
import type { Command } from "commander";
import { configDir } from "../config.ts";
import { type BrowserHost, BrowserHosts, parseHost, parseIp, readCertificate, type SiteCertificate } from "../remote-browser/browser-hosts.ts";
import { profileDir, runningBrowser, stopBrowser } from "../remote-browser/browser-profile.ts";
import { AuditLog } from "../safety/audit-log.ts";
import { processTerminal, type Terminal } from "./mcp-local-writes.ts";

type Exits = <A extends unknown[]>(run: (...args: A) => Promise<number>) => (...args: A) => Promise<void>;

export const HOSTS_NEEDS_TERMINAL =
	"tunelo: sending a domain to another address needs a person at a terminal. Run `tunelo config hosts add <domain> <ip>` yourself in a terminal window (not from an AI client, a script or a pipe) and type yes when asked.";

const USAGE = "use `tunelo config hosts`, `tunelo config hosts add <domain> <ip>` or `tunelo config hosts remove <domain>`";

export interface BrowserHostsDeps {
	dir: string;
	term: Terminal;
	certificate: (host: string, ip: string) => Promise<SiteCertificate>;
	browser: { running(): Promise<boolean>; stop(): Promise<unknown> };
}

const describe = (h: BrowserHost) => `  ${h.host} -> ${h.ip}${h.certKey ? "  (certificate accepted by its key)" : ""}`;

async function agrees(term: Terminal, question: string): Promise<boolean> {
	return (await term.ask(question).catch(() => "")).trim().toLowerCase() === "yes";
}

/** Runs the command; returns the exit code. */
export async function runBrowserHosts(action: string | undefined, args: readonly string[], deps: BrowserHostsDeps): Promise<number> {
	const chosen = (action ?? "list").toLowerCase();
	const [host, ip] = args;
	if (chosen === "list" && args.length === 0) return list(deps);
	if (chosen === "add" && args.length === 2 && host && ip) return add(parseHost(host), parseIp(ip), deps);
	if (chosen === "remove" && args.length === 1 && host) return remove(parseHost(host), deps);
	throw new Error(USAGE);
}

function list({ dir, term }: BrowserHostsDeps): number {
	const hosts = new BrowserHosts(dir).list();
	if (hosts.length === 0) {
		term.print("The tunelo browser asks DNS for every domain (default).");
		term.print("Send one to an address of your choosing with `tunelo config hosts add <domain> <ip>` in a terminal.");
		return 0;
	}
	term.print("The tunelo browser opens these domains at a chosen address:");
	for (const h of hosts) term.print(describe(h));
	return 0;
}

async function add(host: string, ip: string, deps: BrowserHostsDeps): Promise<number> {
	const { dir, term } = deps;
	if (!term.interactive) {
		term.printError(HOSTS_NEEDS_TERMINAL);
		return 1;
	}
	if (!(await agrees(term, `The tunelo browser would open ${host} at ${ip}, and that server gets whatever is typed there, passwords included. Type "yes" to go on: `))) {
		term.print("Nothing changed.");
		return 1;
	}
	const entry: BrowserHost = { host, ip };
	const cert = await deps.certificate(host, ip);
	if (cert.state === "none") term.print(`No certificate could be read at ${ip} port 443 (${cert.reason}). Run this again if the site gets one the browser does not trust.`);
	if (cert.state === "untrusted") {
		term.print(`The certificate there is not trusted (${cert.reason}):`);
		for (const line of [`subject: ${cert.subject}`, `issuer:  ${cert.issuer}`, `ends:    ${cert.validTo}`, `key:     sha256/${cert.certKey}`]) term.print(`  ${line}`);
		if (await agrees(term, 'The tunelo browser would accept this one key, on any site that shows it. Accept it only if the server is yours. Type "yes" to accept: ')) entry.certKey = cert.certKey;
		else term.print("The certificate is not accepted: the browser will refuse the page over HTTPS.");
	}
	await new BrowserHosts(dir).put(entry);
	log(dir, host, `add ${ip}${entry.certKey ? ` sha256/${entry.certKey}` : ""}`);
	term.print("Added:");
	term.print(describe(entry));
	await applyNow(deps);
	return 0;
}

async function remove(host: string, deps: BrowserHostsDeps): Promise<number> {
	if (!(await new BrowserHosts(deps.dir).remove(host))) {
		deps.term.printError(`tunelo: ${host} is not in the list (\`tunelo config hosts\` shows it)`);
		return 1;
	}
	log(deps.dir, host, "remove");
	deps.term.print(`Removed: the tunelo browser asks DNS for ${host} again.`);
	await applyNow(deps);
	return 0;
}

/** The browser reads the list when it starts: offers to close a running one. */
async function applyNow({ term, browser }: BrowserHostsDeps): Promise<void> {
	if (!(await browser.running())) return;
	if (term.interactive && (await agrees(term, 'The tunelo browser is running and takes the change at its next start. Type "yes" to close it now (its open pages close, sign-ins stay): '))) {
		await browser.stop();
		term.print("Closed. It starts again the next time you or Claude open it.");
		return;
	}
	term.print("The change applies the next time the tunelo browser starts.");
}

function log(dir: string, host: string, detail: string): void {
	new AuditLog(join(dir, "audit.jsonl")).write({ device: "local", action: "browser_hosts", path: host, detail });
}

/** Adds `hosts` under `tunelo config`. */
export function registerBrowserHostsCommand(config: Command, exits: Exits): void {
	config
		.command("hosts [action] [args...]", { hidden: true })
		.description("domains the tunelo browser opens at a chosen IP address instead of asking DNS: add <domain> <ip> (asks in a terminal), remove <domain>; no action lists them")
		.action(
			exits((action: string | undefined, args: string[]) => {
				const dir = configDir();
				const profile = profileDir(dir);
				return runBrowserHosts(action, args, {
					dir,
					term: processTerminal(),
					certificate: readCertificate,
					browser: { running: async () => (await runningBrowser(profile)) !== undefined, stop: () => stopBrowser(profile) },
				});
			}),
		);
}
