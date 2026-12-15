// The running service: config, machine key, core, local server (the
// devices' WebSocket, and Localman's requests for localhost under
// `/.tunelo/forward`, tunnels/forward.ts), the account's trusted devices
// (device-trust.ts; a device dropped from the list loses its links at once),
// the "needs you" push decision, and the usage hints (usage/notify.ts) to
// connected devices and as a push. The account's other machines come with
// the devices: their links in are served as siblings (link/connection.ts),
// links out go through the dialer (machine-peer/dialer.ts), and a machine
// dropped from the list loses its links at once (ADR 0048).
import { CLAUDE_TIER_MODEL, ROUTER_TIMEOUT_MS, routeTier } from "./core/model-router.ts";
import { type IncomingMessage, type Server, createServer } from "node:http";
import type { Duplex } from "node:stream";
import { arch, homedir, hostname, platform, userInfo } from "node:os";
import { join } from "node:path";
import { type MessageInitShape, create } from "@bufbuild/protobuf";
import { AdvisorKeySource, type AdvisorStatusSchema, LoginState, MacFolderAccess, type MachineInfo, MachineInfoSchema, type RemoteSession, ThreadKind, ThreadState, type ThreadSummary, TurnState } from "@achoo254/chat-proto/remote/remote";
import { type KeyPair, PROTOCOL_VERSION, toBase64Url } from "@achoo254/chat-remote-protocol";
import { type WebSocket, WebSocketServer } from "ws";
import { ConfigStore, type SiblingMachine, type TrustedDevice, aiKitOf, deviceLabel, kbCurateOn, kbDistillOn, memorySyncOf } from "./config.ts";
import { DeviceTrust } from "./device-trust.ts";
import { MachineDialer } from "./machine-peer/dialer.ts";
import { type PipeDoor, openPipeDoor } from "./machine-peer/pipe-client.ts";
import { type ShellDoor, openShellDoor } from "./machine-peer/shell-client.ts";
import { MACHINE_SSH_FILE, PipeHost } from "./machine-peer/pipe-host.ts";
import { MAX_TITLE, SESSION_MESSAGES_SWITCH_FILE, SessionMessages } from "./machine-peer/session-messages.ts";
import { sessionMessagesStateBody } from "./machine-peer/session-messages-wire.ts";
import { PushCoalescer } from "./machine-peer/push-coalescer.ts";
import { hasInclude, sshPaths, tuneloSshConfig, writeTuneloSsh } from "./machine-peer/ssh-config.ts";
import { OnOffSetting } from "./on-off-setting.ts";
import { TUNNEL_SERVER } from "./tunnel.ts";
import { AgentCore, chatSessionsDir } from "./core/agent-core.ts";
import { machineKey } from "./keystore.ts";
import { AccountsStore } from "./accounts/store.ts";
import { accountListBody, readAccounts } from "./link/accounts-link.ts";
import { Connection, projectListBody } from "./link/connection.ts";
import { builtinProviders, withAccounts, withHistory } from "./providers/registry.ts";
import type { AccountScopeRef, AccountsFacet, AgentProvider, Detected } from "./providers/types.ts";
import { logFile } from "./log-tail.ts";
import { startLogRotation } from "./log-rotate.ts";
import type { McpHost } from "./mcp/mcp-host.ts";
import type { SessionMcpLease, TicketScope } from "./mcp/session-tickets.ts";
import { AuditLog } from "./safety/audit-log.ts";
import { type MacAccess, MacFolders, hasFullDiskAccess, probeInChild } from "./safety/mac-folders.ts";
import { claudeSandboxOn, sandboxApplies, sandboxProfile } from "./safety/mac-sandbox.ts";
import { defaultClaudeHome } from "./providers/claude/accounts/paths.ts";
import { isCompiled, selfCommand, supervised, termHostUnit } from "./service.ts";
import { CaptureService } from "./capture/capture-service.ts";
import { captureLangOf, hotkeyOf, readCaptureSettings, watchCaptureSettings, writeCaptureSettings } from "./capture/capture-settings.ts";
import type { TermHostUnit } from "./terminal/host-supervisor.ts";
import { ControlError } from "./terminal/host-link.ts";
import { TerminalService, aiTerminalsOf } from "./terminal/terminal-service.ts";
import { AgentUpdater } from "./agent-updater.ts";
import { installMissingCapture } from "./update.ts";
import { createSensitiveCheck } from "./safety/sensitive-paths.ts";
import { ForwardDenyList } from "./tunnels/forward-deny-ports.ts";
import { LocalForward } from "./tunnels/forward.ts";
import { ForwardSettings } from "./tunnels/forward-settings.ts";
import { AGENT_VERSION } from "./version.ts";
import { PROCESS_STARTED_AT, agentRuntimeBody } from "./agent-runtime.ts";
import type { AgentServices } from "./agent-services.ts";
import { ObservatorySwitch, observatoryRuntime } from "./observatory/observatory-switch.ts";
import type { HeldTunnel } from "./tunnels/tunnel-service.ts";
import { attachmentLimitsBody } from "./attachments/uploads.ts";
import { Projects } from "./projects/projects.ts";
import { writeCommitMessage } from "./workspace/commit-message.ts";
import { Workspaces } from "./workspace/workspaces.ts";
import { type AdvisorKeySourceName, AdvisorKeyStore } from "./advisor/advisor-key-store.ts";
import { redact } from "./mcp/redact.ts";
import { servedGroups } from "./mcp/served-groups.ts";
import { RemoteBrowser } from "./remote-browser/remote-browser.ts";
import type { QuotaVia, QuotaWindow } from "./usage/ledger.ts";
import { INTEL_TRIAGE_SCOPE } from "./mcp/read-only-scope.ts";
import { IntelTriage } from "./intel-triage/intel-triage-service.ts";
import { readOnlyRunners } from "./providers/read-only-runners.ts";
import { OpsReports, opsAccountKey } from "./usage/ops-reports.ts";
import { UsageScheduler } from "./usage/scheduler.ts";
import { type UsageHint, UsageNotifier } from "./usage/notify.ts";
import { OutcomeReader } from "./usage/outcomes.ts";
import { WorkReader } from "./usage/work.ts";
import { type RuleSwitches, ruleSwitches } from "./usage/rules.ts";
import { type UsageApi, usageApiOf, usageSuggestionBody } from "./link/usage-link.ts";
import { ObservatoryService, type ObservatoryServiceOptions } from "./observatory/observatory-service.ts";
import { observatoryDataDirFor } from "./observatory/spool/observatory-data-dir.ts";
import { ObservatorySessionObserver } from "./observatory/session-observer.ts";
import { ChatInbox } from "./chat-inbox/chat-inbox.ts";
import { InboxTriage, type InboxTriageDeps } from "./chat-inbox/inbox-triage.ts";
import { InboxStore } from "./chat-inbox/inbox-store.ts";
import { ChatAccessStore } from "./chat-access/access-store.ts";
import { chatAccessStateBody } from "./chat-access/access-wire.ts";
import { chatFence, chatSandboxAvailable } from "./chat-access/chat-fence.ts";
import { effectiveAccess } from "./chat-access/effective-access.ts";
import { providerLimits } from "./chat-access/provider-limits.ts";
import { chatInboxStateBody } from "./chat-inbox/inbox-wire.ts";
import { IntelItems } from "./chat-intel/intel-items.ts";
import { IntelPusher } from "./chat-intel/intel-push.ts";
import { flaggedDirOf } from "./chat-intel/intel-config.ts";
import { IntelReader } from "./chat-intel/intel-reader.ts";
import { IntelSourcesClient, machineIdOf } from "./chat-intel/intel-sources.ts";
import { LegacyIntelStore } from "./chat-intel/intel-store.ts";
import { Watchlist } from "./chat-intel/intel-watchlist.ts";
import { fetchArticle, guardedRequest } from "./arch-intel/arch-fetch.ts";
import { ArchSeenRefs } from "./arch-intel/arch-seen-refs.ts";
import { ArchCredentialStore } from "./arch-intel/connectors/arch-credentials.ts";
import { createConnectors } from "./arch-intel/connectors/connector-set.ts";
import { ArchProfile } from "./arch-intel/arch-profile.ts";
import { ArchReader } from "./arch-intel/arch-reader.ts";
import { ArchTranslator } from "./arch-intel/arch-translate.ts";
import { ArchNotesWriter } from "./arch-intel/arch-notes.ts";
import { ArchRemote } from "./arch-intel/arch-remote.ts";
import { ArchJevBudget } from "./arch-intel/arch-score.ts";
import { ArchMentions, ArchScout } from "./arch-intel/arch-scout.ts";
import { ArchDecisions } from "./arch-intel/arch-trial.ts";
import { toolGroup } from "./mcp/groups.ts";
import { MemorySync } from "./memory-sync/memory-sync-service.ts";
import { AiKit } from "./ai-kit/ai-kit-round.ts";
import { type Classification, type CurrentLevel, classifyNote } from "./kb/kb-classify.ts";
import { KbCurator } from "./kb/kb-curator.ts";
import { SessionDistiller } from "./kb/session-distill-service.ts";
import { isInside } from "./accounts/paths.ts";
import { pacedCall } from "./memory-sync/kb-memory-client.ts";
import { machineNameOf } from "./memory-sync/memory-text.ts";
import { ANALYSIS_ENV } from "./providers/claude/analysis-runner.ts";
import { RemoteProxy, identityAccess } from "./mcp/remote-proxy.ts";
import { QuickWriter, groupOrigin } from "./quick-write/quick-write.ts";
import type { ClaudeAccess } from "./read-only/read-only-turn.ts";
import { claudeSignedIn } from "./read-only/claude-signed-in.ts";
import { claudeHomesIn, findClaude } from "./providers/claude/index.ts";
import { CLAUDE_PROVIDER_ID } from "./providers/claude/accounts/paths.ts";
import { type MemoryIndex, parseMemoryIndex } from "./core/chat-memory.ts";

const MAX_CONNECTIONS = 16;
/** How long a macOS prompt for a protected folder may wait on the machine's screen before tunelo stops asking. */
const MAC_PROMPT_WAIT_MS = 5 * 60_000;
/** Whose key the machine keeps, as devices read it (AdvisorStatus.key_source). */
const ADVISOR_KEY_SOURCES: Record<AdvisorKeySourceName | "", AdvisorKeySource> = {
  "": AdvisorKeySource.UNSPECIFIED,
  own: AdvisorKeySource.OWN,
  account: AdvisorKeySource.ACCOUNT,
};

const MAC_ACCESS: Record<MacAccess, MacFolderAccess> = {
  "not-asked": MacFolderAccess.NOT_ASKED,
  asking: MacFolderAccess.ASKING,
  granted: MacFolderAccess.GRANTED,
  denied: MacFolderAccess.DENIED,
};
const MAX_HANDSHAKING = 8;
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** Devices ping every 10 s; a silent connection is dropped. */
const IDLE_TIMEOUT_MS = 45_000;
/** Push only when nobody looked at the machine for this long… */
const PING_FRESH_MS = 15_000;
/** …and the prompt is still waiting after this long. */
const PUSH_DELAY_MS = 20_000;
/** Account changes this close together reach devices as one MachineAccounts. */
const ANNOUNCE_DELAY_MS = 50;

