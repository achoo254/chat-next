/**
 * The service's client of the Chat and Localman MCP servers (Streamable
 * HTTP). It adds the account's token of the app to every request, lists
 * the tools a group allows (cached ten minutes) and runs them, under the
 * server's own names (`kb_search` for the Knowledge Base's `search`). A
 * group that needs scopes in the token (the Knowledge Base in Chat) has the
 * real token's scopes checked first: without them nothing is sent, and the
 * answer names the scope and `tunelo login`. Only tool results leave it:
 * never a token, which it also cuts out of any result that would echo one.
 */
import {
	Client,
	InsufficientScopeError,
	SdkError,
	SdkErrorCode,
	StreamableHTTPClientTransport,
	UnauthorizedError,
} from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/server";
import {
	type AppName,
	ResourceNotGrantedError,
	SessionExpiredError,
	appResources,
	identitySession,
} from "../identity/session.ts";
import { AGENT_VERSION } from "../version.ts";
import { type GroupName, type ToolAnnotations, type ToolGroup, groupToolName, serverToolName } from "./groups.js";
import { failure } from "./mcp-result.js";
import { redact, redactMessage } from "./redact.js";

/** How the service reaches an app's MCP server as the signed-in account. */
export interface RemoteAccess {
	/** The app's MCP endpoint, which is also its resource (the token `aud`). */
	endpoint(app: AppName): string;
	token(app: AppName): Promise<string>;
	/** The server refused `token` before it expired: the next token() refreshes. */
	forget(app: AppName, token: string): Promise<void>;
	/** Who is signed in ("" for nobody): tool lists are kept per account. */
	account(): string;
	/**
	 * The `required` scopes the app's real access token lacks (after one refresh); [] when it has them all.
	 * Absent: scopes are not checked here (the server still refuses).
	 */
	missingScopes?(app: AppName, required: readonly string[]): Promise<string[]>;
}

const NOT_SIGNED_IN = "This machine is not signed in: run `tunelo login` on it.";

/** Access with this machine's sign-in (identity/session.ts). */
export function identityAccess(dir: string): RemoteAccess {
	const session = identitySession(dir);
	const resource = (app: AppName): string => {
		const info = session.info();
		if (!info) throw new SessionExpiredError(NOT_SIGNED_IN);
		return appResources(info.issuer)[app];
	};
	return {
		endpoint: resource,
		token: (app) => session.getAppToken(app),
		forget: (app, token) => session.forgetAccessToken(resource(app), token),
		account: () => {
			const info = session.info();
			return info ? `${info.issuer} ${info.sub}` : "";
		},
		missingScopes: (app, required) => session.missingScopes(app, required),
	};
}

/** A remote tool as `tunelo mcp` lists it, under the server's own name. */
export interface RemoteTool {
	name: string;
	title?: string;
	description: string;
	/** JSON Schema of the arguments, as the server advertises it. */
	inputSchema: Record<string, unknown>;
	annotations?: ToolAnnotations;
}

export interface RemoteProxyOptions {
	now?: () => number;
	/** Bound on connecting plus listing, so a server down does not hold a session's start. */
	listTimeoutMs?: number;
	/** Bound on one tool call (a Localman request may take two minutes). */
	callTimeoutMs?: number;
}

const LIST_TTL_MS = 10 * 60_000;
const MAX_LIST_PAGES = 5;
/** A server that could not list its tools is not asked again for this long. */
const LIST_FAILURE_TTL_MS = 30_000;
/** Tokens sent are remembered this long, to cut them out of anything a server echoes. */
const SENT_TOKEN_TTL_MS = 24 * 60 * 60_000;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** What the user calls each group's app, for the one message a person is told to act on. */
const PRODUCT: Readonly<Record<GroupName, string>> = { tunnel: "Tunelo", chat: "the Chat app", localman: "Localman", kb: "Knowledge Base", hanhtrinh: "Hành Trình" };

/** How long a token found lacking scopes is believed, so that calls in a row do not each refresh the grant. */
const LACKING_TTL_MS = 30_000;

/**
 * The machine's sign-in does not cover a group's tools: it does not hold the
 * app's resource (signed in before the app joined it), or the app's token
 * lacks the scopes they need (`missing`; a grant keeps the scopes it was
 * approved with). Its tools say so, and no request is made.
 */
