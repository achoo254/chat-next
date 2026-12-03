/**
 * Tickets of the AI sessions tunelo opens. A session presents its ticket to
 * the service's MCP endpoint (`TUNELO_MCP_HTTP_TICKET` in the AI's
 * environment) or hands it to its `tunelo mcp` (`TUNELO_MCP_TICKET`), so the
 * service knows which session a tool call comes from. A ticket never turns
 * into a token of an app, but it is a bearer: whoever holds it runs the
 * session's read tools, and its writes once approved on the device. It ends
 * with the session.
 *
 * Tickets are kept by their SHA-256 only, so the ticket of an AI's CLI in a
 * terminal, which outlives a restart of the service, can be taken back from
 * the thread's record (ticketHash) without the ticket itself ever being
 * written down.
 */
import { createHash, randomBytes } from "node:crypto";
import type { WriteCard } from "../providers/types.ts";

/** What a session needs to start tunelo's MCP, and to have its writes approved. */
export interface SessionMcp {
	ticket: string;
	/** tunelo's config folder, for the `tunelo mcp` the session starts. */
	configDir: string;
	/**
	 * The service's own MCP endpoint (session-mcp-http.ts): the session connects
	 * there instead of starting `tunelo mcp`; absent where it does not serve one.
	 */
	url?: string;
	/** The user approved this call of a write tool on the device: the service lets it run once. */
	approveWrite(exposed: string, input: Record<string, unknown>): void;
	/** What a write's approval card shows (recipient, URL); undefined for a call that is no write of tunelo's MCP. */
	describeWrite(exposed: string, input: Record<string, unknown>): Promise<WriteCard | undefined>;
	/** What happened in the tunelo browser that the AI hears with its next tool result, taken once. */
	browserNotices?: () => string[];
	/** Advisor may be asked in this session now: its advisor_weigh calls go on without an approval card. */
	advisorAllowed?: () => boolean;
	/**
	 * The turn is about to end: what to tell the AI when automatic Advisor was on all
	 * along and it never asked for next steps (it goes on, once); undefined to let it end.
	 */
	advisorStop?: () => string | undefined;
	/** The session is an Advisor thread's: its `tunelo mcp` offers Advisor's tools only (TUNELO_MCP_ADVISOR). */
	advisorSession?: boolean;
	/** The ticket offers advisor_weigh and nothing else (a terminal's CLI): its `tunelo mcp` lists that tool only (TUNELO_MCP_ADVISOR_WEIGH). */
	advisorWeighOnly?: boolean;
}

/** A session's MCP, with the end of its ticket (when the session ends). */
export interface SessionMcpLease extends SessionMcp {
	release(): void;
}

export const TICKET_ENV = "TUNELO_MCP_TICKET";
/**
 * The ticket in the AI's own environment for the service's MCP endpoint,
 * which its MCP config names as `${TUNELO_MCP_HTTP_TICKET}`. Not TICKET_ENV:
 * a `tunelo mcp` the user added to the CLI inherits the AI's environment
 * and must not take the session's ticket for its own.
 */
export const HTTP_TICKET_ENV = "TUNELO_MCP_HTTP_TICKET";
/** Set ("1") for an Advisor thread's `tunelo mcp`: it lists Advisor's tools and nothing else. */
export const ADVISOR_MCP_ENV = "TUNELO_MCP_ADVISOR";
/** Set ("1") for the `tunelo mcp` of a CLI in a terminal: it lists advisor_weigh and nothing else. */
export const ADVISOR_WEIGH_MCP_ENV = "TUNELO_MCP_ADVISOR_WEIGH";

/**
 * What a ticket offers: every tool of a session tunelo opened ("session"),
 * advisor_weigh alone ("advisor-weigh": the AI's own CLI in a terminal,
 * which gets no browser, Chat or Localman tools), or the read tools
 * of a reply analysis and nothing else ("read-only", read-only-scope.ts).
 */
export type TicketScope = "session" | "advisor-weigh" | "read-only";

/** How a ticket is known on disk and in memory: its SHA-256, hex. */
export function ticketHash(ticket: string): string {
	return createHash("sha256").update(ticket).digest("hex");
}

const HASH = /^[0-9a-f]{64}$/;

type Owner = { label: string; scope: TicketScope; /** The ticket itself, once presented (restored tickets start without). */ ticket?: string };

export class SessionTickets {
	private readonly owners = new Map<string, Owner>();

	/** A new ticket (256 bits) for the session `label` names. */
	issue(label: string, scope: TicketScope = "session"): string {
		const ticket = randomBytes(32).toString("base64url");
		this.owners.set(ticketHash(ticket), { label, scope, ticket });
		return ticket;
	}

	/**
	 * A ticket issued before the service restarted, known by its hash, live
	 * again for the session `label` names. False for what is not a hash.
	 */
	restore(hash: string, label: string, scope: TicketScope): boolean {
		if (!HASH.test(hash)) return false;
		const known = this.owners.get(hash);
		this.owners.set(hash, { label, scope, ...(known?.ticket ? { ticket: known.ticket } : {}) });
		return true;
	}

	private find(ticket: string): Owner | undefined {
		const owner = this.owners.get(ticketHash(ticket));
		if (owner && owner.ticket === undefined) owner.ticket = ticket;
		return owner;
	}

	/** The session of a live ticket. */
	owner(ticket: string): string | undefined {
		return this.find(ticket)?.label;
	}

	/** What a live ticket offers; undefined for an unknown or ended one. */
	scope(ticket: string): TicketScope | undefined {
		return this.find(ticket)?.scope;
	}

	/** The ticket of a live hash once it was presented; undefined before, or for an ended one. */
	ticketOf(hash: string): string | undefined {
		return this.owners.get(hash)?.ticket;
	}

	revoke(ticket: string): void {
		this.owners.delete(ticketHash(ticket));
	}

	/** Ends a ticket known by its hash. */
	revokeHash(hash: string): void {
		this.owners.delete(hash);
	}
}