export type MachineOptions = {
  config?: ConfigStore;
  providers?: AgentProvider[];
  /** Sends a content-free "needs you" push through the chat server. */
  /** `providerId`: the AI every waiting request belongs to; "" when they belong to several. */
  notify?: (thread: ThreadSummary, pending: number, providerId: string) => void;
  /** Asks the chat server for a content-free "usage hint" push to the account's devices; rejects when it was not sent. */
  notifyUsage?: () => Promise<void>;
  /** Asks the chat server for a content-free "Advisor answered" push; rejects when it was not sent. */
  notifyAdvisor?: () => Promise<void>;
  log?: (line: string) => void;
  /** tunelo's MCP for the sessions this machine opens (its tickets); absent in tests. */
  mcp?: McpHost;
  /** The home whose ~/.ssh/tunelo_config the machine keeps up to date (`tunelo ssh setup`); absent in tests, which never touch ~/.ssh. */
  sshHome?: string;
  /** The tunelo browser; built from the config folder when not given. */
  browser?: RemoteBrowser;
  /**
   * The terminal process's supervised unit; the OS one (launchd, systemd,
   * Run entry) when not given. Tests start the terminal process directly.
   */
  termHostUnit?: TermHostUnit;
  /** Environment for finding the terminal process binary (TUNELO_TERM_HOST_BIN); the process's own when not given. */
  env?: NodeJS.ProcessEnv;
  /** Observatory's data folder, ingest and store (observatory/observatory-service.ts); the machine's when not given. */
  observatory?: Partial<Pick<ObservatoryServiceOptions, "dataDir" | "ingest" | "openStore">>;
};