export class AppNotGrantedError extends Error {
	constructor(
		readonly group: GroupName,
		readonly missing: readonly string[] = [],
	) {
		const name = PRODUCT[group];
		super(
			missing.length === 0
				? `This machine's sign-in does not cover ${name} yet: run \`tunelo login\` on the machine, then try again. ` +
						`Máy này chưa được cấp quyền ${name}: chạy \`tunelo login\` trên máy rồi thử lại.`
				: `This machine's sign-in lacks ${missing.join(" ")} for ${name}: run \`tunelo login\` once on the machine (it asks again for everything tunelo needs), then try again. ` +
						`Máy này thiếu quyền ${missing.join(" ")} cho ${name}: chạy \`tunelo login\` một lần trên máy rồi thử lại.`,
		);
		this.name = "AppNotGrantedError";
	}
}

function explain(app: AppName, err: unknown): string {
	// The app's id, not its product name (that one belongs to the brand package).
	const server = `the ${app} MCP server`;
	if (err instanceof InsufficientScopeError) {
		return `This machine's sign-in does not allow this ${app} tool: run \`tunelo login\` on it again.`;
	}
	if (err instanceof SdkError && err.code === SdkErrorCode.ClientHttpForbidden) {
		return `${server} refused this tool for this machine's sign-in: run \`tunelo login\` on it again.`;
	}
	if (err instanceof UnauthorizedError || (err instanceof SdkError && err.code === SdkErrorCode.ClientHttpAuthentication)) {
		return `${server} did not accept this machine's sign-in: run \`tunelo login\` on it again.`;
	}
	if (err instanceof SessionExpiredError || err instanceof ResourceNotGrantedError) return err.message;
	const message = err instanceof Error ? err.message : String(err);
	return `${server} could not be reached: ${message}`;
}

/**
 * Who a Knowledge Base call is for: an AI session tunelo opened, an AI in a
 * terminal (no ticket), or the machine's own work. Chat only sorts its read
 * counts by it (server/internal/chatmcp/kb_read_counts.go).
 */
export type KbCaller = "session" | "terminal" | "machine";
const KB_CALLER_META = "tunelo/caller";

/** One connected client per app. */
interface Connection {
	client: Client;
}

export class RemoteProxy {
	private readonly lists = new Map<string, { at: number; tools: RemoteTool[] } | { at: number; failure: Error }>();
	private readonly loading = new Map<string, Promise<RemoteTool[]>>();
	private readonly connections = new Map<AppName, Promise<Connection>>();
	/** Every token sent, until when it is still cut out of answers. */
	private readonly sent = new Map<string, number>();
	/** Scopes found lacking, by app, account and the scopes asked for: believed LACKING_TTL_MS. */
	private readonly lacking = new Map<string, { at: number; missing: string[] }>();
	private readonly now: () => number;
	private readonly listTimeoutMs: number;
	private readonly callTimeoutMs: number;

	constructor(
		private readonly access: RemoteAccess,
		options: RemoteProxyOptions = {},
	) {
		this.now = options.now ?? Date.now;
		this.listTimeoutMs = options.listTimeoutMs ?? 5_000;
		this.callTimeoutMs = options.callTimeoutMs ?? 150_000;
	}

	/** Any text bound for an agent: without the tokens sent, JWTs or Bearer values. */
	redact(text: string): string {
		const at = this.now();
		for (const [token, until] of this.sent) if (until <= at) this.sent.delete(token);
		return redact(text, this.sent.keys());
	}

	private failed(group: ToolGroup, err: unknown): Error {
		if (err instanceof AppNotGrantedError) return err;
		if (notGranted(err)) return new AppNotGrantedError(group.name);
		return new Error(redactMessage(explain(group.app, err), this.sent.keys()));
	}

	/**
	 * Throws AppNotGrantedError naming the scopes the app's real token lacks for
	 * `tool` of `group` (its `write` scopes for a write, else its `read` ones;
	 * `read` for listing). Nothing to check for a group that needs none.
	 */
	private async checkScopes(group: ToolGroup, tool?: string): Promise<void> {
		const scopes = group.tokenScopes;
		const missingScopes = this.access.missingScopes?.bind(this.access);
		if (!scopes || !missingScopes) return;
		const required = tool !== undefined && scopes.writeScoped.includes(tool) ? scopes.write : scopes.read;
		const key = `${group.app}\n${this.access.account()}\n${required.join(" ")}`;
		const known = this.lacking.get(key);
		let missing: string[];
		if (known && this.now() - known.at < LACKING_TTL_MS) missing = known.missing;
		else {
			missing = await missingScopes(group.app, required);
			if (missing.length > 0) this.lacking.set(key, { at: this.now(), missing });
			else this.lacking.delete(key);
		}
		if (missing.length > 0) throw new AppNotGrantedError(group.name, missing);
	}

