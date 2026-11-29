// OneDash facts for the reply assistant: every MCP server the manifest
// declares (admin variants too), reached with its own token, but only a tool
// that is in the fixed read-only name list below. A tool a server adds later is
// never used until this list names it; a listed tool its server marks as not
// read-only is dropped.
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { z } from "zod";
import { AGENT_VERSION } from "../../version.ts";
import type { ToolRegistrar } from "../groups.ts";
import { attempt, failure } from "../mcp-result.ts";
import type { OnedashSource } from "./work-credentials.ts";

/** The only tools of those servers that may be called: reads of hosts, projects, sites, traces and changelogs. */
export const ONEDASH_READ_TOOLS: readonly string[] = [
	"list_hosts", "get_host", "get_host_metrics", "get_host_workloads", "get_agent_status",
	"list_projects", "get_project", "get_project_status", "list_sites", "get_site_info", "get_ssl_status",
	"list_cloud_servers", "get_cloud_server", "get_cloud_server_detail", "list_cloud_storages", "get_cloud_storage",
	"get_command_status", "list_alert_rules", "list_notifications", "get_storage_usage", "get_waf_status",
	"list_changelogs", "get_changelog", "get_changelog_by_version", "get_product_insight",
	"list_trace_services", "get_trace_stats", "list_trace_error_groups", "get_trace_error_group", "get_service_map", "get_latency_trend",
	"admin_find_host", "admin_list_unhealthy_hosts", "admin_get_host_incident_history", "admin_get_host_metric_range",
	"admin_get_host_top_processes", "admin_list_scheduler_status", "admin_list_scheduler_logs", "admin_search_service_logs",
	"admin_search_host_logs", "admin_get_product_metrics", "admin_get_mongo_overview", "admin_get_collection_state",
	"admin_list_agent_versions", "admin_get_agent_version", "admin_list_odmcp_versions", "admin_list_changelogs",
	"admin_get_changelog", "admin_list_feedback", "admin_get_feedback", "admin_list_host_commands",
];

export const ONEDASH_TOOLS = ["onedash_tools", "onedash_call"] as const;

const TIMEOUT_MS = 20_000;

export interface OfferedOnedashTool {
	name: string;
	description: string;
	inputSchema: unknown;
}

/**
 * A tool of a server's list passes when its name is listed and the server does
 * not say otherwise. The name list is the guard: OneDash sends no annotations
 * today, so a missing hint is accepted, but a listed tool the server marks
 * `readOnlyHint: false` or `destructiveHint: true` is dropped.
 */
export function readOnlyOffered(tool: {
	name: string;
	annotations?: { readOnlyHint?: boolean | undefined; destructiveHint?: boolean | undefined } | undefined;
}): boolean {
	if (!ONEDASH_READ_TOOLS.includes(tool.name)) return false;
	return tool.annotations?.readOnlyHint !== false && tool.annotations?.destructiveHint !== true;
}

/** The declared servers of one run, each connected on first use and closed with the run. */
export class OnedashReader {
	private readonly clients = new Map<string, Promise<Client>>();
	private readonly offered = new Map<string, Promise<OfferedOnedashTool[]>>();

	constructor(private readonly servers: readonly OnedashSource[]) {}

	names(): string[] {
		return this.servers.map((s) => s.name);
	}

	private client(name: string): Promise<Client> {
		const server = this.servers.find((s) => s.name === name);
		if (!server) return Promise.reject(new Error(`no OneDash server ${name}; declared: ${this.names().join(", ")}`));
		let pending = this.clients.get(name);
		if (!pending) {
			const transport = new StreamableHTTPClientTransport(new URL(server.url), {
				fetch: (url, init) => {
					const headers = new Headers(init?.headers);
					headers.set("authorization", `Bearer ${server.token}`);
					return fetch(url, { ...init, headers });
				},
			});
			const client = new Client({ name: "tunelo", version: AGENT_VERSION });
			pending = client.connect(transport, { timeout: TIMEOUT_MS }).then(() => client);
			// A failed connection is tried again by the next call.
			pending.catch(() => this.clients.delete(name));
			this.clients.set(name, pending);
		}
		return pending;
	}

	/** The read-only tools a server offers (both filters applied). */
	tools(name: string): Promise<OfferedOnedashTool[]> {
		let pending = this.offered.get(name);
		if (!pending) {
			pending = this.client(name).then(async (client) => {
				const listed = await client.listTools(undefined, { timeout: TIMEOUT_MS });
				return listed.tools.filter(readOnlyOffered).map((t) => ({ name: t.name, description: t.description ?? "", inputSchema: t.inputSchema }));
			});
			pending.catch(() => this.offered.delete(name));
			this.offered.set(name, pending);
		}
		return pending;
	}

	async call(name: string, tool: string, args: Record<string, unknown>): Promise<CallToolResult> {
		const offered = await this.tools(name);
		if (!offered.some((t) => t.name === tool)) return failure(new Error(`${tool} is not a read-only tool tunelo may call on ${name}; see onedash_tools`));
		const client = await this.client(name);
		const result = await client.callTool({ name: tool, arguments: args }, { timeout: TIMEOUT_MS });
		const content = Array.isArray(result.content) ? result.content : [];
		const texts = content.flatMap((c) => (typeof c === "object" && c !== null && "type" in c && c.type === "text" && "text" in c && typeof c.text === "string" ? [{ type: "text" as const, text: c.text }] : []));
		return { content: texts, ...(result.isError === true ? { isError: true } : {}) };
	}

	async close(): Promise<void> {
		const open = [...this.clients.values()];
		this.clients.clear();
		await Promise.all(open.map((p) => p.then((c) => c.close()).catch(() => undefined)));
	}
}

/** The OneDash tools of the work facts group. */
export function registerOnedashTools(tools: ToolRegistrar, reader: OnedashReader): void {
	const servers = `Servers: ${reader.names().join(", ")}.`;
	tools.registerTool(
		"onedash_tools",
		{
			title: "OneDash read-only tools",
			description: `The read-only tools a OneDash MCP server offers here, with their arguments. ${servers}`,
			inputSchema: z.object({ server: z.string().min(1).max(64) }),
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		(args) => attempt(() => reader.tools(args.server)),
	);
	tools.registerTool(
		"onedash_call",
		{
			title: "Call a OneDash read-only tool",
			description: `Runs one read-only tool (from onedash_tools) on a OneDash MCP server. ${servers}`,
			inputSchema: z.object({ server: z.string().min(1).max(64), tool: z.string().min(1).max(100), arguments: z.record(z.string(), z.unknown()).optional() }),
			annotations: { readOnlyHint: true, openWorldHint: true },
		},
		async (args) => {
			try {
				return await reader.call(args.server, args.tool, args.arguments ?? {});
			} catch (err) {
				return failure(err);
			}
		},
	);
}