export class Machine {
  readonly config: ConfigStore;
  readonly core: AgentCore;
  readonly audit: AuditLog;
  readonly isSensitive: (p: string) => boolean;
  /** macOS: the folders macOS protects, entered only once the user agreed on a device. */
  readonly macFolders: MacFolders;
  readonly projects: Projects;
  /** Advisor's TypeSafe key (no session reaches it). */
  readonly advisorKeys: AdvisorKeyStore;
  readonly browser: RemoteBrowser;
  readonly capture: CaptureService;
  private unwatchCapture: (() => void) | undefined;
  readonly terminal: TerminalService;
  readonly workspaces: Workspaces;
  /** The usage ledger and its scans of the AIs' transcripts. */
  readonly usage: UsageScheduler;
  /** The hints for running sessions, after each scan. */
  readonly usageNotifier: UsageNotifier;
  /** Usage for the devices' link. */
  private readonly usageApi: UsageApi;
  /** The digests and plan usage warnings into the chat's operators' group. */
  readonly opsReports: OpsReports;
  /** Claude Code's sessions as observed on this machine (hooks, OpenTelemetry), in its local store. */
  readonly observatory: ObservatoryService;
  /** Observatory's part in the Claude sessions and terminals this machine opens. */
  private readonly sessionObserver: ObservatorySessionObserver;
  private readonly updater: AgentUpdater;
  /** Observatory turned on, off or restarted from a device. */
  private readonly observatorySwitch: ObservatorySwitch;
  /** Chats whose new messages go into their AI session (chat-inbox/chat-inbox.ts). */
  readonly chatInbox: ChatInbox;
  private readonly intelReader: IntelReader;
  private readonly intelPusher: IntelPusher;
  private readonly archReader: ArchReader;
  private readonly archTranslator: ArchTranslator;
  private readonly archNotes: ArchNotesWriter;
  private readonly archScout: ArchScout;
  private readonly archDecisions: ArchDecisions;
  private readonly memorySync: MemorySync;
  private readonly sessionDistiller: SessionDistiller;
  /** The weekly Knowledge Base curator; `tunelo kb-curate` runs it on demand. */
  readonly kbCurator: KbCurator;
  readonly chatAccess: ChatAccessStore;
  /** Sorts the owner's Telegram and Zalo chats with Jev, from the inbox's own reads (chat-inbox/inbox-triage.ts). */
  readonly inboxTriage: InboxTriage;
  /** The newest heartbeat named this machine to sort the inbox. */
  private inboxNamed = false;
  /** When the owner turned sorting on (Unix ms, the newest heartbeat); 0 when the server does not say. */
  private inboxSince = 0;
  /** Sends a level to the chat server with the machine secret (online.ts); unset while the machine is offline. */
  private inboxPoster: InboxTriageDeps["submit"] | undefined;
  /** The composer's quick writes, through the MCP host (quick-write/quick-write.ts); absent without one (tests). */
  private readonly quickWriter: QuickWriter | undefined;
  /** Whether a Claude account is signed in, cached for the heartbeat. */
  private readonly signedIn = claudeSignedIn(() => this.claudeAccess());
  /** The «Tình báo» bot's AI checks of news items this machine reads (intel-triage/). */
  readonly intelTriage: IntelTriage | undefined;
  /** The inbox's client of Chat's MCP, with the machine's sign-in. */
  private readonly chatRemote: RemoteProxy;
  private announcingProjects: ReturnType<typeof setTimeout> | undefined;
  /** Localman's requests for localhost on this machine. */
  readonly localForward: LocalForward;
  private key: KeyPair | undefined;
  /** The account's devices (and other machines) this machine accepts. */
  readonly trust: DeviceTrust;
  /** Links from this machine to the account's other machines (ADR 0048). */
  readonly peers: MachineDialer;
  /** "Machine key changed" pushes, at most one per other machine every 10 minutes. */
  private readonly keyChangedPushes: PushCoalescer;
  /** Pushes that this machine refused a link to machine id (wired once the machine is registered). */
  private notifyKeyChanged: ((machineId: string) => Promise<void>) | undefined;
  /** Links to or from other machines opened or closed (the heartbeat beats faster while any is open). */
  private onMachineLinks: (() => void) | undefined;
  /** Whether the account's other machines may SSH into this one (`tunelo config machine-ssh`, off by default). */
  readonly machineSsh: OnOffSetting;
  /** SSH pipes other machines opened into this one. */
  readonly machinePipes: PipeHost;
  /** "Machine opened SSH" pushes: the first at once, then a count per machine every 10 minutes. */
  private readonly sshPushes: PushCoalescer;
  /** Pushes that machine id opened SSH into this one, count times (wired once the machine is registered). */
  private notifySsh: ((machineId: string, count: number) => Promise<void>) | undefined;
  /** Whether the account's other machines' sessions may send messages here (`tunelo config session-messages`, on by default). */
  readonly sessionMessagesSwitch: OnOffSetting;
  /** Messages between the AI sessions of the account's machines. */
  readonly sessionMessages: SessionMessages;
  /** Pushes that a message of machine id waits in thread (wired once the machine is registered). */
  private notifySessionMessage: ((machineId: string, threadId: string, waiting: number) => Promise<void>) | undefined;
  private server: Server | undefined;
  private wss: WebSocketServer | undefined;
  private port = 0;
  /** The local commands' endpoint (control-socket.ts), set once it listens; listed in the machine's info. */
  controlPort = 0;
  /** The tunnels the service holds for `tunelo http` / `tunelo tcp` (tunnel-service.ts); none until set. */
  heldTunnels: () => readonly HeldTunnel[] = () => [];
  /** Closes one of those tunnels for a device; false when none has that id (none until set). */
  closeHeldTunnel: (id: string, reason: string) => boolean = () => false;
  private stopRotation: (() => void) | undefined;
  private connections = new Set<Connection>();
  private lastPing = 0;
  private providers: AgentProvider[];
  private detected = new Map<string, { at: number; value: Detected }>();
  private log: (line: string) => void;
  private announcing: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly opts: MachineOptions = {}) {
    this.config = opts.config ?? new ConfigStore();
    this.log = opts.log ?? ((l) => console.log(l));
    const dir = this.config.dir;
    const dataDir = join(dir, "data");
    // The chats' AI sessions work in folders of tunelo's own data: not sensitive, unlike the rest of it.
    this.isSensitive = createSensitiveCheck({ configDir: dir, except: [chatSessionsDir(dataDir)] });
    this.macFolders = new MacFolders({
      platform: process.platform,
      home: homedir(),
      saved: () => this.config.get().macFolders ?? {},
      save: (folder, answer) => {
        this.config.update((c) => (c.macFolders = { ...c.macFolders, [folder]: answer }));
        // The AI's processes run in a sandbox that keeps this folder out: they restart to reach it.
        if (answer === "granted") this.core.macAccessChanged();
      },
      forget: (folder) => {
        this.config.update((c) => {
          const { [folder]: _taken, ...rest } = c.macFolders ?? {};
          c.macFolders = rest;
        });
        // The AI's processes may reach the folder now: they restart in a sandbox that keeps it out again.
        this.core.macAccessChanged();
      },
      configDir: dir,
      fullDiskAccess: hasFullDiskAccess,
      // A new copy of tunelo tries the folder: a macOS prompt nobody answers holds that copy, never this one.
      probe: (folder) => {
        // The terminal process is another program to macOS: it reads the folder now too, so macOS asks about both at once.
        this.terminal.probeFolder(folder);
        return probeInChild(selfCommand("mac-folder-access"), folder, MAC_PROMPT_WAIT_MS);
      },
      onChange: () => void this.announceInfo(),
      log: (line) => this.log(line),
    });
    this.audit = new AuditLog(join(dir, "audit.jsonl"));
    this.advisorKeys = new AdvisorKeyStore({ configDir: dir, audit: this.audit, log: this.log });
    this.browser = opts.browser ?? new RemoteBrowser({ configDir: dir, audit: this.audit, log: this.log });
    this.capture = new CaptureService({
      configDir: dir,
      outDir: join(dataDir, "captures"),
      hotkey: () => hotkeyOf(readCaptureSettings(dir)),
      enabled: () => readCaptureSettings(dir).enabled !== false,
      // The language Chat last asked in, else the system's.
      lang: () => readCaptureSettings(dir).lang ?? Intl.DateTimeFormat().resolvedOptions().locale,
      rememberLang: (tag) => {
        const settings = readCaptureSettings(dir);
        const lang = captureLangOf(tag);
        if (lang && settings.lang !== lang) writeCaptureSettings(dir, { ...settings, lang });
      },
      log: this.log,
    });
    this.capture.onChange(() => void this.announceInfo());
    this.updater = new AgentUpdater({
      // Only the installed single file replaces itself, and only where something starts it again.
      supported: () => isCompiled() && supervised(dir),
      announce: () => void this.announceInfo(),
      emit: (p) => {
        const value = { phase: p.phase, version: p.version, received: BigInt(p.received), total: BigInt(p.total), message: p.message };
        for (const c of this.connections) if (c.isOpen) c.announce({ case: "agentUpdateProgress", value });
      },
      // Lets the last progress frames out, then exits for the supervisor to start the new file.
      restart: () => setTimeout(() => process.exit(0), 500),
      log: this.log,
    });
    // One store of every AI's accounts; each AI keeps its own list and pick in it.
    this.providers =
      opts.providers ??
      builtinProviders({
        configDir: dir,
        fences: () => this.macFolders.aiFences(),
        // Built below; asked for at each session or terminal opened, after the constructor.
        observer: () => (this.observatory.enabled ? this.sessionObserver : undefined),
        accounts: {
          store: new AccountsStore(dir),
          audit: this.audit,
          inUse: (provider, id) => this.core.accountInUse(provider, id),
          busySessions: (provider) => this.core.openSessionsOf(provider).flatMap((s) => (s.busy ? [s.title] : [])),
          onUsage: (provider, id, usage) => {
            this.core.setAccountUsage(provider, id, usage);
            if (this.providerById(provider)?.usage) this.recordQuota(provider, id, usage);
          },
          log: this.log,
        },
      });
    this.usage = new UsageScheduler({
      configDir: dir,
      sources: () => this.providers.flatMap((p) => (p.usage ? [{ provider: p.id, usage: p.usage }] : [])),
      refreshQuota: () => this.refreshAccountUsage(),
      afterScan: async (scan) => {
        await this.usageNotifier.check(scan.read > 0);
      },
      log: this.log,
    });
    this.observatory = new ObservatoryService({
      config: this.config,
      dataDir: opts.observatory?.dataDir ?? observatoryDataDirFor(dir),
      log: this.log,
      // Advisor's key is hidden too, once loaded (mcp/redact.ts remembers them).
      knownSecrets: () => [this.config.get().machineSecret ?? ""],
      ...(opts.observatory?.ingest ? { ingest: opts.observatory.ingest } : {}),
      ...(opts.observatory?.openStore ? { openStore: opts.observatory.openStore } : {}),
      isSensitive: this.isSensitive,
    });
    this.observatorySwitch = new ObservatorySwitch(this.observatory, this.config);
    this.sessionObserver = new ObservatorySessionObserver({ service: this.observatory, dataDir: opts.observatory?.dataDir ?? observatoryDataDirFor(dir), selfCommand: () => selfCommand() });
    const usageCatalogs = (provider: string) => this.providers.find((p) => p.id === provider)?.usage?.models;
    this.usageNotifier = new UsageNotifier({
      ledger: this.usage.ledger,
      rules: () => this.usageRules(),
      deliver: (hints, sentAt) => this.deliverUsageHints(hints, sentAt),
      log: this.log,
      catalogs: usageCatalogs,
    });
    this.opsReports = new OpsReports({
      config: this.config,
      // The report the "Hiệu quả" page shows, built once usageApi is.
      report: (q) => this.usageApi.report(q),
      refresh: () => this.usage.run(),
      quotaPoints: () => this.usage.ledger.snapshot().quota,
      log: this.log,
    });
    this.usageApi = usageApiOf({
      ledger: this.usage.ledger,
      config: this.config,
      audit: this.audit,
      deleteLedger: () => this.usage.deleteLedger(),
      // Advisor's sessions stay out of the user's statistics, as out of every list.
      hiddenSessions: () => this.core.advisorSessionIds(),
      catalogs: usageCatalogs,
      outcomes: new OutcomeReader(),
      work: new WorkReader(),
      opsReports: this.opsReports,
    });
    const c = this.config.get();
    this.trust = new DeviceTrust({ config: this.config });
    this.keyChangedPushes = new PushCoalescer((id) => {
      this.notifyKeyChanged?.(id).catch((err: Error) => this.log(`push failed: ${err.message}`));
    });
    this.peers = new MachineDialer({
      config: this.config,
      machineKey: () => this.keyPair,
      tunnelHost: new URL(TUNNEL_SERVER).host,
      onKeyChanged: (m) => {
        this.log(`refused a link to machine ${m.name}: its key is not the one seen before`);
        this.keyChangedPushes.hit(m.id);
      },
      log: (line) => this.log(line),
      onLinksChanged: () => this.onMachineLinks?.(),
    });
    this.machineSsh = new OnOffSetting(dir, MACHINE_SSH_FILE);
    this.sshPushes = new PushCoalescer((id, count) => {
      this.notifySsh?.(id, count).catch((err: Error) => this.log(`push failed: ${err.message}`));
    });
    this.sessionMessagesSwitch = new OnOffSetting(dir, SESSION_MESSAGES_SWITCH_FILE, true);
    this.machinePipes = new PipeHost({
      enabled: () => this.machineSsh.enabled(),
      audit: this.audit,
      // Built later in the constructor; read only when a pipe opens.
      terminal: {
        pipesReady: () => this.terminal.pipesReady(),
        openPipe: (spec, owner) => this.terminal.openPipe(spec, owner),
        relay: (conn, frame) => this.terminal.relay(conn, frame),
        pipeSignal: (conn, signal) => this.terminal.pipeSignal(conn, signal),
        closePipe: (conn) => this.terminal.closePipe(conn),
      },
      shell: {
        connection: (peer, sibling) => this.terminal.connection(peer, sibling),
        forget: (owner) => this.terminal.forget(owner),
      },
      onOpened: (id) => this.sshPushes.hit(id),
      log: (line) => this.log(line),
    });
    const forwardSettings = new ForwardSettings(dir);
    this.localForward = new LocalForward({
      settings: forwardSettings,
      audit: this.audit,
      log: this.log,
      deny: new ForwardDenyList({
        configDir: dir,
        // The device link, and the MCP endpoint of the sessions (session-mcp-http.ts).
        ownPorts: () => [this.port, portOf(this.opts.mcp?.httpUrl)].filter((p): p is number => p !== undefined && p > 0),
        extraPorts: () => forwardSettings.read().blockedPorts,
        ideLockDirs: () => this.providers.flatMap((p) => p.ideLockDirs?.() ?? []),
        log: this.log,
      }),
    });
    this.core = new AgentCore({
      dataDir,
      log: this.log,
      providers: this.providers,
      audit: this.audit,
      isSensitive: this.isSensitive,
      assertMacFolder: (dir) => this.macFolders.assert(dir),
      macFolders: this.macFolders,
      isTrusted: (dir) => this.config.isTrusted(dir),
      trust: (dir, device) => {
        const full = this.config.setTrusted(dir, true);
        this.audit.write({ device, action: "project_settings", path: full, detail: "trust" });
      },
      mcpServers: c.mcpServers,
      maxSessions: c.maxSessions,
      idleMs: c.idleMinutes * 60_000,
      onNeedsInput: (t) => this.maybePush(t),
      sessionAccount: (provider) => this.accountsOf(provider)?.sessionAccount() ?? { id: "" },
      // Never asking needs a system fence on macOS (chat-access/chat-fence.ts), and a chat that pushes its messages into a
      // session never gets it (the person is not there to answer every card): effective-access.ts decides both.
      chatAccess: (provider, chatId) => {
        const settings = this.chatAccess.settings();
        const pushesMessages = this.chatInbox.list().some((item) => item.chatId === chatId && item.enabled);
        const chat = this.chatAccess.chat(chatId);
        const sandboxAvailable = chatSandboxAvailable();
        const access = effectiveAccess({ machine: settings, ...(chat ? { chat } : {}), provider: providerLimits(provider), pushesMessages, sandboxAvailable, platform: process.platform });
        const fenced = access.action === "free" && sandboxAvailable;
        const fence = fenced ? chatFence({ home: homedir(), configDir: dir, blocked: settings.blockedFolders, open: [chatSessionsDir(dataDir)] }) : undefined;
        return { access, blocked: settings.blockedFolders, ...(fence ? { fence } : {}) };
      },
      selectedScope: (provider) => this.accountsOf(provider)?.selectedScope(),
      selectedAccountId: (provider) => this.accountsOf(provider)?.selectedId(),
      accountInfo: (provider, id) => this.accountsOf(provider)?.account(id),
      suggestAccount: async (provider, id) => this.accountsOf(provider)?.suggestion(id),
      onSessionAccount: () => this.announceAccounts(),
      onAccountUsage: (provider, id, usage) => {
        this.accountsOf(provider)?.recordUsage(id, usage);
        if (this.providerById(provider)?.usage) this.recordQuota(provider, id, usage, "user");
      },
      onSessionId: (provider, sessionId) => this.usage.launched.add(provider, sessionId),
      ...(opts.mcp ? { sessionMcp: sessionMcpFor(opts.mcp, this.config, this.browser), restoreTerminalMcp: terminalMcpRestore(opts.mcp, this.config) } : {}),
      sessionMcpEnabled: () => this.sessionMcpEnabled(),
      advisorKeySet: () => this.advisorKeys.status().keySet,
      // The assistant's routing: Claude sessions of a chat only, with the user's own Advisor key.
      routeModel: async (provider, text) => {
        if (provider !== "claude") return undefined;
        const tier = await routeTier(text, await this.advisorKeys.key(), this.isSensitive, AbortSignal.timeout(ROUTER_TIMEOUT_MS + 500));
        return tier === undefined ? undefined : CLAUDE_TIER_MODEL[tier];
      },
      advisorAuto: () => this.config.get().advisorAuto === true,
      // Read when an Advisor thread opens or is asked, long after both are built.
      isKnownFolder: (dir) => this.projects.projectOf(dir) !== undefined,
      gitFailure: (failureId) => this.workspaces.failures.get(failureId),
      // The user's AI memory for a chat's new session, read with the machine's own Knowledge Base sign-in.
      memoryIndex: (chatId) => this.memoryIndex(chatId),
      // Built after the core; read only when chat takes a thread back from its terminal.
      closeTerminal: async (session) => {
        try {
          await this.terminal.close(session);
        } catch (err) {
          // Gone already (its CLI exited): the core lets the thread go itself.
          if (!(err instanceof ControlError && err.code === "no_such_session")) throw err;
        }
      },
    });
    const access = identityAccess(dir);
    this.chatRemote = new RemoteProxy(access);
    const chatGroup = toolGroup("chat");
    // The account's TypeSafe key stays here: the chat server only names the machine and keeps the levels.
    this.inboxTriage = new InboxTriage({
      enabled: () => this.inboxNamed && this.inboxPoster !== undefined && this.advisorKeys.status().keySet,
      since: () => this.inboxSince,
      key: () => this.advisorKeys.key(),
      isSensitive: this.isSensitive,
      submit: (body) => (this.inboxPoster ? this.inboxPoster(body) : Promise.reject(new Error("the machine is offline"))),
      log: this.log,
    });
    this.chatAccess = new ChatAccessStore({
      read: () => this.config.get().chatAccess,
      write: (next) => this.config.update((c) => void (c.chatAccess = next)),
      projectDirs: () => (this.config.get().projects ?? []).map((p) => p.dir),
    });
    this.chatInbox = new ChatInbox({
      store: new InboxStore(dataDir, this.log),
      // The service's own reads, with the machine's sign-in: no agent lists or runs them.
      callChat: (tool, args) => (chatGroup ? this.chatRemote.call(chatGroup, tool, args) : Promise.resolve({ isError: true, content: [{ type: "text", text: "Chat's tools are unknown" }] })),
      account: () => access.account(),
      threads: this.core,
      markFromOthers: (threadId) => this.core.markFromOthers(threadId),
      // The machine's first signed-in AI, as devices pick it for a chat's session (never one AI by name).
      provider: async () => (await this.machineInfo()).providers.find((p) => p.loginState !== LoginState.NEEDS_LOGIN)?.id ?? "",
      log: this.log,
      listener: this.inboxTriage,
    });
    // Reads the chats the owner marked as intelligence sources (the list lives in Chat's Knowledge Base) when the owner chose this
    // machine to, with the machine's own sign-in to Chat and the owner's own Advisor key.
    const intelItems = new IntelItems(dataDir, this.log);
    const machineId = () => machineIdOf(this.config.get().machineId);
    this.intelReader = new IntelReader({
      dataDir,
      sources: new IntelSourcesClient((tool, args) => {
        const kb = toolGroup("kb");
        return kb ? this.chatRemote.callInternal(kb, tool, args) : Promise.resolve({ isError: true, content: [{ type: "text", text: "the Knowledge Base tools are unknown" }] });
      }, machineId),
      legacy: new LegacyIntelStore(dataDir, this.log),
      enabled: () => servedGroups(this.config.get()).includes("kb") && machineId() !== undefined,
      items: intelItems,
      watchlist: new Watchlist(dataDir, this.log),
      callChat: (tool, args) => (chatGroup ? this.chatRemote.call(chatGroup, tool, args) : Promise.resolve({ isError: true, content: [{ type: "text", text: "Chat's tools are unknown" }] })),
      account: () => access.account(),
      keySet: () => this.advisorKeys.status().keySet,
      key: () => this.advisorKeys.key(),
      isSensitive: this.isSensitive,
      flaggedDir: () => flaggedDirOf(dataDir),
      log: this.log,
    });
    // Hands the kept items to the owner's Tình báo at every level but off, with the sign-in's Hành Trình token.
    this.intelPusher = new IntelPusher({
      items: intelItems,
      enabled: () => servedGroups(this.config.get()).includes("kb"),
      call: (tool, args) => {
        const kb = toolGroup("kb");
        return kb ? this.chatRemote.callInternal(kb, tool, args) : Promise.resolve({ isError: true });
      },
      log: this.log,
    });
    // Reads the owner's Architecture sources (Chat's Knowledge Base, its own list and chosen machine) beside the security
    // intelligence, sharing nothing with it; finds new sources once a day and lets the Advisor decide on them.
    const archRemote = new ArchRemote((tool, args) => {
      const kb = toolGroup("kb");
      return kb ? this.chatRemote.callInternal(kb, tool, args) : Promise.resolve({ isError: true, content: [{ type: "text", text: "the Knowledge Base tools are unknown" }] });
    }, machineId);
    const archBudget = new ArchJevBudget();
    const archMentions = new ArchMentions();
    const archProfile = new ArchProfile({
      folders: () => this.chatAccess.settings().folders,
      blockedFolders: () => this.chatAccess.settings().blockedFolders,
      isSensitive: this.isSensitive,
      log: this.log,
    });
    const archEnabled = () => servedGroups(this.config.get()).includes("kb") && machineId() !== undefined;
    const archInterests = (keywords: readonly string[]) => archProfile.names(keywords);
    // The open networks (RSS, Hacker News, GitHub releases, Bluesky, Reddit): every request through the SSRF guard;
    // the Bluesky app password stays on this machine (`tunelo arch-credentials`).
    const archConnectors = createConnectors(guardedRequest, new ArchCredentialStore(dir));
    const archSeenRefs = new ArchSeenRefs(dataDir, Date.now, this.log);
    this.archDecisions = new ArchDecisions({
      remote: archRemote,
      keySet: () => this.advisorKeys.status().keySet,
      key: () => this.advisorKeys.key(),
      isSensitive: this.isSensitive,
      budget: archBudget,
      sampleTitles: async (kind, ref, signal) => {
        const conn = archConnectors.get(kind);
        if (conn === undefined || conn.missingCredentials() || conn.limitedUntil() > 0) return [];
        return (await conn.poll({ ref }, undefined, signal, { sample: true })).posts.map((p) => p.title ?? p.text);
      },
      log: this.log,
    });
    this.archReader = new ArchReader({
      remote: archRemote,
      enabled: archEnabled,
      account: () => access.account(),
      callChat: (tool, args) => (chatGroup ? this.chatRemote.call(chatGroup, tool, args) : Promise.resolve({ isError: true, content: [{ type: "text", text: "Chat's tools are unknown" }] })),
      keySet: () => this.advisorKeys.status().keySet,
      key: () => this.advisorKeys.key(),
      isSensitive: this.isSensitive,
      interests: archInterests,
      budget: archBudget,
      fetchArticle: (url, opts) => fetchArticle(url, opts),
      mentions: archMentions,
      connectors: archConnectors,
      dataDir,
      seenRefs: archSeenRefs,
      afterLook: (reading) => this.archDecisions.run(reading),
      log: this.log,
    });
    // The Vietnamese of the Architecture news, by the machine's Claude (light tier): no tool, no MCP, no setting.
    this.archTranslator = new ArchTranslator({
      remote: archRemote,
      enabled: archEnabled,
      ai: async () => {
        const writer = this.providerById(CLAUDE_PROVIDER_ID)?.writer;
        if (!writer || !(await this.claudeAccess())) return undefined;
        const account = this.selectedScope(CLAUDE_PROVIDER_ID);
        return {
          ask: (prompt, signal) => writer.write({ prompt, model: CLAUDE_TIER_MODEL.light, timeoutMs: 2 * 60_000, env: ANALYSIS_ENV, ...(account ? { account } : {}), signal }),
        };
      },
      fetchArticle: (url, opts) => fetchArticle(url, opts),
      log: this.log,
    });
    // The machine's Claude as the account picked here, with no tool, no MCP, no setting and no auto memory.
    const claudeAsk = async (model: string, timeoutMs: number) => {
      const writer = this.providerById(CLAUDE_PROVIDER_ID)?.writer;
      if (!writer || !(await this.claudeAccess())) return undefined;
      const account = this.selectedScope(CLAUDE_PROVIDER_ID);
      return (prompt: string, signal?: AbortSignal) =>
        writer.write({ prompt, model, timeoutMs, env: ANALYSIS_ENV, ...(account ? { account } : {}), ...(signal ? { signal } : {}) });
    };
    const machineNames = { home: homedir(), user: userInfo().username, host: hostname() };
    // Advisor chooses the level of every document the machine writes into the Knowledge Base, from an abstract description.
    const classifyKb = (note: { title: string; markdown: string }, current?: CurrentLevel): Promise<Classification> =>
      classifyNote(
        { ask: () => claudeAsk(CLAUDE_TIER_MODEL.light, 2 * 60_000), key: () => this.advisorKeys.key(), isSensitive: this.isSensitive, names: machineNames, log: this.log },
        note,
        current,
      );
    // The weekly digest and pattern notes, by the machine's Claude (standard tier, for a longer synthesis): no tool, no
    // MCP, no setting; kept as the owner's notes in Knowledge › «Kiến trúc».
    this.archNotes = new ArchNotesWriter({
      classify: (note) => classifyKb(note),
      dataDir,
      remote: archRemote,
      enabled: archEnabled,
      ai: async () => {
        const writer = this.providerById(CLAUDE_PROVIDER_ID)?.writer;
        if (!writer || !(await this.claudeAccess())) return undefined;
        const account = this.selectedScope(CLAUDE_PROVIDER_ID);
        return {
          ask: (prompt, signal) => writer.write({ prompt, model: CLAUDE_TIER_MODEL.standard, timeoutMs: 10 * 60_000, env: ANALYSIS_ENV, ...(account ? { account } : {}), signal }),
        };
      },
      log: this.log,
    });
    this.archScout = new ArchScout({
      dataDir,
      remote: archRemote,
      enabled: archEnabled,
      account: () => access.account(),
      keySet: () => this.advisorKeys.status().keySet,
      key: () => this.advisorKeys.key(),
      isSensitive: this.isSensitive,
      interests: archInterests,
      budget: archBudget,
      mentions: archMentions,
      open: { seenRefs: archSeenRefs, connectors: archConnectors, http: guardedRequest },
      log: this.log,
    });
    // Keeps the memory of the machine's AI tools in step with the Knowledge Base, with the machine's own sign-in to Chat.
    const kbGroup = toolGroup("kb");
    // The machine's own calls of the Knowledge Base for the memory sync, the distiller and the curator: its internal tools, and the reads
    // (search, get_document) every session has; paced, as background work, under Chat's per-account limit.
    const kbCall = pacedCall((tool: string, args: Record<string, unknown>) => {
      if (!kbGroup) return Promise.resolve({ isError: true, content: [{ type: "text" as const, text: "the Knowledge Base tools are unknown" }] });
      return kbGroup.internalTools?.includes(tool) ? this.chatRemote.callInternal(kbGroup, tool, args) : this.chatRemote.call(kbGroup, tool, args);
    });
    this.memorySync = new MemorySync({
      enabled: () => memorySyncOf(this.config.get()).enabled && servedGroups(this.config.get()).includes("kb"),
      consolidateOn: () => memorySyncOf(this.config.get()).consolidate,
      machine: () => machineNameOf(memorySyncOf(this.config.get()).machine),
      account: () => access.account(),
      // Paced, as background work, under Chat's per-account limit of MCP calls (kb-memory-client.ts).
      call: kbCall,
      // The machine's Claude for the tidy-up, as the account picked here: no tool, no MCP, no setting and no auto memory.
      ai: async () => {
        const writer = this.providerById(CLAUDE_PROVIDER_ID)?.writer;
        if (!writer || !(await this.claudeAccess())) return undefined;
        const account = this.selectedScope(CLAUDE_PROVIDER_ID);
        return {
          ask: (prompt, signal) =>
            writer.write({ prompt, model: CLAUDE_TIER_MODEL.standard, timeoutMs: 5 * 60_000, env: ANALYSIS_ENV, ...(account ? { account } : {}), ...(signal ? { signal } : {}) }),
        };
      },
      // Jev decides what holds on every machine (a fact of every repository, an AI rule), from the AI's proposal.
      jevKey: () => this.advisorKeys.key(),
      dataDir,
      claudeHome: defaultClaudeHome(),
      // The AI kit (ADR 0050): proposals checked by this machine and Jev; approved plugins pushed by the machine naming the marketplace.
      aiKit: new AiKit({
        enabled: () => servedGroups(this.config.get()).includes("kb"),
        settings: () => aiKitOf(this.config.get()),
        machine: () => machineNameOf(memorySyncOf(this.config.get()).machine),
        call: kbCall,
        dataDir,
        names: machineNames,
        findClaude,
        // The machine's Claude reads the change: no tool, no MCP, no setting and no auto memory.
        ai: async () => {
          const ask = await claudeAsk(CLAUDE_TIER_MODEL.standard, 5 * 60_000);
          return ask ? { ask } : undefined;
        },
        jevKey: () => this.advisorKeys.key(),
        claudeHome: defaultClaudeHome(),
        home: homedir(),
        version: AGENT_VERSION,
        log: this.log,
      }),
      log: this.log,
    });
    // Drafts Knowledge Base documents from this machine's quiet AI sessions into «AI ghi» (ADR 0043), with the machine's Claude.
    this.sessionDistiller = new SessionDistiller({
      enabled: () => kbDistillOn(this.config.get()) && servedGroups(this.config.get()).includes("kb"),
      claudeHomes: () => claudeHomesIn(dir),
      codexHome: process.env.CODEX_HOME ?? join(homedir(), ".codex"),
      dataDir,
      chatSessionsDir: chatSessionsDir(dataDir),
      isSensitive: this.isSensitive,
      inside: isInside,
      ai: async () => {
        const writer = this.providerById(CLAUDE_PROVIDER_ID)?.writer;
        if (!writer || !(await this.claudeAccess())) return undefined;
        const account = this.selectedScope(CLAUDE_PROVIDER_ID);
        const scoped = { write: (req: Parameters<typeof writer.write>[0]) => writer.write({ ...req, env: ANALYSIS_ENV, ...(account ? { account } : {}) }) };
        return {
          judge: scoped,
          judgeModel: CLAUDE_TIER_MODEL.light,
          write: scoped,
          writeModel: CLAUDE_TIER_MODEL.standard,
          timeoutMs: 5 * 60_000,
          names: machineNames,
        };
      },
      call: kbCall,
      classify: classifyKb,
      log: this.log,
    });
    // Tidies the Knowledge Base once a week (merges, topic branches, empty documents, levels), with the machine's Claude.
    this.kbCurator = new KbCurator({
      enabled: () => kbCurateOn(this.config.get()) && servedGroups(this.config.get()).includes("kb"),
      dataDir,
      call: kbCall,
      ai: async () => {
        const ask = await claudeAsk(CLAUDE_TIER_MODEL.standard, 10 * 60_000);
        return ask ? { ask, model: CLAUDE_TIER_MODEL.standard } : undefined;
      },
      classify: classifyKb,
      names: machineNames,
      log: this.log,
    });
    const mcp = opts.mcp;
    this.quickWriter = mcp
      ? new QuickWriter(
          {
            groupOn: (group) => mcp.groupOn(group),
            serviceCall: (group, tool, args) => mcp.serviceCall(group, tool, args),
            serviceCallInternal: (group, tool, args) => mcp.serviceCallInternal(group, tool, args),
            // Chat's web for the Knowledge Base, which lives in it; none before the machine is signed in.
            appOrigin: (group) => groupOrigin(group, (app) => access.endpoint(app)),
          },
          { log: this.log },
        )
      : undefined;
    this.intelTriage = mcp
      ? new IntelTriage({
          runners: () => readOnlyRunners(this.providers, { claude: () => this.claudeAccess() }),
          issueTicket: (label) => {
            const ticket = mcp.issueReadOnly(label, INTEL_TRIAGE_SCOPE);
            return { ticket, mcpUrl: mcp.httpUrl, calls: () => mcp.readOnly.calls(ticket), release: () => mcp.release(ticket) };
          },
          // The same names the architecture reader weighs news with: manifests of the allowed folders only.
          dependencyNames: () => archProfile.names([]),
          // The folders the owner lets AI use, read under a read-only chat session's guard (providers/claude/files-turn.ts).
          files: () => {
            const settings = this.chatAccess.settings();
            return { dirs: settings.folders, blocked: settings.blockedFolders, isSensitive: this.isSensitive };
          },
          dataDir,
          log: this.log,
        })
      : undefined;
    this.chatAccess.onChange(() => {
      void this.core.applyChatAccess().catch((err: unknown) => this.log(`chat access: ${(err as Error).message}`));
      const value = this.chatAccessState();
      for (const c of this.connections) if (c.isOpen) c.announce({ case: "chatAccessState", value });
    });
    this.sessionMessages = new SessionMessages({
      dataDir,
      enabled: () => this.sessionMessagesSwitch.enabled(),
      audit: this.audit,
      threads: this.core,
      markFromOthers: (threadId) => this.core.markFromOthers(threadId),
      notify: (machineId, threadId, waiting) => {
        this.notifySessionMessage?.(machineId, threadId, waiting).catch((err: Error) => this.log(`push failed: ${err.message}`));
      },
      tellPeer: async (machineId, yourThread, myThread, granted) => {
        const link = await this.peers.link(machineId);
        const r = await link.request({ case: "sessionPairSet", value: { yourThread, myThread, granted } });
        if (r.case === "error") throw new Error(r.value.message);
      },
      onChange: (threadId) => {
        const value = sessionMessagesStateBody(this.sessionMessages.view(threadId));
        for (const c of this.connections) if (c.isOpen) c.announce({ case: "sessionMessagesState", value });
      },
      log: this.log,
    });
    this.chatInbox.onChange((items) => {
      void this.core.applyChatAccess().catch((err: unknown) => this.log(`chat access: ${(err as Error).message}`));
      const value = chatInboxStateBody(items);
      for (const c of this.connections) if (c.isOpen) c.announce({ case: "chatInboxState", value });
    });
    // Only an answer: a question that failed, ran out of time or was stopped is not worth a push.
    this.core.onAdvisorAnswer((threadId, _clientMsgId, state) => {
      if (state === TurnState.COMPLETED) void this.advisorAnswered(threadId);
    });
    for (const p of withAccounts(this.providers)) {
      p.accounts?.listen({ onSelect: () => this.core.followMachineAccount(p.id), onChange: () => this.announceAccounts() });
    }
    this.terminal = new TerminalService({
      configDir: dir,
      sandbox: () => {
        // Claude Code's own sandbox cannot run inside tunelo's: a terminal on such a machine runs as before.
        if (claudeSandboxOn([join(defaultClaudeHome(), "settings.json")])) return undefined;
        const fences = this.macFolders.aiFences();
        return sandboxApplies(fences) ? sandboxProfile(fences) : undefined;
      },
      config: this.config,
      audit: this.audit,
      unit: "termHostUnit" in opts ? opts.termHostUnit : termHostUnit(dir),
      // A shell runs each AI's CLI on the account picked on the machine, made ready as for Chat's sessions
      // (Claude: the machine's settings copied in); the default one needs nothing.
      shellEnv: () => Object.assign({}, ...this.providers.map((p) => p.shellEnv?.(this.shellScope(p.id)) ?? {})),
      ai: aiTerminalsOf(this.core),
      log: this.log,
      onAvailability: () => void this.announceInfo(),
      ...(opts.env ? { env: opts.env } : {}),
    });
    this.projects = new Projects({
      config: this.config,
      audit: this.audit,
      isSensitive: this.isSensitive,
      home: homedir(),
      sessionDirs: async () => {
        const count = new Map<string, number>();
        for (const t of this.core.list()) if (t.kind !== ThreadKind.ADVISOR && t.chatId === 0n) count.set(t.dir, (count.get(t.dir) ?? 0) + 1);
        for (const p of withHistory(this.providers)) {
          for (const d of (await this.core.localSessions({ provider: p.id, dir: "", query: "", offset: 0, limit: 1 })).dirs) {
            count.set(d.dir, Math.max(count.get(d.dir) ?? 0, d.sessions));
          }
        }
        return [...count].map(([dir, sessions]) => ({ dir, sessions }));
      },
    });
    this.projects.onChange(() => this.announceProjects());
    this.core.onProjectConfig(() => this.announceProjects());
    this.workspaces = new Workspaces({
      folderOf: (id) => this.projects.folderOf(id),
      audit: this.audit,
      isSensitive: this.isSensitive,
      // git's hooks folder for the right panel: absolute, the agent's own, always empty.
      hooksDir: join(dir, "git-empty-hooks"),
    });
    // A session waiting for the user on the browser shows as waiting for the user,
    // like a prompt in its transcript.
    this.browser.onEvent((event) => {
      if (event.type === "takeover") this.outsidePrompts(event.takeover.threadId);
      else if (event.type === "ended") this.outsidePrompts(event.threadId);
      // Devices show "Xem trình duyệt của máy" only while it runs.
      else if (event.type === "running") void this.announceInfo();
    });
    // A turn that ends may have changed files: the project's git status is read again.
    this.core.onStatus((s) => {
      if (s.state === ThreadState.IDLE && this.projects.invalidate(s.dir)) this.announceProjects();
      this.sessionMessages.threadChanged(s);
    });
  }

  private providerById(id: string): AgentProvider | undefined {
    return this.providers.find((p) => p.id === id);
  }

  /** The accounts of an AI; undefined for an AI that keeps none (or one the machine does not know). */
  private accountsOf(provider: string): AccountsFacet | undefined {
    return this.providerById(provider)?.accounts;
  }

  /** Keeps a plan usage reading in the ledger and checks it for the operators' group's warnings. */
  private recordQuota(provider: string, id: string, usage: { fiveHour?: QuotaWindow; sevenDay?: QuotaWindow }, via?: QuotaVia): void {
    this.usage.recordQuota(id, usage, via);
    const p = this.providerById(provider);
    const account = this.accountsOf(provider)?.account(id);
    const plan = account?.plan ? ` (${account.plan})` : "";
    this.opsReports.quotaRead({
      profile: id,
      accountKey: opsAccountKey(provider, account, `${this.config.get().machineId ?? ""}:${id}`),
      accountName: `${p?.name ?? provider}${plan}`,
      accountEmail: account?.email ?? "",
      usage,
    });
  }

  /** Reads the plan usage of every signed-in account of the AIs whose transcripts feed the usage ledger, one after another. */
  private async refreshAccountUsage(): Promise<void> {
    for (const p of this.providers) {
      const accounts = p.accounts;
      if (!p.usage || !accounts?.refreshUsage) continue;
      let view;
      try {
        view = accounts.view();
      } catch {
        continue; // its accounts cannot be read: nothing to refresh
      }
      for (const a of view.accounts) {
        if (a.status !== "ok") continue;
        await accounts.refreshUsage(a.id).catch((err: unknown) => this.log(`usage: plan usage of a ${p.name} account not read (${(err as Error).message})`));
      }
    }
  }

  private outsidePrompts(threadId: string): void {
    if (!threadId) return;
    this.core.setOutsidePrompts(threadId, this.browser.waitingIn(threadId));
  }

  /** Every connected device gets the projects again; changes that come together go out as one. */
  private announceProjects(): void {
    if (this.announcingProjects) return;
    this.announcingProjects = setTimeout(() => {
      this.announcingProjects = undefined;
      void this.projects.list().then(
        (list) => {
          const value = projectListBody(list, (dir) => this.core.projectConfig(dir));
          for (const c of this.connections) if (c.isOpen) c.announce({ case: "projectListResult", value });
        },
        (err: unknown) => this.log(`projects: not announced (${(err as Error).message})`),
      );
    }, 1_000);
    this.announcingProjects.unref?.();
  }

  async start(port = this.config.get().port ?? 0): Promise<number> {
    this.key = await machineKey(this.config.dir);
    this.core.start();
    this.chatInbox.start();
    this.intelReader.start();
    this.intelPusher.start();
    this.archReader.start();
    this.archTranslator.start();
    this.archNotes.start();
    this.archScout.start();
    this.memorySync.start();
    this.sessionDistiller.start();
    this.kbCurator.start();
    // Saved values are hidden from every output from the start, not only once used.
    void this.advisorKeys.loadForRedaction().catch((err: unknown) => this.log(`advisor: ${redact((err as Error).message)}`));
    for (const p of this.providers) void p.accounts?.cleanLeftovers?.();
    for (const p of this.providers) p.accounts?.watch?.();
    this.browser.start();
    const wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
    this.wss = wss;
    wss.on("connection", (ws) => this.accept(ws));
    const server = createServer((req, res) => {
      if (this.localForward.handle(req, res)) return;
      // Anything else here is the devices' WebSocket.
      res.writeHead(426, { "content-type": "text/plain", upgrade: "websocket" }).end("Upgrade Required");
    });
    server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      // Localman's requests are plain HTTP: a WebSocket on that path is not forwarded.
      if (LocalForward.isForwardUpgrade(req)) {
        socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\ncontent-length: 0\r\n\r\n");
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
    });
    this.server = server;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const addr = server.address();
    const actual = typeof addr === "object" && addr ? addr.port : port;
    this.port = actual;
    this.stopRotation = startLogRotation(logFile(this.config.dir), this.log);
    this.updater.start();
    this.terminal.start();
    this.capture.start();
    // An update made by a tunelo before 3.31.0 left no overlay: fetch this release's own, then start it.
    if (this.updater.info().supported) {
      void installMissingCapture(this.log).then(
        (installed) => installed && this.capture.start(),
        (err: unknown) => this.log(`capture: could not install the screenshot overlay (${(err as Error).message})`),
      );
    }
    this.unwatchCapture = watchCaptureSettings(this.config.dir, (settings) => {
      if (settings.enabled === false) return this.capture.close();
      this.capture.start();
      if (hotkeyOf(settings) !== this.capture.info().hotkey) this.capture.setHotkey(hotkeyOf(settings));
    });
    for (const s of this.core.sessionIds()) this.usage.launched.add(s.provider, s.sessionId);
    this.usage.start();
    this.opsReports.start();
    this.intelTriage?.start();
    // Never rejects: a part of Observatory that cannot start stays off and its status says why.
    await this.observatory.start();
    this.log(`tunelo ${AGENT_VERSION} listening on ws://127.0.0.1:${actual}`);
    return actual;
  }

  /**
   * What the newest heartbeat said of the inbox (online.ts): whether this
   * machine sorts it, how levels reach the server (undefined offline), and
   * since when the owner keeps it on (Unix ms; 0 unknown). Also run after
   * each heartbeat, so an Advisor key set or removed meanwhile starts or
   * stops the reads.
   */
  setInboxTriage(named: boolean, poster: InboxTriageDeps["submit"] | undefined, since = 0): void {
    this.inboxNamed = named;
    this.inboxPoster = poster;
    this.inboxSince = since;
    this.chatInbox.refresh();
  }

  async stop(): Promise<void> {
    this.inboxTriage.stop();
    this.chatInbox.stop();
    this.sessionMessages.stop();
    this.intelReader.stop();
    this.intelPusher.stop();
    this.archReader.stop();
    this.archTranslator.stop();
    this.archNotes.stop();
    this.archScout.stop();
    this.archDecisions.stop();
    await this.memorySync.stop();
    this.sessionDistiller.stop();
    this.kbCurator.stop();
    await this.chatRemote.close();
    await this.browser.close();
    this.unwatchCapture?.();
    this.capture.close();
    this.updater.stop();
    // The terminal process and its shells keep running (they outlive the agent).
    this.terminal.stop();
    this.stopRotation?.();
    clearTimeout(this.announcing);
    this.peers.stop();
    this.keyChangedPushes.stop();
    this.sshPushes.stop();
    this.machinePipes.closeAll("shutdown");
    for (const c of this.connections) c.close(1001, "shutting down");
    await new Promise<void>((r) => (this.wss ? this.wss.close(() => r()) : r()));
    this.server?.closeAllConnections?.();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
    this.opsReports.stop();
    this.intelTriage?.stop();
    await this.usage.stop();
    for (const p of this.providers) await p.accounts?.stop?.();
    clearTimeout(this.announcingProjects);
    this.projects.stop();
    this.workspaces.stop();
    // Its queues go into the store before the store closes; never rejects.
    await this.observatory.stop();
    await this.core.stop();
  }

  /** Wired once the machine is registered with the chat server. */
  setNotify(fn: (thread: ThreadSummary, pending: number, providerId: string) => void): void {
    this.opts.notify = fn;
  }

  /** Wired once the machine is registered with the chat server. */
  setNotifyUsage(fn: () => Promise<void>): void {
    this.opts.notifyUsage = fn;
  }

  /** Wired once the machine is registered with the chat server. */
  setNotifyAdvisor(fn: () => Promise<void>): void {
    this.opts.notifyAdvisor = fn;
  }

  /** Wired once the machine is registered with the chat server; unset when it leaves. */
  setNotifyMachineKeyChanged(fn: ((machineId: string) => Promise<void>) | undefined): void {
    this.notifyKeyChanged = fn;
  }

  /** Wired once the machine is registered with the chat server; unset when it leaves. */
  setNotifyMachineSsh(fn: ((machineId: string, count: number) => Promise<void>) | undefined): void {
    this.notifySsh = fn;
  }

  /**
   * Turns SSH from the account's other machines on or off (`tunelo config
   * machine-ssh`, which asks the person first); off closes every SSH pipe
   * into this machine now. The consent log says so.
   */
  async setMachineSsh(on: boolean): Promise<boolean> {
    const now = await this.machineSsh.set(on);
    this.audit.write({ device: "local", action: "machine_ssh_switch", path: "", detail: now ? "on" : "off" });
    if (!now) this.machinePipes.closeAll("machine_ssh_off");
    return now;
  }

  /**
   * `tunelo connect <machine> <port>`: opens a pipe to port on another
   * machine of the account and the one-time door the command takes it at.
   * Rejects with why the link or the pipe did not open.
   */
  async openMachinePipe(target: string, port: number): Promise<PipeDoor> {
    const link = await this.peers.link(target);
    // The terminal processes hold the pipe (and take it direct) when they can.
    return openPipeDoor(link, port, (await this.terminal.pipesReady()) ? this.terminal : undefined);
  }

  /** `tunelo term`: a shell on another machine of the account and the one-time door to take it at. */
  async openMachineShell(target: string, cols: number, rows: number): Promise<ShellDoor> {
    return openShellDoor(await this.peers.link(target), cols, rows);
  }

  /** Wired once the machine is registered with the chat server; unset when it leaves. */
  setNotifySessionMessage(fn: ((machineId: string, threadId: string, waiting: number) => Promise<void>) | undefined): void {
    this.notifySessionMessage = fn;
  }

  /**
   * Turns messages from the account's other machines' sessions on or off
   * (`tunelo config session-messages`); what waits stays until decided or
   * expired. The consent log says so.
   */
  async setSessionMessages(on: boolean): Promise<boolean> {
    const now = await this.sessionMessagesSwitch.set(on);
    this.audit.write({ device: "local", action: "session_messages_switch", path: "", detail: now ? "on" : "off" });
    return now;
  }

  /** The sessions of another machine of the account its AIs may write to (chat_list_remote_sessions). */
  async remoteSessions(target: string): Promise<{ machine: SiblingMachine; sessions: RemoteSession[] }> {
    const link = await this.peers.link(target);
    const r = await link.request({ case: "remoteSessionList", value: {} });
    if (r.case === "remoteSessionListResult") return { machine: link.machine, sessions: r.value.sessions };
    throw new Error(`${link.machine.name}: ${r.case === "error" ? r.value.message : "an answer tunelo does not know"}`);
  }

  /**
   * A message of this machine's session fromThread to a session of another
   * machine (chat_send_to_session, after its card or as an allowed pair).
   */
  async sendToSession(fromThread: string, target: string, toThread: string, text: string): Promise<{ machine: SiblingMachine; delivered: boolean }> {
    const link = await this.peers.link(target);
    const fromTitle = this.core.list().find((t) => t.id === fromThread)?.title ?? "";
    const r = await link.request({ case: "sessionMessageSend", value: { fromThread, fromTitle: fromTitle.slice(0, MAX_TITLE), toThread, text } });
    if (r.case !== "sessionMessageQueued") throw new Error(`${link.machine.name}: ${r.case === "error" ? r.value.message : "an answer tunelo does not know"}`);
    this.sessionMessages.sent(fromThread, { machineId: link.machine.id, machine: link.machine.name, thread: toThread }, r.value.delivered);
    return { machine: link.machine, delivered: r.value.delivered };
  }

  /** This machine's session may send to toThread of target without a card (an allowed pair under its hourly limit). */
  mayAutoSend(fromThread: string, target: string, toThread: string): boolean {
    const machine = this.config.findSibling(target);
    return machine !== undefined && this.sessionMessages.mayAutoSend(fromThread, machine.id, toThread);
  }

  /** Hears when links to or from other machines open or close (online.ts beats faster meanwhile). */
  setOnMachineLinks(fn: (() => void) | undefined): void {
    this.onMachineLinks = fn;
  }

  /** A link to or from another machine of the account is open now. */
  machineLinksOpen(): boolean {
    return this.peers.openCount > 0 || [...this.connections].some((c) => c.isOpen && c.isSibling);
  }

  /**
   * A question to Advisor ended: devices following its thread read the
   * answer from the journal; when none follows it now, or none looked at the
   * machine lately (a phone locked meanwhile), one content-free push says
   * Advisor answered.
   */
  private async advisorAnswered(threadId: string): Promise<void> {
    const watched = Date.now() - this.lastPing < PING_FRESH_MS && [...this.connections].some((c) => c.follows(threadId));
    if (watched) return;
    const push = this.opts.notifyAdvisor;
    if (!push) return;
    try {
      await push();
    } catch (err) {
      this.log(`advisor: answer push not sent (${(err as Error).message})`);
    }
  }

  /** The usage rules switched on now (the user's switches over the defaults). */
  /** What devices are told of the chat access setting (ChatAccessState). */
  private chatAccessState(): ReturnType<typeof chatAccessStateBody> {
    return chatAccessStateBody({
      settings: this.chatAccess.settings(),
      chats: this.chatAccess.chats(),
      providerIds: this.providers.map((p) => p.id),
      sandboxAvailable: chatSandboxAvailable(),
      platform: process.platform,
    });
  }

  private usageRules(): RuleSwitches {
    return ruleSwitches(this.config.get().usageRules);
  }

  /**
   * Usage hints for running sessions: the details to every connected device
   * over the sealed link, and one content-free push through the chat server
   * for the devices not looking. Delivered when either got through.
   */
  private async deliverUsageHints(all: UsageHint[], sentAt: number): Promise<boolean> {
    // Advisor's sessions are hidden from the user: no hint, no push for them (recorded as handled).
    const advisor = this.core.advisorSessionIds();
    const hints = all.filter((h) => !advisor.has(h.sessionId.toLowerCase()));
    if (hints.length === 0) return true;
    let reached = false;
    for (const c of this.connections) {
      if (!c.isOpen) continue;
      for (const h of hints) c.announce({ case: "usageSuggestion", value: usageSuggestionBody({ ...h, notifiedAt: sentAt }) });
      reached = true;
    }
    const push = this.opts.notifyUsage;
    if (push) {
      try {
        await push();
        reached = true;
      } catch (err) {
        this.log(`usage: hint push not sent (${(err as Error).message})`);
      }
    }
    return reached;
  }

  /** The machine's key pair; there once start() loaded it. */
  get keyPair(): KeyPair {
    if (!this.key) throw new Error("the machine key is not loaded yet");
    return this.key;
  }

  get publicKey(): Uint8Array {
    return this.keyPair.publicKey;
  }

  /** The device keys with an open link now, for the heartbeat. */
  connectedDeviceKeys(): Uint8Array[] {
    const seen = new Map<string, Uint8Array>();
    for (const c of this.connections) {
      const k = c.isOpen ? c.deviceKey : undefined;
      if (k) seen.set(toBase64Url(k), k);
    }
    return [...seen.values()];
  }

  /**
   * The owner's devices as Chat just listed them: stored with the time, and
   * compared with the list before. A device that left the list (revoked on
   * the web, or its session ended) loses every link and terminal now; both
   * changes go to the consent log.
   */
  applyTrustedDevices(list: readonly TrustedDevice[]): void {
    const { added, removed } = this.config.syncTrustedDevices(list);
    this.trust.listed(added.map((d) => d.key));
    for (const d of added) {
      this.audit.write({ device: deviceLabel(d.key, d.name), action: "device_added", path: "", detail: d.platform });
      this.log(`new device of the account: ${deviceLabel(d.key, d.name)}`);
    }
    for (const d of removed) {
      this.audit.write({ device: deviceLabel(d.key, d.name), action: "revoke", path: "", detail: "revoked by the account" });
      this.log(`device revoked by the account: ${deviceLabel(d.key, d.name)}`);
      this.dropDevice(d.key);
    }
  }

  /**
   * The account's other machines as Chat just listed them (ADR 0048): stored,
   * and a machine that left the list loses every link to and from this one
   * now. Both changes go to the consent log.
   */
  applySiblingMachines(list: readonly SiblingMachine[]): void {
    const { added, removed } = this.config.syncSiblingMachines(list);
    this.refreshSshConfig();
    this.trust.listed(added.map((m) => m.key));
    for (const m of added) {
      this.audit.write({ device: `machine ${deviceLabel(m.key, m.name)}`, action: "device_added", path: "", detail: m.os });
      this.log(`new machine of the account: ${deviceLabel(m.key, m.name)}`);
    }
    for (const m of removed) {
      this.audit.write({ device: `machine ${deviceLabel(m.key, m.name)}`, action: "revoke", path: "", detail: "removed from the account" });
      this.log(`machine removed from the account: ${deviceLabel(m.key, m.name)}`);
      this.dropDevice(m.key);
      this.peers.drop(m.key);
    }
  }

  /** Rewrites ~/.ssh/tunelo_config from the machines listed now, once `tunelo ssh setup` included it. */
  private refreshSshConfig(): void {
    try {
      if (this.opts.sshHome === undefined) return;
      const paths = sshPaths(this.opts.sshHome);
      if (!hasInclude(paths)) return;
      if (writeTuneloSsh(paths, tuneloSshConfig(this.config.siblingMachines(), selfCommand(), process.platform))) this.log("rewrote ~/.ssh/tunelo_config");
    } catch (err) {
      this.log(`could not rewrite ~/.ssh/tunelo_config: ${(err as Error).message}`);
    }
  }

  /**
   * The machine left the owner's account (removed on the web, or `tunelo
   * logout`): it trusts no device and no other machine until Chat lists them
   * again, and every link, in or out, closes now.
   */
  leftAccount(): void {
    const keys = this.config.get().trustedDevices?.list.map((d) => d.key) ?? [];
    this.config.update((c) => {
      c.trustedDevices = { list: [], syncedAt: 0, revoked: c.trustedDevices?.revoked ?? [] };
      c.siblingMachines = { list: [], revoked: c.siblingMachines?.revoked ?? [] };
    });
    for (const c of this.connections) c.close(4001, "the machine left the account");
    this.peers.closeAll();
    for (const k of keys) this.terminal.revokeDevice(k);
  }

  /** Cuts every live connection of a revoked device or machine (whole base64url key), and its terminal links, direct ones included. */
  private dropDevice(key: string): void {
    for (const c of this.connections) {
      const k = c.peerKey;
      if (k && toBase64Url(k) === key) c.close(4001, "revoked");
    }
    this.terminal.revokeDevice(key);
  }

  private accept(ws: WebSocket): void {
    const handshaking = [...this.connections].filter((c) => !c.isOpen).length;
    if (this.connections.size >= MAX_CONNECTIONS || handshaking >= MAX_HANDSHAKING) {
      ws.close(1013, "busy");
      return;
    }
    const conn = new Connection(
      { send: (d) => ws.send(d), close: (code, reason) => ws.close(code, reason), buffered: () => ws.bufferedAmount },
      {
        core: this.core,
        config: this.config,
        audit: this.audit,
        machineKey: () => this.keyPair,
        trust: this.trust,
        machinePipes: this.machinePipes,
        onRefused: (key, verdict) => this.log(`refused a device (${deviceLabel(key)}): ${refusalReason(verdict)}`),
        // Another machine got in: Chat is asked at once whether it still lists it (ADR 0048).
        onSiblingOpened: (key) => {
          this.log(`linked from machine ${deviceLabel(key, this.config.siblingByKey(key)?.name)}`);
          void this.trust.refresh();
          this.onMachineLinks?.();
        },
        machineInfo: () => this.machineInfo(),
        isSensitive: this.isSensitive,
        providers: this.providers,
        projects: this.projects,
        localForward: this.localForward,
        browser: this.browser,
        capture: this.capture,
        updater: this.updater,
        services: this.services(),
        terminal: this.terminal,
        workspaces: this.workspaces,
        commitMessage: (req) =>
          writeCommitMessage(
            { providers: this.providers, staged: (id) => this.workspaces.stagedChanges(id), detect: (p) => this.detect(p), account: (providerId) => this.accountsOf(providerId)?.selectedScope() },
            req,
          ),
        usage: this.usageApi,
        advisorKeys: this.advisorKeys,
        onAdvisorKey: () => this.advisorKeyChanged(),
        advisorAuto: { available: () => this.sessionMcpEnabled(), set: (on, device) => this.setAdvisorAuto(on, device) },
        macFolders: this.macFolders,
        observatory: this.observatory.hub,
        chatInbox: this.chatInbox,
        sessionMessages: this.sessionMessages,
        chatAccess: { set: (input) => this.chatAccess.set(input), setChat: (chatId, input) => this.chatAccess.setChat(chatId, input), state: () => this.chatAccessState() },
        ...(this.quickWriter ? { quickWrite: this.quickWriter } : {}),
        onPing: () => (this.lastPing = Date.now()),
      },
    );
    this.connections.add(conn);
    const timer = setTimeout(() => {
      if (!conn.isOpen) conn.close(1008, "handshake timeout");
    }, HANDSHAKE_TIMEOUT_MS);
    const idle = setInterval(() => {
      if (Date.now() - conn.lastSeen > IDLE_TIMEOUT_MS) conn.close(1001, "idle");
    }, 15_000);
    ws.on("message", (data, isBinary) => {
      if (!isBinary) return conn.close(1003, "binary only");
      const buf = Array.isArray(data) ? Buffer.concat(data) : Buffer.from(data as ArrayBuffer);
      conn.receive(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    });
    ws.on("close", () => {
      clearTimeout(timer);
      clearInterval(idle);
      conn.close();
      this.connections.delete(conn);
      if (conn.isSibling) this.onMachineLinks?.();
    });
    ws.on("error", () => conn.close());
  }

  /** The account picked on the machine for this AI; undefined for its own sign-in, or when its accounts cannot be read. */
  private selectedScope(providerId: string): AccountScopeRef | undefined {
    try {
      return this.accountsOf(providerId)?.selectedScope();
    } catch {
      return undefined; // the accounts cannot be read: sessions say so when they open
    }
  }

  /**
   * The account a new terminal runs an AI's CLI on, prepared like a session's.
   * Preparing it may fail (a settings copy the system refused): the picked
   * account still applies, never the AI's own sign-in in its place; only
   * accounts that cannot be read at all leave the shell on its own sign-in.
   */
  private shellScope(providerId: string): AccountScopeRef | undefined {
    try {
      return this.accountsOf(providerId)?.sessionAccount().scope;
    } catch (err) {
      this.log(`terminal: ${providerId} account not prepared (${(err as Error).message})`);
      return this.selectedScope(providerId);
    }
  }

  /**
   * A Claude account is signed in on the machine. The heartbeat sends it as
   * its work_credentials flag, which older webs still filter machines on.
   */
  claudeSignedIn(): Promise<boolean> {
    return this.signedIn();
  }

  /** Claude and its account picked on the machine, for a read-only AI turn; undefined when it is not installed or nobody is signed in. */
  private async claudeAccess(): Promise<ClaudeAccess | undefined> {
    const provider = this.providerById(CLAUDE_PROVIDER_ID);
    if (!provider) return undefined;
    const detected = await this.detect(provider);
    if (!detected.installed || detected.loginState === "needs-login") return undefined;
    const bin = await findClaude();
    if (!bin) return undefined;
    const dir = this.selectedScope(CLAUDE_PROVIDER_ID)?.dir;
    return { bin, ...(dir ? { accountDir: dir } : {}) };
  }

  /** What a provider reports, for the account picked on the machine; cached a minute. */
  private async detect(p: AgentProvider): Promise<Detected> {
    const account = this.selectedScope(p.id);
    const key = `${p.id}\n${account?.dir ?? ""}`;
    const hit = this.detected.get(key);
    if (hit && Date.now() - hit.at < 60_000) return hit.value;
    const value = await p.detect(account ? { account } : {});
    this.detected.set(key, { at: Date.now(), value });
    return value;
  }

  /** The user's AI memory index for a chat session (kb_memory_index on Chat's server); null when the Knowledge Base cannot say (no kb:read, offline). */
  private async memoryIndex(chatId: string): Promise<MemoryIndex | null> {
    const kb = toolGroup("kb");
    const id = Number(chatId);
    // The user turned the Knowledge Base tools off on this machine: no memory either.
    if (!kb || !servedGroups(this.config.get()).includes("kb") || !Number.isSafeInteger(id) || id <= 0) return null;
    const result = await this.chatRemote.call(kb, "memory_index", { chat_id: id });
    const first = result.content[0];
    if (result.isError || first?.type !== "text") return null;
    try {
      return parseMemoryIndex(JSON.parse(first.text));
    } catch {
      return null;
    }
  }

  async machineInfo(): Promise<MachineInfo> {
    const c = this.config.get();
    const forward = this.localForward.state();
    const providers = [];
    for (const p of this.providers) {
      const d = await this.detect(p);
      if (!d.installed) continue;
      providers.push({
        id: p.id,
        name: p.name,
        version: d.version ?? "",
        loginState: d.loginState === "ok" ? LoginState.OK : d.loginState === "needs-login" ? LoginState.NEEDS_LOGIN : LoginState.UNKNOWN,
        // Devices also check MachineInfo.terminal before offering it. What the facets give is said from the facets.
        capabilities: { ...p.capabilities, terminal: p.terminal !== undefined, chatTakesTerminal: p.terminal !== undefined, commitMessage: p.writer !== undefined, accounts: p.accounts !== undefined },
        untestedVersion: Boolean(d.untestedVersion),
        defaultModel: d.defaultModel ?? "",
      });
    }
    return create(MachineInfoSchema, {
      name: c.machineName || hostname(),
      os: platform(),
      arch: arch(),
      agentVersion: AGENT_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      providers,
      home: homedir(),
      recentDirs: this.core.recentDirs(),
      pinnedDirs: c.pinnedDirs,
      openSessions: this.core.openSessions(),
      maxSessions: this.core.limit,
      memoryMb: Math.round(process.memoryUsage().rss / 1e6),
      settings: { localForward: forward.enabled, localForwardAvailable: forward.available },
      macFolders: this.macFolders.list().map((f) => ({ path: f.path, access: MAC_ACCESS[f.access] })),
      attachments: attachmentLimitsBody(this.core.attachmentLimits),
      gitChanges: true,
      browser: { available: this.browser.available(), running: this.browser.running(), clearable: true, tabs: true, transfer: true },
      capture: this.capture.info(),
      agentUpdate: this.updater.info(),
      terminal: this.terminal.availability(),
      advisor: { available: this.sessionMcpEnabled(), ...this.advisorStatus() },
      runtime: agentRuntimeBody({
        pid: process.pid,
        startedAt: PROCESS_STARTED_AT,
        linkPort: this.port,
        mcpPort: portOf(this.opts.mcp?.httpUrl),
        observatory: observatoryRuntime(this.observatory.status(), this.config.get().observatory?.otlpPort),
        controlPort: this.controlPort,
        tunnels: this.heldTunnels(),
        restartable: this.restartable(),
      }),
    });
  }

  /** Only the installed single file restarts, and only where something starts it again (as an update). */
  private restartable(): boolean {
    return isCompiled() && supervised(this.config.dir);
  }

  /** What a device may do to tunelo and its services (agent-services.ts); each change is announced to every device. */
  private services(): AgentServices {
    return {
      restartable: () => this.restartable(),
      // Lets the Ack out first, as an update's restart does.
      restart: () => setTimeout(() => process.exit(0), 500),
      observatory: {
        setEnabled: async (on) => {
          await this.observatorySwitch.setEnabled(on);
          void this.announceInfo();
        },
        restart: async () => {
          await this.observatorySwitch.restart();
          void this.announceInfo();
        },
      },
      closeTunnel: (id) => {
        const closed = this.closeHeldTunnel(id, "closed from Chat");
        if (closed) void this.announceInfo();
        return closed;
      },
    };
  }

  /** Sessions run with tunelo's MCP: the service has one and the machine did not turn it off. */
  private sessionMcpEnabled(): boolean {
    return this.opts.mcp !== undefined && this.config.get().sessionMcp !== false;
  }

  private advisorStatus(): MessageInitShape<typeof AdvisorStatusSchema> {
    const s = this.advisorKeys.status();
    return {
      keySet: s.keySet,
      keyFingerprint: s.fingerprint,
      setByDevice: s.setByDevice,
      setAt: BigInt(s.setAt),
      auto: this.config.get().advisorAuto === true,
      keySource: ADVISOR_KEY_SOURCES[s.source],
      // This tunelo takes the account's key (AdvisorKeyShareBegin and the requests beside it).
      keyShare: true,
    };
  }

  /**
   * Automatic Advisor for every session of the machine (AdvisorSetAuto): kept
   * in the config, every session follows at once, every device hears the
   * machine's info again. Nothing happens when it already is so.
   */
  setAdvisorAuto(on: boolean, device: string): void {
    if ((this.config.get().advisorAuto === true) === on) return;
    this.config.update((c) => {
      if (on) c.advisorAuto = true;
      else delete c.advisorAuto;
    });
    this.core.advisorAutoChanged();
    this.audit.write({ device, action: on ? "advisor_auto_on" : "advisor_auto_off", path: "", detail: "" });
    void this.announceInfo();
  }

  /**
   * Advisor's key was set or removed (from a device, or `tunelo advisor` on
   * the machine): the key is hidden from this process's output from now on
   * and every connected device hears the machine's info again.
   */
  advisorKeyChanged(): void {
    void this.advisorKeys.loadForRedaction().catch((err: unknown) => this.log(`advisor: ${redact((err as Error).message)}`));
    void this.announceInfo();
  }

  /** Sends the machine's info to every connected device, unasked. */
  private async announceInfo(): Promise<void> {
    try {
      const value = await this.machineInfo();
      for (const c of this.connections) if (c.isOpen) c.announce({ case: "machineInfo", value });
    } catch (err) {
      this.log(`machine info: not announced (${(err as Error).message})`);
    }
  }

  /**
   * Tells every connected device each AI's accounts, its pick and usage, and
   * where each session stands. Changes that come together go out as one.
   */
  private announceAccounts(): void {
    if (this.announcing) return;
    this.announcing = setTimeout(() => {
      this.announcing = undefined;
      void readAccounts(this.providers, (f) => f.view()).then((reads) => {
        const value = { accounts: accountListBody(reads), sessions: this.core.accountStates() };
        for (const c of this.connections) if (c.isOpen) c.announce({ case: "machineAccounts", value });
      });
    }, ANNOUNCE_DELAY_MS);
    this.announcing.unref?.();
  }

  private maybePush(thread: ThreadSummary): void {
    // Advisor's threads never wait for the user (nothing asks there); never a "needs you" push for one.
    if (thread.kind === ThreadKind.ADVISOR) return;
    setTimeout(() => {
      const now = this.core.list().find((t) => t.id === thread.id);
      if (!now || now.state !== ThreadState.WAITING) return;
      if (Date.now() - this.lastPing < PING_FRESH_MS) return;
      const waiting = this.core.list().filter((t) => t.pending > 0 && t.kind !== ThreadKind.ADVISOR);
      const pending = waiting.reduce((n, t) => n + t.pending, 0);
      const ais = new Set([now.provider, ...waiting.map((t) => t.provider)]);
      if (this.opts.notify) this.opts.notify(now, pending, ais.size === 1 ? now.provider : "");
      else this.log(`needs you: "${now.title}" (${pending} waiting)`);
    }, PUSH_DELAY_MS).unref?.();
  }
}