	/** The group's tools the server offers this account, among those the group allows. */
	tools(group: ToolGroup): Promise<RemoteTool[]> {
		const key = `${group.name}\n${this.access.account()}`;
		const cached = this.lists.get(key);
		if (cached && "failure" in cached && this.now() - cached.at < LIST_FAILURE_TTL_MS) return Promise.reject(cached.failure);
		if (cached && "tools" in cached && this.now() - cached.at < LIST_TTL_MS) return Promise.resolve(cached.tools);
		const pending = this.loading.get(key);
		if (pending) return pending;
		const load = this.fetchTools(group).then(
			(tools) => {
				this.lists.set(key, { at: this.now(), tools });
				return tools;
			},
			(err: unknown) => {
				const failure = err instanceof Error ? err : new Error(String(err));
				this.lists.set(key, { at: this.now(), failure });
				throw failure;
			},
		);
		const tracked = load.finally(() => this.loading.delete(key));
		this.loading.set(key, tracked);
		return tracked;
	}

	/** Runs `tool` of `group` on its server for `caller`; a failure comes back as a tool error. */
	async call(group: ToolGroup, tool: string, args: Record<string, unknown>, caller: KbCaller = "machine"): Promise<CallToolResult> {
		if (!group.allowedTools.includes(tool)) return failure(new Error(`${tool} is not a tool tunelo offers`));
		return this.run(group, tool, args, (text) => this.redact(text), caller);
	}

	/**
	 * Runs a read of the group as the server answers it, unredacted, for the service itself: the memory check puts
	 * back the lines an agent read masked (kb-memory-card.ts). Its answer must never reach an agent or a log.
	 */
	async readUnredacted(group: ToolGroup, tool: string, args: Record<string, unknown>): Promise<CallToolResult> {
		if (!group.allowedTools.includes(tool)) return failure(new Error(`${tool} is not a tool tunelo offers`));
		return this.run(group, tool, args, (text) => text);
	}

	/**
	 * Runs one of the group's internal tools (ToolGroup.internalTools) for the
	 * service itself. Its answer is not redacted (an upload's signed URLs
	 * carry their token): it must never reach an agent or a log.
	 */
	async callInternal(group: ToolGroup, tool: string, args: Record<string, unknown>): Promise<CallToolResult> {
		if (!group.internalTools?.includes(tool)) return failure(new Error(`${tool} is not an internal tool of ${group.name}`));
		return this.run(group, tool, args, (text) => text);
	}

	/** Calls `tool` on the group's server: its text answers through `clean`, a failure as a tool error. */
	private async run(group: ToolGroup, tool: string, args: Record<string, unknown>, clean: (text: string) => string, caller: KbCaller = "machine"): Promise<CallToolResult> {
		try {
			await this.checkScopes(group, tool);
			const result = await this.withClient(group, this.callTimeoutMs, (client) =>
				client.callTool(
					{ name: serverToolName(group, tool), arguments: args, ...(group.name === "kb" ? { _meta: { [KB_CALLER_META]: caller } } : {}) },
					{ timeout: this.callTimeoutMs },
				),
			);
			const content = Array.isArray(result.content) ? result.content : [];
			const texts = content.flatMap((item) =>
				isRecord(item) && item.type === "text" && typeof item.text === "string" ? [{ type: "text" as const, text: clean(item.text) }] : [],
			);
			return { content: texts, ...(result.isError === true ? { isError: true } : {}) };
		} catch (err) {
			return failure(this.failed(group, err));
		}
	}

	/** Closes every connection; the next call opens a new one. */
	async close(): Promise<void> {
		const open = [...this.connections.values()];
		this.connections.clear();
		await Promise.all(open.map((p) => p.then((c) => c.client.close()).catch(() => undefined)));
	}