function refusalReason(verdict: string): string {
  if (verdict === "stale") return "this machine has not reached Chat for over 24 hours";
  if (verdict === "revoked") return "revoked by the account";
  return "not a device of the machine's account";
}

/** The port of a local URL; undefined without one. */
function portOf(url: string | undefined): number | undefined {
  if (!url) return undefined;
  const port = Number(new URL(url).port);
  return Number.isInteger(port) && port > 0 ? port : undefined;
}

/**
 * The ticket of a thread's CLI in a terminal that outlived a restart of the
 * service, by its hash, live again for advisor_weigh only (the only scope a
 * terminal's CLI holds); none when the machine turned tunelo's MCP off, or
 * when another program held the endpoint's port (it may have heard the ticket).
 */
export function terminalMcpRestore(mcp: McpHost, config: ConfigStore): (threadId: string, hash: string) => { release(): void } | undefined {
  return (threadId, hash) => {
    if (config.get().sessionMcp === false || mcp.httpPortMoved || !mcp.tickets.restore(hash, threadId, "advisor-weigh")) return undefined;
    return { release: () => mcp.releaseHash(hash) };
  };
}

/**
 * A new session's MCP: a ticket of `mcp` for the thread, ended with the
 * session; none when the machine turned tunelo's MCP off (`sessionMcp: false`).
 * With `browser`, it hears what happened in the tunelo browser. A ticket of
 * scope "advisor-weigh" (the AI's CLI in a terminal) offers advisor_weigh
 * only: no browser notices.
 */