	private async fetchTools(group: ToolGroup): Promise<RemoteTool[]> {
		try {
			await this.checkScopes(group);
			return await this.withClient(group, this.listTimeoutMs, async (client) => {
				const listed: RemoteTool[] = [];
				let cursor: string | undefined;
				for (let page = 0; page < MAX_LIST_PAGES; page++) {
					const answer = await client.listTools(cursor ? { cursor } : undefined, { timeout: this.listTimeoutMs });
					for (const tool of answer.tools) {
						const name = groupToolName(group, tool.name);
						if (name === undefined) continue;
						const schema = isRecord(tool.inputSchema) ? tool.inputSchema : { type: "object" };
						listed.push({
							name,
							...(tool.title ? { title: this.redact(tool.title) } : {}),
							description: this.redact(tool.description ?? ""),
							// tunelo sets op_id itself (op-log.ts): the agent does not see it.
							inputSchema: group.opIdTools?.includes(name) ? withoutProperty(schema, "op_id") : schema,
							...(tool.annotations ? { annotations: pickAnnotations(tool.annotations) } : {}),
						});
					}
					cursor = answer.nextCursor;
					if (!cursor) break;
				}
				return listed;
			});
		} catch (err) {
			throw this.failed(group, err);
		}
	}

	/** Runs `use` on the app's client, connecting first; a failed client is dropped. */
	private async withClient<T>(group: ToolGroup, connectTimeoutMs: number, use: (client: Client) => Promise<T>): Promise<T> {
		const { app } = group;
		let pending = this.connections.get(app);
		if (!pending) {
			pending = this.connect(group, connectTimeoutMs);
			this.connections.set(app, pending);
		}
		let connection: Connection | undefined;
		try {
			connection = await pending;
			return await use(connection.client);
		} catch (err) {
			// A refused or broken connection: the next call starts a new one.
			if (this.connections.get(app) === pending) this.connections.delete(app);
			void connection?.client.close().catch(() => undefined);
			throw err;
		}
	}

	private async connect(group: ToolGroup, timeoutMs: number): Promise<Connection> {
		const { app } = group;
		// The resource is the endpoint without the query: the token's `aud` stays the same.
		const url = new URL(this.access.endpoint(app));
		for (const [name, value] of Object.entries(group.serverQuery ?? {})) url.searchParams.set(name, value);
		// The token each answer was asked with: a 401 forgets exactly that one,
		// never the fresh token another call already got.
		const askedWith = new WeakMap<Response, string>();
		const transport = new StreamableHTTPClientTransport(url, {
			authProvider: {
				token: async () => {
					const token = await this.access.token(app);
					this.sent.set(token, this.now() + SENT_TOKEN_TTL_MS);
					return token;
				},
				// Refreshed once; a second 401 fails the request.
				onUnauthorized: async ({ response }) => {
					const token = askedWith.get(response);
					if (token) await this.access.forget(app, token);
				},
			},
			fetch: async (url, init) => {
				const response = await fetch(url, init);
				const bearer = new Headers(init?.headers).get("authorization")?.replace(/^Bearer\s+/i, "");
				if (bearer) askedWith.set(response, bearer);
				return response;
			},
			onInsufficientScope: "throw",
		});
		const client = new Client({ name: "tunelo", version: AGENT_VERSION });
		await client.connect(transport, { timeout: timeoutMs });
		return { client };
	}
}

/** A ResourceNotGrantedError, as thrown or as the cause the MCP client wrapped it in. */
function notGranted(err: unknown): boolean {
	for (let e: unknown = err, depth = 0; e instanceof Error && depth < 5; e = e.cause, depth++) {
		if (e instanceof ResourceNotGrantedError) return true;
	}
	return false;
}

/** A JSON Schema of an object without one of its properties. */
function withoutProperty(schema: Record<string, unknown>, name: string): Record<string, unknown> {
	if (!isRecord(schema.properties) || !(name in schema.properties)) return schema;
	const properties = Object.fromEntries(Object.entries(schema.properties).filter(([key]) => key !== name));
	const required = Array.isArray(schema.required) ? schema.required.filter((r) => r !== name) : undefined;
	return { ...schema, properties, ...(required ? { required } : {}) };
}

function pickAnnotations(a: Record<string, unknown>): ToolAnnotations {
	const out: ToolAnnotations = {};
	for (const key of ["readOnlyHint", "destructiveHint", "idempotentHint", "openWorldHint"] as const) {
		if (typeof a[key] === "boolean") out[key] = a[key];
	}
	return out;
}