export function sessionMcpFor(
  mcp: McpHost,
  config: ConfigStore,
  browser?: RemoteBrowser,
): (threadId: string, scope?: TicketScope) => SessionMcpLease | undefined {
  return (threadId, scope = "session") => {
    if (config.get().sessionMcp === false) return undefined;
    const ticket = mcp.tickets.issue(threadId, scope);
    // Served by this process when it listens; otherwise the session starts `tunelo mcp`.
    const url = mcp.httpUrl ? { url: mcp.httpUrl } : {};
    if (scope === "advisor-weigh") {
      return {
        ticket,
        configDir: config.dir,
        ...url,
        advisorWeighOnly: true,
        // advisor_weigh is never a write: nothing to approve or describe.
        approveWrite: () => undefined,
        describeWrite: () => Promise.resolve(undefined),
        release: () => mcp.release(ticket),
      };
    }
    // The Chat and Localman tool lists, ready by the time claude asks for them.
    mcp.warm();
    return {
      ticket,
      configDir: config.dir,
      ...url,
      approveWrite: (exposed, input) => mcp.approve(ticket, exposed, input),
      describeWrite: (exposed, input) => mcp.describeWrite(exposed, input, ticket),
      ...(browser ? { browserNotices: () => browser.takeNotices(ticket) } : {}),
      release: () => mcp.release(ticket),
    };
  };
}
