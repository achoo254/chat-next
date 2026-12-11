// The agent core: threads (chat windows), their AI sessions, the journal,
// permission prompts, the session limit and idle parking. Knows nothing about
// the network or which AI runs; adapters plug in through AgentProvider.
import { ACTIONS, type EffectiveAccess, SCOPES, within } from "../chat-access/effective-access.ts";
import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { ChildProcess } from "../terminal/child-processes.ts";

/** Whether sessions no thread owns may end in a terminal switch (terminalOrphansQuiet). */
export type OrphanVerdict = { hold: "" | "shell" | "cli" | "unknown"; why: string };
import { create } from "@bufbuild/protobuf";
import {
  ActivityPhase,
  type Answers,
  type Cursor,
  Decision,
  ErrorCode,
  ErrorReason,
  type Item,
  ProjectConfigLevel,
  PromptState,
  Role,
  ThreadKind,
  ThreadState,
  type ThreadActivity,
  ThreadActivitySchema,
  type ThreadSummary,
  ThreadSummarySchema,
  type ThreadInfo,
  ThreadInfoSchema,
  TodoState,
  ToolKind,
  TurnState,
} from "@achoo254/chat-proto/remote/remote";
import { type Resume, conversationBreakItem, isConversationBreak, resumeFrom } from "@achoo254/chat-remote-protocol";
import type { AuditLog } from "../safety/audit-log.ts";
import { mentionsSensitive } from "../safety/sensitive-paths.ts";
import type { MacFolderGate } from "../safety/mac-folders.ts";
import { type Page, earlierPage, pageSize, tailPage } from "../threads/journal-pages.ts";
import type {
  AgentProvider,
  ApprovalAnswer,
  ApprovalRequest,
  AskUser,
  HistoryEntry,
  ImageInput,
  SessionNote,
  LocalSession,
  AccountScopeRef,
  AccountSuggestion,
  DetectOptions,
  ProviderEvent,
  ProviderInfo,
  ProviderSession,
  Question,
  QuestionAnswer,
  QuestionRequest,
  SessionHistory,
  SessionPage,
  SessionQuery,
  WriteCard,
  ToolKind as Kind,
  TerminalLaunch,
  TerminalRunner,
  TurnStats,
} from "../providers/types.ts";
import { buildHandoff, gitChanges } from "../threads/handoff.ts";
import { type GitChangesResult, type GitFileChange, readGitChanges, readGitFileDiff } from "../threads/git-changes.ts";
import { gitBranch, gitRoot } from "../safety/dirs.ts";
import { previewLine } from "./preview.ts";
import { type ItemBody, Journal } from "../threads/journal.ts";
import { type SessionMcpLease, type TicketScope, ticketHash } from "../mcp/session-tickets.ts";
import { advisorNoteCommand, advisorStopCommand } from "../mcp/session-mcp-launch.ts";
import { AttachmentError, type AttachmentLimits, type UploadPiece, Uploads } from "../attachments/uploads.ts";
import { keptImage, prepareAttachments, textForAi, userWords } from "../attachments/message-attachments.ts";
import { type AdvisorToolName, type NoteState, advisorNote, noteStateAfterToggle, stopReminder, withNote } from "../advisor/advisor-instructions.ts";
import { advisorResultOf, isAdvisorWeigh } from "../advisor/advisor-tools.ts";
import { type AdvisorCall, verdictItem } from "../advisor/advisor-verdict.ts";
import {
  ADVISOR_STOP_GRACE_MS,
  ADVISOR_TITLE,
  ADVISOR_TURN_MS,
  type AdvisorAttachmentInput,
  type AdvisorToneInput,
  AdvisorQueue,
  type SavedQuestion,
  QUEUE_MAX,
  advisorPrompt,
  advisorScratchDir,
  advisorSessionNote,
  questionRefusal,
} from "../advisor/advisor-thread.ts";
import type { GitFailure } from "../advisor/git-failure-memory.ts";
import { imageType } from "../attachments/image-type.ts";
import { ATTACHMENTS_FOLDER, saveInFolder } from "../attachments/project-files.ts";
import { type Trash, systemTrash } from "../safety/trash.ts";
import { MEMORY_INDEX_WAIT_MS, type MemoryIndex, hasChatContext, memoryBlock, withMemory } from "./chat-memory.ts";
import { ProjectConfigStore } from "./project-config.ts";
import { type SessionHit, searchSessions } from "./session-search.ts";
import { redact } from "../mcp/redact.ts";

/** A refusal devices can say in the user's language: `reason` (+ `subject`) is stable, `message` is English. */
export class AgentError extends Error {
  readonly reason: ErrorReason;
  readonly subject: string;
  /** A failed git write of a workspace the machine keeps for Advisor (Error.failure_id); unset for anything else. */
  failureId?: string;

  constructor(
    readonly code: ErrorCode,
    message: string,
    detail: { reason?: ErrorReason; subject?: string } = {},
  ) {
    super(message);
    this.reason = detail.reason ?? ErrorReason.UNSPECIFIED;
    this.subject = detail.subject ?? "";
  }
}

/** Longest ThreadRespond.deny_message accepted. */
export const DENY_MESSAGE_MAX = 4000;

type Segment = { provider: string; model: string; sessionId?: string; startedSeq: string };

type ThreadMeta = {
  id: string;
  title: string;
  dir: string;
  provider: string;
  model: string;
  projectSettings: boolean;
  createdAt: number;
  updatedAt: number;
  segments: Segment[];
  /** Picked on a device; unset follows the machine's own AI settings. */
  effort?: string;
  permissionMode?: string;
  /** The mode the machine's own settings started the last session in. */
  machineMode?: string;
  /** The account of the thread's AI the last session opened with; unset for the AI's own sign-in. */
  accountId?: string;
  /** Last statusline data, kept so a parked or restarted thread still shows it. */
  info?: Omit<ProviderInfo, "rateLimits" | "account">;
  /**
   * Allow rules the user gave "for the session" on this thread (the AI's own
   * rule syntax), handed back whenever its session opens again: after an
   * account switch, parking or a restart of the service. Cleared when the
   * thread moves to another AI.
   */
  sessionRules?: string[];
  /**
   * How far the AI's own transcript of the session (`sessionId`) is in the
   * journal: what was appended after `end` came from elsewhere (a terminal,
   * an IDE) and is read in before the thread goes on.
   */
  history?: { sessionId: string; end: number };
  /** Hidden from the list on every device (ThreadSetArchived). */
  archived?: boolean;
  /** The session's automatic Advisor is on (ThreadSetAdvisor); unset when off. */
  advisor?: boolean;
  /** "advisor": Advisor's own thread of its folder and AI (ThreadKind ADVISOR); unset for an ordinary session. */
  kind?: "advisor";
  /** An Advisor thread's questions not started yet, oldest first: they go on after a restart (without what the machine added). */
  advisorQueue?: SavedQuestion[];
  /** The conversation of the Chat app this thread is the AI session of (ThreadCreate.chat), as a decimal string; unset for any other thread. */
  chatId?: string;
  /** The user picked the model on a device: the router (model-router.ts) leaves it alone from then on. */
  modelPinned?: boolean;
  /** The user opened this chat's session with the AI's memory off (ChatLink.memory_off): no index, no remembering. */
  memoryOff?: boolean;
  /** The chat inbox brought other people's messages into this session: whatever it remembers needs the user's approval. */
  fromOthers?: boolean;
  /**
   * The running totals the AI last reported for the session `sessionId`
   * (API time, cost at API prices): a turn's share is what they grew by.
   */
  turnTotals?: { sessionId: string; apiMs: number; costUsd: number };
  /**
   * Questions the service stopped while they waited for the user (an
   * update, a restart): asked again as new cards when it starts.
   */
  reask?: string[];
  /** Unix milliseconds when the machine last closed the thread's session (its last writes to the AI's records may follow). */
  closedAt?: number;
  /**
   * The thread's AI runs in this session of the terminal process `pid` (its
   * own CLI, opened from a device): the terminal is the only writer then.
   * `newSession`: the session id the CLI was started with, undone when it
   * ended before writing a transcript. `startedAt`: Unix ms when the
   * terminal started the CLI, to tell its process apart in the AI's record
   * of running processes (see AgentCore.followTerminal).
   */
  terminal?: {
    session: number;
    pid: number;
    newSession?: string;
    startedAt?: number;
    /**
     * The CLI's automatic Advisor: the SHA-256 of its ticket and the tool it
     * calls, so a restarted service takes that ticket back (the CLI keeps
     * running in the terminal process with it) instead of refusing it.
     */
    advisor?: { ticketHash: string; tool?: AdvisorToolName };
  };
};

/** What the terminal process runs for a thread's AI in its terminal (see TerminalRunner). */
export type TerminalSpec = { shell: string; args: string[]; cwd: string; env: Record<string, string> };
/** What the running terminal process can take for a launch. */
export type TerminalLaunchOptions = {
  /** The session's ticket may ride in the CLI's environment (tunelo's MCP over HTTP); else `tunelo mcp` over stdio. */
  httpTicket?: boolean;
};

/** A session kept on the machine, as devices see it (LocalSession in the protocol). */
export type LocalSessionView = LocalSession & { threadId: string; busyElsewhere: boolean; sensitive: boolean };

/** What the user agreed to on the device before a session opens (Consent in the protocol). */
/** How long the commands learned for a folder hold before they are listed again (new skills show up). */
const FOLDER_COMMANDS_MS = 5 * 60_000;

export type ConsentGiven = { sensitive: boolean; projectSettings: boolean; trustProject?: boolean };

/** The conversation of the Chat app a thread opens for (ChatLink in the protocol); app is "telegram", "zalo", or "" for Chat itself. */
export type ChatLinkInput = { chatId: bigint; title: string; app: string; memoryOff?: boolean };

/** How much of a call's input an approval card the core puts up itself shows. */
const APPROVAL_INPUT_CHARS = 4_000;

/** Where the AI sessions of Chat conversations opened without a folder work: one folder per chat under tunelo's data. */
export function chatSessionsDir(dataDir: string): string {
  return join(dataDir, "chat-sessions");
}

/** Longest tool output kept from a transcript read back (live output is kept whole). */
const HISTORY_OUTPUT_MAX = 64 * 1024;

/** At most this many session allow rules per thread; the oldest go first. */
const SESSION_RULES_MAX = 200;

/** Last statusline data of one account of an AI. */
type AccountState = { rateLimits?: ProviderInfo["rateLimits"]; account?: ProviderInfo["account"] };

type Pending = {
  itemId: string;
  kind: "approval" | "question";
  sensitive: boolean;
  resolve: (a: ApprovalAnswer | QuestionAnswer) => void;
};

type Thread = {
  meta: ThreadMeta;
  journal: Journal;
  session?: ProviderSession;
  starting?: Promise<ProviderSession>;
  queued: boolean;
  /** Messages for the AI not handed to its session yet, with what tunelo tells the AI about Advisor with each. */
  outbox: { text: string; images?: ImageInput[]; advisor?: PendingNote }[];
  running: boolean;
  turnItem?: string;
  turnCount: number;
  lastActive: number;
  pending: Map<string, Pending>;
  /** Prompts outside the transcript the thread waits on (the browser). */
  outsidePrompts?: number;
  textItems: Map<string, string>;
  dirtyText: Set<string>;
  flushTimer?: ReturnType<typeof setTimeout>;
  /** Running tool calls that name a folder macOS protects and tunelo may not enter yet, by tool id (watchMacStall). */
  macStalls?: Map<string, { folder: string; timer: ReturnType<typeof setTimeout> }>;
  /** tunelo's access to a folder changed while a turn ran: the session restarts once the turn ends (macAccessChanged). */
  reopenAfterTurn?: boolean;
  usage?: { tokens: number; window: number };
  info: Omit<ProviderInfo, "rateLimits" | "account">;
  clientMsgIds: Set<string>;
  /** The open session has not reported its permission mode yet. */
  modeUnseen: boolean;
  /** The idle session is closing to open again on the machine's account of its AI. */
  switching?: Promise<void>;
  /** This turn already reported running out of usage. */
  limitSeen: boolean;
  /** Another account of the same AI with room, offered after this session's account ran out. */
  suggestion?: AccountSuggestion;
  /** One line of the last user or AI text (ThreadSummary.preview). */
  preview: string;
  /** The tool call running now, for "Running: <tool>". */
  runningTool?: { toolId: string; name: string };
  /** Deleted (ThreadDelete): its folder is gone and nothing writes to it again. */
  deleted?: boolean;
  /**
   * Questions asked again after a restart, by item id: their answer goes to
   * the AI as a message, since the call that asked them is gone.
   */
  reasks: Map<string, Question[]>;
  /** The session runs a turn somewhere else on the machine: since when it was last active there, and its tool ("" when unknown). */
  elsewhere?: { since: number; tool: string };
  /** Background shells and subagents its AI still runs (see lookBackground); unset when none. */
  background?: number;
  /** Where the AI's record of the session ended at the last look for activity elsewhere. */
  seenEnd?: number;
  /** The last verdict traceLook wrote, so a steady state logs once. */
  lookNote?: string;
  /** What the turn the machine runs is doing, for ThreadActivity; set only while it runs. */
  activity?: TurnActivity;
  /** Whether the open session loaded the folder's project configuration (meaningful only while it is open). */
  projectLoaded?: boolean;
  /** The access a chat conversation's open session started with, as a key: another one means it opens again. */
  accessKey?: string;
  access?: EffectiveAccess;
  /** The folders closed to that session, as it started with them. */
  accessBlocked?: readonly string[];
  /**
   * The thread's last terminal, now ended: when it started its CLI
   * (ThreadMeta.terminal.startedAt) and when it ended (Unix ms). For
   * OWN_CLI_EXIT_MS after that the CLI may still be exiting, and its holding
   * the session is not another process holding it.
   */
  lastTerminal?: { startedAt: number; endedAt: number };
  /**
   * The thread's CLI is being started in a terminal (terminalLaunch said what
   * runs; terminalStarted or terminalAbandoned comes next): no message goes
   * to the machine's own session meanwhile, so two processes never write it.
   */
  launching?: boolean;
  /**
   * The conversation the thread's CLI in a terminal went on in (/clear, /resume) that has no transcript yet, so
   * the thread cannot follow it: it stays on the earlier one. Once that terminal ends, opening it again would show
   * the earlier conversation, not the one that was on screen; terminalLaunch says so once instead.
   */
  untranscribedHeld?: string;
  /** A message sent in chat is taking the thread back from its CLI in the terminal (takeFromTerminal): others wait for it. */
  takingFromTerminal?: Promise<void>;
  /**
   * Automatic Advisor of the thread's CLI in a terminal (TerminalAdvisor):
   * the one it runs with, from terminalStarted until that terminal ends or
   * the thread goes. `launchLease`: the one of a CLI being started (from
   * terminalLaunch until terminalStarted or terminalAbandoned).
   */
  terminalLease?: TerminalAdvisor;
  launchLease?: TerminalAdvisor;
  /** The open session was given tunelo's MCP (meaningful only while it is open). */
  sessionMcpOpen?: boolean;
  /** What the session was told about its automatic Advisor (advisor-instructions.ts), as the AI got it. */
  advisorNote?: NoteState;
  /** Bumped whenever what the session should hear about Advisor changes (turned on or off, another AI): older notes no longer hold. */
  advisorGen?: number;
  /** Calls to Advisor in flight for the thread: stopped when its turn is interrupted or ends, or its session closes. */
  advisorCalls?: Set<AbortController>;
  /** advisor_weigh calls started and not answered yet, by tool id. */
  advisorOpen?: Map<string, AdvisorCall>;
  /**
   * The running turn as Advisor sees it: its TurnItem, on from its start to
   * now, whether it asked for next steps. `mixed`: another message went to
   * the session while it ran, so which turn ends when is not known (the AI
   * may answer both in one turn or in two): no such turn is flagged
   * advisor_missed, and it is kept past an end until a turn starts on an
   * idle session.
   */
  advisorTurn?: { turnId: string; onAllAlong: boolean; askedNext: boolean; mixed: boolean };
  /** The turn (TurnItem id) the user stopped: an Advisor answer of it that comes late reads as interrupted. */
  advisorStopped?: string;
  /** An Advisor thread's questions waiting for the running one to end. */
  questions?: AdvisorQueue;
  /** The question an Advisor thread runs now: who asked, its turn, and the timers that end it in time. */
  asking?: { clientMsgId: string; device: string; turnItem: string; prompt: string; timer: ReturnType<typeof setTimeout>; grace?: ReturnType<typeof setTimeout> };
  /**
   * An Advisor thread's session resumed and not heard from yet: a resume
   * that fails before the AI says anything starts a new session instead
   * (`failed`: it reported an error already).
   */
  resuming?: { heard: boolean; failed: boolean };
  /** The turn (TurnItem id) of an Advisor thread stopped for running too long: it ends as failed. */
  timedOut?: string;
  /** An Advisor thread is starting its next question (between taking it from the queue and its turn running). */
  advancing?: boolean;
};

/** A note about Advisor waiting with a message: its text, where the session stands once the AI got it, and the generation it holds for. */
type PendingNote = { note: string; state: NoteState; gen: number };

/**
 * What the thread's CLI in a terminal asks Advisor with: the ticket of
 * tunelo's MCP (advisor_weigh only), advisor_weigh as that CLI lists it, and
 * the CLI's conversation that heard Advisor's notes so far (its session id;
 * another one, after /clear or /resume, has heard nothing).
 */
/** `ticketHash`: of the CLI's ticket, kept in meta.terminal so a restarted service takes it back. */
type TerminalAdvisor = { lease: Pick<SessionMcpLease, "release">; ticketHash: string; tool?: AdvisorToolName; session?: string; turn?: TerminalTurn };

/**
 * The CLI's running turn as Advisor sees it, from its message's hook to the
 * end: `onAllAlong` automatic Advisor stayed on since the message; `askedNext`
 * it called advisor_weigh for next steps; `held` its Stop hook already sent it
 * back once.
 */
type TerminalTurn = { onAllAlong: boolean; askedNext: boolean; held: boolean };

/** The running turn's activity: when it started, thinking or writing, output tokens per reply, and the throttle. */
type TurnActivity = {
  startedAt: number;
  phase: "thinking" | "writing";
  /** Output tokens by reply; none until the AI reports any. */
  tokens: Map<string, number>;
  sentAt: number;
  timer?: ReturnType<typeof setTimeout>;
};

/** Activity of a running turn goes to devices at most this often. */
export const ACTIVITY_MS = 1_000;

/** How often threads not run by the machine are looked at for a turn running elsewhere. */
export const ELSEWHERE_POLL_MS = 5_000;

/**
 * Activity within this long after the machine's own session of the thread
 * was last active (or closed) is taken for that session's own late writes,
 * not for something running elsewhere.
 */
const OWN_WRITE_SLACK_MS = 5_000;

/**
 * How long the AI's process of the machine's own session, just closed so the
 * terminal can open the thread, may take to exit before still having the
 * session open counts as another process having it; and how often it is
 * looked at meanwhile.
 */
const PARKED_EXIT_MS = 3_000;
const PARKED_EXIT_POLL_MS = 250;

/** How long after its terminal ended the thread's own CLI may still be exiting, still holding its session. */
const OWN_CLI_EXIT_MS = 15_000;

/**
 * A message sent in chat takes the thread back from its CLI in the terminal
 * only when nothing was written to the session for this long (the CLI is
 * idle, not between two steps of a turn); and waits this long at most for
 * that CLI to exit once its terminal is hung up (SIGHUP, SIGKILL after 2 s).
 */
const TAKE_FROM_TERMINAL_QUIET_MS = 1_500;
const TAKE_FROM_TERMINAL_EXIT_MS = 5_000;

/** How long a thread's git changes are reused before git runs again. */
const GIT_CHANGES_TTL_MS = 2_000;

/** Where one thread stands against the machine's account of its AI (see MachineAccounts.sessions). */
export type SessionAccountState = { threadId: string; provider: string; accountId: string; switchPending: boolean };

/** One account of one AI, as a map key. */
const accountKey = (provider: string, id: string): string => `${provider}\n${id}`;

/** How long a tool call in a folder macOS protects (not yet granted) may run before the turn stops (watchMacStall). */
export const MAC_STALL_MS = 60_000;

export type CoreOptions = {
  dataDir: string;
  /** Diagnostics: one line per call. */
  log?: (line: string) => void;
  providers: AgentProvider[];
  audit: AuditLog;
  isSensitive: (path: string) => boolean;
  /**
   * macOS: throws (MacFolderRefused) for a folder macOS protects that the user
   * has not let tunelo into yet; checked before anything touches the folder.
   */
  assertMacFolder?: (path: string) => void;
  /** macOS: what sessions need of the protected folders (approval cards, the stall watch). */
  macFolders?: MacFolderGate;
  /** Project settings load only in folders the owner trusted (on the machine, or from a device with consent). */
  isTrusted?: (dir: string) => boolean;
  /** Trusts a folder for a device that asked with consent; writes the consent log. */
  trust?: (dir: string, device: string) => void;
  mcpServers?: Record<string, unknown>;
  maxSessions?: number;
  idleMs?: number;
  /** Called when a thread starts waiting for the user. */
  onNeedsInput?: (thread: ThreadSummary) => void;
  /**
   * The account of an AI a new session opens with, made ready for it; the
   * AI's own sign-in ({ id: "" }) when unset or the AI keeps no accounts.
   * Throws when it cannot tell.
   */
  sessionAccount?: (provider: string) => { id: string; scope?: AccountScopeRef };
  /**
   * What the machine's owner lets a Chat conversation's AI session do on this machine (chat-access/): the layers of
   * the machine setting and the AI worked out into one answer, and the folders the owner closed. Unset: a chat's
   * session keeps the machine's own mode and settings, as before the owner could set anything.
   */
  chatAccess?: (provider: string, chatId: string) => { access: EffectiveAccess; blocked: readonly string[]; fence?: { deny: string[]; allow: string[] } };
  /** The picked account of an AI, only looked up (for checking its sign-in). Throws when it cannot tell. */
  selectedScope?: (provider: string) => AccountScopeRef | undefined;
  /**
   * The machine's account of an AI ("" for its own sign-in), only looked up;
   * undefined when it cannot be told or the AI keeps none. Every session of
   * that AI follows it.
   */
  selectedAccountId?: (provider: string) => string | undefined;
  /** Who an account of an AI is signed in as, from what the machine keeps. */
  accountInfo?: (provider: string, id: string) => ProviderInfo["account"] | undefined;
  /** Another account of the same AI with room, for a session whose account ran out of usage. */
  suggestAccount?: (provider: string, exhaustedId: string) => Promise<AccountSuggestion | undefined>;
  /** A session finished moving to the machine's account of its AI. */
  onSessionAccount?: (threadId: string) => void;
  /** tunelo's own MCP for a new session of the thread `threadId`; none when it is off. */
  /** A ticket of tunelo's MCP for the thread; scope "advisor-weigh" for the AI's CLI in a terminal (advisor_weigh only). */
  sessionMcp?: (threadId: string, scope?: TicketScope) => SessionMcpLease | undefined;
  /**
   * The ticket (by its hash) of the thread's CLI that kept running in the
   * terminal across a restart of the service, live again (scope
   * "advisor-weigh"); undefined when it cannot be.
   */
  restoreTerminalMcp?: (threadId: string, ticketHash: string) => Pick<SessionMcpLease, "release"> | undefined;
  /** The machine keeps a key for Advisor (a turn that never asked it is flagged only then). */
  advisorKeySet?: () => boolean;
  /**
   * The model a Chat conversation's session should answer `text` with (model-router.ts), or undefined to keep its
   * model. Unset: no routing (tests, a machine without it).
   */
  routeModel?: (provider: string, text: string) => Promise<string | undefined>;
  /** Automatic Advisor is on for every session of the machine (AdvisorSetAuto), besides the sessions turned on one by one. */
  advisorAuto?: () => boolean;
  /** A folder the machine knows (one of its projects): an Advisor thread opens only in such a folder or one of a session. */
  isKnownFolder?: (dir: string) => boolean;
  /** A git failure of a workspace the machine keeps, for Advisor (workspace/workspaces.ts). */
  gitFailure?: (failureId: string) => GitFailure | undefined;
  /**
   * Ends a session of the machine's terminal (TerminalService.close, which
   * reports it ended): a message sent in chat takes the thread back from its
   * CLI there. Unset: such a message is refused as before.
   */
  closeTerminal?: (session: number) => Promise<void>;
  /**
   * The user's AI memory index (kb memory_index, with the machine's sign-in) for a chat's new session; null when it
   * cannot be read (no Knowledge Base sign-in, offline, too slow). Unset: no memory goes into a session (tests).
   */
  memoryIndex?: (chatId: string) => Promise<MemoryIndex | null>;
  /** Where an Advisor thread opened without a folder works; advisorScratchDir when unset (tests). */
  advisorScratch?: () => string;
  /** How long an Advisor turn may run, and how long its AI may take to end it once stopped; ADVISOR_TURN_MS and ADVISOR_STOP_GRACE_MS when unset (tests). */
  advisorTimes?: { turnMs: number; graceMs: number };
  /**
   * Whether the machine runs its sessions with tunelo's MCP now (it may turn
   * it off); whether `sessionMcp` is given when unset.
   */
  sessionMcpEnabled?: () => boolean;
  /** A session reported plan usage for its account ("" for the AI's own sign-in). */
  onAccountUsage?: (provider: string, id: string, rateLimits: NonNullable<ProviderInfo["rateLimits"]>) => void;
  /** A session this machine opened (chat, resume, terminal) has this id of its AI; may come more than once. */
  onSessionId?: (provider: string, sessionId: string) => void;
  /** Smaller limits for files sent with a message (tests); ATTACHMENT_LIMITS otherwise. */
  attachmentLimits?: Partial<AttachmentLimits>;
  /** Moves files to the operating system's trash (tests record instead). */
  trash?: Trash;
  now?: () => number;
};

const KIND: Record<Kind, ToolKind> = {
  read: ToolKind.READ,
  edit: ToolKind.EDIT,
  shell: ToolKind.SHELL,
  search: ToolKind.SEARCH,
  web: ToolKind.WEB,
  mcp: ToolKind.MCP,
  subagent: ToolKind.SUBAGENT,
  todo: ToolKind.TODO,
  other: ToolKind.OTHER,
};

const TEXT_FLUSH_MS = 50;

export class AgentCore {
  readonly epoch: bigint;
  private threads = new Map<string, Thread>();
  private listeners = new Set<(threadId: string, items: Item[]) => void>();
  private statusListeners = new Set<(summary: ThreadSummary) => void>();
  private deletedListeners = new Set<(threadId: string, trashed: number) => void>();
  private infoListeners = new Set<(threadId: string) => void>();
  private turnEndListeners = new Set<(threadId: string) => void>();
  private activityListeners = new Set<(activity: ThreadActivity) => void>();
  private advisorAnswerListeners = new Set<(threadId: string, clientMsgId: string, state: TurnState) => void>();
  private elsewhereTimer: ReturnType<typeof setInterval> | undefined;
  /** The look for activity elsewhere under way; one at a time. */
  private looking: Promise<void> | undefined;
  /** New session ids given to a CLI being started in a terminal, until the terminal names its session. */
  private pendingTerminalSession = new Map<string, string>();
  /** The latest git changes of each thread's folder (or the read under way), reused for GIT_CHANGES_TTL_MS. */
  private gitReads = new Map<string, { at: number; read: Promise<GitChangesResult> }>();
  /** Plan usage and account of each account of each AI (accountKey; "" for the AI's own sign-in), shared by its threads. */
  private accounts = new Map<string, AccountState>();
  /** The latest command list any session of each AI reported, for that AI's threads that have none yet. */
  private lastCommands = new Map<string, NonNullable<ProviderInfo["commands"]>>();
  /** Commands a session in a folder would offer, learned without a session (listCommands), by commandsKey. */
  private readonly folderCommands = new Map<string, { at: number; list: NonNullable<ProviderInfo["commands"]> }>();
  private readonly learning = new Set<string>();
  private idleTimer: ReturnType<typeof setInterval> | undefined;
  private readonly maxSessions: number;
  private readonly idleMs: number;
  private readonly now: () => number;
  /** Files devices sent for messages not sent yet. */
  private readonly uploads: Uploads;
  /** The folders' project configuration levels. */
  private readonly projectConfigs: ProjectConfigStore;
  private projectConfigListeners = new Set<(dir: string) => void>();

  constructor(private readonly opts: CoreOptions) {
    this.maxSessions = opts.maxSessions ?? 50;
    this.idleMs = opts.idleMs ?? 5 * 60_000;
    this.now = opts.now ?? Date.now;
    mkdirSync(join(opts.dataDir, "threads"), { recursive: true, mode: 0o700 });
    this.uploads = new Uploads(join(opts.dataDir, "uploads"), { now: this.now, ...(opts.attachmentLimits ? { limits: opts.attachmentLimits } : {}) });
    this.projectConfigs = new ProjectConfigStore(opts.dataDir);
    this.epoch = this.bumpEpoch();
    this.loadThreads();
  }

  // --- lifecycle -----------------------------------------------------------

  private get stateFile(): string {
    return join(this.opts.dataDir, "state.json");
  }

  /** Bumps the epoch and restores machine-wide statusline data. */
  private bumpEpoch(): bigint {
    let state: {
      epoch?: number;
      accounts?: Record<string, AccountState>;
      commands?: Record<string, NonNullable<ProviderInfo["commands"]>>;
    } = {};
    try {
      state = JSON.parse(readFileSync(this.stateFile, "utf8")) as typeof state;
    } catch {
      // first start
    }
    const epoch = (state.epoch ?? 0) + 1;
    // Kept by AI (accountKey); a state.json of an older tunelo keeps its epoch only.
    const byAi = (r: unknown): r is Record<string, unknown> => typeof r === "object" && r !== null && !Array.isArray(r);
    this.accounts = new Map(Object.entries(byAi(state.accounts) ? state.accounts : {}).filter(([k]) => k.includes("\n")));
    this.lastCommands = new Map(byAi(state.commands) ? Object.entries(state.commands).filter(([, v]) => Array.isArray(v)) : []);
    writeFileSync(this.stateFile, JSON.stringify({ epoch, accounts: Object.fromEntries(this.accounts), commands: Object.fromEntries(this.lastCommands) }), { mode: 0o600 });
    return BigInt(epoch);
  }

  private saveState(): void {
    const state = { epoch: Number(this.epoch), accounts: Object.fromEntries(this.accounts), commands: Object.fromEntries(this.lastCommands) };
    writeFileSync(this.stateFile, JSON.stringify(state), { mode: 0o600 });
  }

  /** Loads threads and repairs what a crash left: open prompts expire, open turns end. */
  private loadThreads(): void {
    const root = join(this.opts.dataDir, "threads");
    for (const id of readdirSync(root)) {
      const dir = join(root, id);
      try {
        const meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8")) as ThreadMeta;
        const journal = new Journal(join(dir, "journal.jsonl"));
        journal.load();
        const t = this.newThread(meta, journal);
        const reask = new Set(meta.reask ?? []);
        const again: Question[][] = [];
        for (const item of journal.all()) {
          const b = item.body;
          if (b.case === "question" && (b.value.state === PromptState.PENDING || (b.value.state === PromptState.EXPIRED && reask.has(item.id)))) {
            again.push(b.value.questions.map((q) => ({ question: q.question, header: q.header, options: q.options.map((o) => ({ label: o.label, description: o.description })), multiSelect: q.multiSelect })));
          }
          if ((b.case === "approval" || b.case === "question") && b.value.state === PromptState.PENDING) {
            journal.update(item.id, (body) => {
              if (body.case === "approval" || body.case === "question") body.value.state = PromptState.EXPIRED;
            });
          } else if (b.case === "turn" && b.value.state === TurnState.RUNNING) {
            journal.update(item.id, (body) => {
              if (body.case === "turn") body.value.state = TurnState.INTERRUPTED;
            });
          } else if (b.case === "text" && b.value.partial) {
            journal.update(item.id, (body) => {
              if (body.case === "text") body.value.partial = false;
            });
          }
        }
        t.preview = lastPreview(journal.all());
        this.restoreTerminalLease(t);
        this.threads.set(id, t);
        for (const questions of again) this.reaskQuestion(t, questions);
        if (meta.reask) {
          delete meta.reask;
          this.saveMeta(t);
        }
      } catch {
        // unreadable thread folder: skip it rather than fail the agent
      }
    }
  }

  start(): void {
    this.idleTimer = setInterval(() => void this.parkIdle(), Math.min(30_000, this.idleMs));
    this.idleTimer.unref?.();
    this.elsewhereTimer = setInterval(() => void this.lookElsewhere(), ELSEWHERE_POLL_MS);
    this.elsewhereTimer.unref?.();
    void this.lookElsewhere();
    // Questions to Advisor that waited through a restart go on.
    for (const t of this.threads.values()) if (t.questions?.size) void this.advanceAdvisor(t).catch(() => undefined);
  }

  async stop(): Promise<void> {
    if (this.idleTimer) clearInterval(this.idleTimer);
    if (this.elsewhereTimer) clearInterval(this.elsewhereTimer);
    await this.looking;
    for (const t of this.threads.values()) {
      this.endActivity(t);
      this.clearAsking(t);
      this.releaseLease(t, "terminalLease");
      this.releaseLease(t, "launchLease");
    }
    // Prompts waiting for the user expire with the service; its next start asks the questions again.
    for (const t of this.threads.values()) this.expirePending(t);
    // A session moving to another account opens first, then closes with the rest.
    await Promise.all([...this.threads.values()].map((t) => t.switching));
    await Promise.all([...this.threads.values()].map((t) => this.park(t)));
  }

  onItems(fn: (threadId: string, items: Item[]) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Called once a thread is deleted (ThreadDelete), with how many files went to the trash. */
  onDeleted(fn: (threadId: string, trashed: number) => void): () => void {
    this.deletedListeners.add(fn);
    return () => this.deletedListeners.delete(fn);
  }

  /** Called with a thread id whenever its ThreadInfo may have changed. */
  onInfo(fn: (threadId: string) => void): () => void {
    this.infoListeners.add(fn);
    return () => this.infoListeners.delete(fn);
  }

  /** Called when a question of an Advisor thread got its answer, failed or was stopped (its turn ended). */
  onAdvisorAnswer(fn: (threadId: string, clientMsgId: string, state: TurnState) => void): () => void {
    this.advisorAnswerListeners.add(fn);
    return () => this.advisorAnswerListeners.delete(fn);
  }

  /** Called with a thread id whenever one of its turns ended (its folder may have changed). */
  onTurnEnd(fn: (threadId: string) => void): () => void {
    this.turnEndListeners.add(fn);
    return () => this.turnEndListeners.delete(fn);
  }

  /**
   * What is not committed in the thread's folder, as git sees it. Devices
   * asking at about the same time share one read.
   */
  gitChanges(threadId: string): Promise<GitChangesResult> {
    const t = this.thread(threadId);
    const cached = this.gitReads.get(threadId);
    if (cached && this.now() - cached.at < GIT_CHANGES_TTL_MS) return cached.read;
    const read = readGitChanges(t.meta.dir, this.opts.isSensitive);
    this.gitReads.set(threadId, { at: this.now(), read });
    return read;
  }

  /** One file of the thread's git changes with its whole diff; NOT_FOUND unless git lists it now. */
  async gitFileDiff(threadId: string, path: string): Promise<GitFileChange> {
    const t = this.thread(threadId);
    const file = path === "" ? undefined : await readGitFileDiff(t.meta.dir, path, this.opts.isSensitive);
    if (!file) throw new AgentError(ErrorCode.NOT_FOUND, "this file has no uncommitted change", { reason: ErrorReason.UNSPECIFIED, subject: path.slice(0, 300) });
    return file;
  }

  /**
   * The commands of a thread whose session has not reported its own (it has
   * not opened, e.g. a thread run in the terminal): those its AI lists for the
   * folder, as the thread's session would load it, learned in the background
   * and told to devices once known (again after FOLDER_COMMANDS_MS); the last
   * commands any session reported meanwhile.
   */
  private commandsFor(t: Thread): NonNullable<ProviderInfo["commands"]> {
    const last = this.lastCommands.get(t.meta.provider) ?? [];
    const provider = this.opts.providers.find((p) => p.id === t.meta.provider);
    if (!provider?.listCommands) return last;
    let account: AccountScopeRef | undefined;
    try {
      account = this.opts.selectedScope?.(provider.id);
    } catch {
      return last; // the accounts cannot be read: the session says so when it opens
    }
    const projectSettings = this.loadsProject(t);
    const key = [provider.id, t.meta.dir, projectSettings ? "project" : "user", account?.dir ?? ""].join("\n");
    const known = this.folderCommands.get(key);
    if ((!known || Date.now() - known.at > FOLDER_COMMANDS_MS) && !this.learning.has(key)) {
      this.learning.add(key);
      provider
        .listCommands({ dir: t.meta.dir, projectSettings, ...(account ? { account } : {}) })
        .then(
          (list) => {
            if (list.length === 0) return;
            this.folderCommands.set(key, { at: Date.now(), list });
            for (const fn of this.infoListeners) fn(t.meta.id);
          },
          () => undefined,
        )
        .finally(() => this.learning.delete(key));
    }
    return known?.list ?? last;
  }

  /** The statusline data of a thread, for devices. */
  info(threadId: string): ThreadInfo {
    const t = this.thread(threadId);
    const ai = t.meta.provider;
    const machineAccountId = this.machineAccount(ai);
    const accountId = this.accountOf(t, machineAccountId);
    const switchPending = this.switchPending(t, machineAccountId);
    const nextAccount = switchPending && machineAccountId !== undefined ? this.signedInAs(ai, machineAccountId) : undefined;
    const { rateLimits: r, account } = this.accounts.get(accountKey(ai, accountId)) ?? {};
    const win = (w?: { utilization: number; resetsAt: number }) => (w ? { utilization: w.utilization, resetsAt: BigInt(w.resetsAt) } : undefined);
    const fiveHour = win(r?.fiveHour);
    const sevenDay = win(r?.sevenDay);
    return create(ThreadInfoSchema, {
      threadId,
      permissionMode: t.info.permissionMode ?? "",
      gitBranch: gitBranch(t.meta.dir).branch,
      linesAdded: t.info.linesAdded ?? 0,
      linesRemoved: t.info.linesRemoved ?? 0,
      commands: t.info.commands?.length ? t.info.commands : this.commandsFor(t),
      effort: t.info.effort ?? "",
      // On only where the session can reach Advisor now (its AI, the machine's MCP); the wish is kept either way.
      advisor: this.wantsAdvisor(t) && t.meta.kind !== "advisor" && this.advisorAvailable(t.meta.provider),
      permissionModes: this.permissionModes(t),
      accountId,
      machineAccountId: machineAccountId ?? "",
      accountSwitchPending: switchPending,
      ...(nextAccount ? { nextAccount } : {}),
      ...(t.suggestion ? { accountSuggestion: { provider: ai, accountId: t.suggestion.id, email: t.suggestion.email, remaining: t.suggestion.remaining } } : {}),
      ...(account ? { account } : {}),
      ...(r ? { rateLimits: { ...(fiveHour ? { fiveHour } : {}), ...(sevenDay ? { sevenDay } : {}) } } : {}),
    });
  }

  onStatus(fn: (summary: ThreadSummary) => void): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  /** Called with what a running turn is doing: when it starts, then at most every ACTIVITY_MS while something changes. */
  onActivity(fn: (activity: ThreadActivity) => void): () => void {
    this.activityListeners.add(fn);
    return () => this.activityListeners.delete(fn);
  }

  /** What the thread's running turn is doing now; undefined when none runs (or the thread is unknown). */
  activity(threadId: string): ThreadActivity | undefined {
    const t = this.threads.get(threadId);
    return t ? this.activityOf(t) : undefined;
  }

  // --- turns running elsewhere ---------------------------------------------

  /**
   * Looks at every thread the machine does not run now for a turn its
   * session runs elsewhere (a terminal, an IDE, another app), as the
   * thread's AI tells it (its liveness), and tells devices when that starts,
   * changes or stops. A thread whose AI's record did not change since the
   * last look, and that ran nothing elsewhere then, is skipped. Never fails.
   */
  lookElsewhere(): Promise<void> {
    this.looking ??= (async () => {
      try {
        for (const t of [...this.threads.values()]) {
          const before = elsewhereKey(this.summary(t));
          try {
            this.followElsewhere(t);
          } catch {
            // the next look reads from the last mark
          }
          try {
            await this.lookAt(t);
          } catch {
            delete t.elsewhere;
          }
          await this.lookBackground(t);
          if (!t.deleted && elsewhereKey(this.summary(t)) !== before) this.announce(t);
        }
      } finally {
        this.looking = undefined;
      }
    })();
    return this.looking;
  }

  /**
   * A thread whose AI a terminal of the machine holds, or that ran a turn
   * elsewhere at the last look, is talked to there, not through the chat:
   * what its transcript got since the last look comes into the journal, so
   * the thread list shows the session's name and its last message (see
   * syncHistory). Reads only when the transcript's end moved past the
   * journal's mark, so a quiet session costs one look at its end; nothing is
   * announced when nothing changed.
   */
  private followElsewhere(t: Thread): void {
    const seg = t.meta.segments.at(-1);
    const history = this.opts.providers.find((p) => p.id === t.meta.provider)?.history;
    if (t.deleted || (!t.meta.terminal && t.elsewhere === undefined) || !seg?.sessionId || !history) return;
    // The CLI in the terminal may have moved to another session (/resume, /clear): the thread takes it first, so
    // its name and last message come from the conversation on screen, not from the one it was launched with.
    if (t.meta.terminal && this.followTerminal(t)) {
      this.syncHistory(t);
      this.announce(t);
      return;
    }
    const end = history.end(seg.sessionId);
    if (end === undefined) return;
    if (t.meta.history?.sessionId === seg.sessionId && t.meta.history.end === end) return;
    this.syncHistory(t);
  }

  private async lookAt(t: Thread): Promise<void> {
    const seg = t.meta.segments.at(-1);
    const history = this.opts.providers.find((p) => p.id === t.meta.provider)?.history;
    const gone = (why: string) => {
      delete t.elsewhere;
      this.traceLook(t, `none: ${why}`);
    };
    if (t.deleted || this.isOpen(t) || t.running || t.queued || !seg?.sessionId || !history?.liveness) return gone(`skipped (open=${this.isOpen(t)} running=${t.running} queued=${t.queued} session=${Boolean(seg?.sessionId)} liveness=${Boolean(history?.liveness)})`);
    const end = history.end(seg.sessionId);
    if (end === undefined) return gone("transcript not found");
    if (!t.elsewhere && t.seenEnd !== undefined && end === t.seenEnd) return;
    t.seenEnd = end;
    const live = await history.liveness(seg.sessionId);
    // The machine may have started the thread meanwhile.
    if (this.isOpen(t) || t.running || t.queued) return gone("the machine started it meanwhile");
    const since = live.since ?? this.now();
    const ownAt = Math.max(t.lastActive, t.meta.closedAt ?? 0);
    const busy = live.state === "busy" && since > ownAt + OWN_WRITE_SLACK_MS;
    if (busy) t.elsewhere = { since, tool: live.tool ?? "" };
    else delete t.elsewhere;
    this.traceLook(t, `${busy ? "busy" : "none"}: liveness=${live.state} via=${live.via} held=${live.held === true} turnOpen=${live.turnOpen === true} tool=${live.tool ?? ""} sinceAgeMs=${this.now() - since} sinceMinusOwnMs=${since - ownAt}`);
  }

  /** Diagnostics: one log line each time the verdict on a terminal-held or elsewhere-running thread changes (the line's numbers are not compared). */
  private traceLook(t: Thread, note: string): void {
    if (!t.meta.terminal && t.elsewhere === undefined && t.lookNote === undefined) return;
    const kind = note.split(":")[0] ?? "";
    const reason = note.startsWith("none: skipped") || note.startsWith("none: transcript") || note.startsWith("none: the machine") ? note : kind;
    if (t.lookNote === reason) return;
    t.lookNote = reason;
    this.opts.log?.(`look ${t.meta.id.slice(0, 8)} ${note}`);
  }

  /**
   * The background shells and subagents the thread's AI still runs, as its
   * record tells, counted only while something alive holds the session: this
   * machine's own session, a terminal of the machine, or a running process of
   * the AI (an AI that quit takes its background work with it, and says
   * nothing). Never fails.
   */
  private async lookBackground(t: Thread): Promise<void> {
    let count = 0;
    // Only a thread something holds or that showed background work: reading every old thread's record would cost far more than it tells.
    const alive = this.isOpen(t) || t.meta.terminal !== undefined || t.elsewhere !== undefined || t.background !== undefined;
    try {
      const sessionId = t.meta.segments.at(-1)?.sessionId;
      const history = this.opts.providers.find((p) => p.id === t.meta.provider)?.history;
      if (alive && !t.deleted && sessionId && history?.backgroundTasks) {
        count = history.backgroundTasks(sessionId);
        if (count > 0 && !this.isOpen(t) && !t.meta.terminal) {
          await history.prime?.();
          if (history.holds?.(sessionId) !== true) count = 0;
        }
      }
    } catch {
      count = 0;
    }
    if (count > 0) t.background = count;
    else delete t.background;
  }

  /** Runs a turn elsewhere, and never while the machine itself runs or holds the thread's session. */
  private busyElsewhere(t: Thread): boolean {
    return t.elsewhere !== undefined && !this.isOpen(t) && !t.running && !t.queued;
  }

  // --- activity of a running turn --------------------------------------------

  private beginActivity(t: Thread): void {
    this.endActivity(t);
    delete t.elsewhere;
    t.activity = { startedAt: this.now(), phase: "thinking", tokens: new Map(), sentAt: 0 };
    this.markActivity(t);
  }

  private endActivity(t: Thread): void {
    if (t.activity?.timer) clearTimeout(t.activity.timer);
    delete t.activity;
  }

  /** Something the activity shows changed: devices hear of it now, or once ACTIVITY_MS passed since the last time. */
  private markActivity(t: Thread): void {
    const a = t.activity;
    if (!a || a.timer) return;
    const wait = a.sentAt + ACTIVITY_MS - this.now();
    if (wait <= 0) return this.sendActivity(t);
    a.timer = setTimeout(() => {
      delete a.timer;
      if (t.activity === a) this.sendActivity(t);
    }, wait);
    a.timer.unref?.();
  }

  private sendActivity(t: Thread): void {
    const activity = this.activityOf(t);
    if (!activity || !t.activity) return;
    t.activity.sentAt = this.now();
    for (const fn of this.activityListeners) fn(activity);
  }

  private activityOf(t: Thread): ThreadActivity | undefined {
    const a = t.activity;
    if (!a || !t.running) return undefined;
    const waiting = t.pending.size + t.reasks.size + (t.outsidePrompts ?? 0) > 0;
    const phase = waiting ? ActivityPhase.WAITING : t.runningTool ? ActivityPhase.TOOL : a.phase === "writing" ? ActivityPhase.WRITING : ActivityPhase.THINKING;
    let tokens = 0;
    for (const n of a.tokens.values()) tokens += n;
    return create(ThreadActivitySchema, {
      threadId: t.meta.id,
      phase,
      tool: phase === ActivityPhase.TOOL ? (t.runningTool?.name ?? "") : "",
      turnStartedAt: BigInt(a.startedAt),
      ...(a.tokens.size > 0 ? { outputTokens: BigInt(Math.round(tokens)) } : {}),
    });
  }

  // --- queries -------------------------------------------------------------

  list(): ThreadSummary[] {
    return [...this.threads.values()].map((t) => this.summary(t)).sort((a, b) => Number(b.updatedAt - a.updatedAt));
  }

  /** The AI session id of the thread's latest session ("" when it has none yet). */
  sessionIdOf(threadId: string): string {
    return this.threads.get(threadId)?.meta.segments.at(-1)?.sessionId ?? "";
  }

  /** The AI session id each segment of a thread names, oldest first, with its AI ([] for a thread the machine does not have). */
  segmentSessions(threadId: string): { provider: string; sessionId: string }[] {
    const segments = this.threads.get(threadId)?.meta.segments ?? [];
    return segments.flatMap((seg) => (seg.sessionId ? [{ provider: seg.provider, sessionId: seg.sessionId }] : []));
  }

  /** The AI session ids of every thread's sessions, by provider. */
  sessionIds(): { provider: string; sessionId: string }[] {
    const out: { provider: string; sessionId: string }[] = [];
    for (const t of this.threads.values()) for (const seg of t.meta.segments) if (seg.sessionId) out.push({ provider: seg.provider, sessionId: seg.sessionId });
    return out;
  }

  /** True when an open session of `provider` runs with this account. */
  accountInUse(provider: string, id: string): boolean {
    return [...this.threads.values()].some((t) => this.isOpen(t) && t.meta.provider === provider && (t.meta.accountId ?? "") === id);
  }

  /** Open sessions of `provider` and whether each runs a turn now (an AI whose shared sign-in changes for all of them). */
  openSessionsOf(provider: string): { threadId: string; title: string; busy: boolean }[] {
    return [...this.threads.values()]
      .filter((t) => this.isOpen(t) && t.meta.provider === provider)
      // An Advisor thread still holds the AI (it blocks a switch while it runs) but is never named.
      .map((t) => ({ threadId: t.meta.id, title: t.meta.kind === "advisor" ? "a background session" : t.meta.title, busy: t.running || t.pending.size > 0 || Boolean(t.starting) || Boolean(t.switching) }));
  }

  // --- the machine's account of each AI ------------------------------------------

  /** The machine's account of an AI; undefined when unknown (or its sessions do not follow one). */
  private machineAccount(provider: string): string | undefined {
    try {
      return this.opts.selectedAccountId?.(provider);
    } catch {
      return undefined;
    }
  }

  private isOpen(t: Thread): boolean {
    return Boolean(t.session || t.starting || t.switching);
  }

  /** The account a thread runs with; a parked one opens with the machine's next. */
  private accountOf(t: Thread, machineAccountId = this.machineAccount(t.meta.provider)): string {
    if (!this.isOpen(t) && machineAccountId !== undefined) return machineAccountId;
    return t.meta.accountId ?? "";
  }

  /** An open session on another account than the machine's of its AI: it moves when it can. */
  private switchPending(t: Thread, machineAccountId = this.machineAccount(t.meta.provider)): boolean {
    return machineAccountId !== undefined && this.isOpen(t) && (t.meta.accountId ?? "") !== machineAccountId;
  }

  private signedInAs(provider: string, id: string): ProviderInfo["account"] | undefined {
    return this.accounts.get(accountKey(provider, id))?.account ?? this.opts.accountInfo?.(provider, id);
  }

  /** Every thread and the account it runs with, for devices. */
  accountStates(): SessionAccountState[] {
    return [...this.threads.values()].filter((t) => t.meta.kind !== "advisor").map((t) => ({
      threadId: t.meta.id,
      provider: t.meta.provider,
      accountId: this.accountOf(t),
      switchPending: this.switchPending(t),
    }));
  }

  /**
   * How many prompts outside the transcript (the browser) a thread waits
   * on: it shows as waiting while there are any, and a new one may push.
   */
  setOutsidePrompts(threadId: string, count: number): void {
    const t = this.threads.get(threadId);
    if (!t) return;
    const before = t.outsidePrompts ?? 0;
    t.outsidePrompts = count;
    if (count > before) this.opts.onNeedsInput?.(this.touch(t));
    else if (count !== before) this.announce(t);
    if (count !== before) this.markActivity(t);
  }

  /**
   * The machine's account of `provider` changed: that AI's idle sessions
   * restart on it now (resumed, same conversation), busy ones when their turn
   * ends, parked ones open with it. Sessions of other AIs are not touched.
   */
  followMachineAccount(provider: string): void {
    const machineAccountId = this.machineAccount(provider);
    for (const t of this.threads.values()) {
      if (t.meta.provider !== provider) continue;
      if (t.suggestion && t.suggestion.id === machineAccountId) delete t.suggestion;
      void this.follow(t);
      for (const fn of this.infoListeners) fn(t.meta.id);
    }
  }

  /**
   * Moves an open, idle session to the machine's account of its AI: closes
   * it and opens it again resumed (same session id, model, effort, permission
   * mode, folder; a new MCP ticket). Without room or a session id to resume
   * it stays parked and opens on that account next time. Never touches a
   * session in the middle of a turn or waiting for an answer.
   */
  private async follow(t: Thread): Promise<void> {
    const target = this.machineAccount(t.meta.provider);
    const s = t.session;
    if (target === undefined || !s || t.switching || t.starting || t.running || t.pending.size > 0) return;
    if ((t.meta.accountId ?? "") === target) return;
    t.switching = (async () => {
      delete t.session;
      await s.close();
      const seg = t.meta.segments.at(-1);
      if (!seg?.sessionId || this.openSessions() >= this.maxSessions) return;
      try {
        await this.openSession(t);
      } catch {
        // the thread shows the error; it opens again with the next message
      }
    })();
    try {
      await t.switching;
    } finally {
      delete t.switching;
    }
    delete t.suggestion;
    this.touch(t);
    for (const fn of this.infoListeners) fn(t.meta.id);
    this.opts.onSessionAccount?.(t.meta.id);
    if (!t.session) void this.dequeue();
    // The machine may have switched again meanwhile.
    void this.follow(t);
  }

  /** Usage read outside a session (a refresh): shown on the threads of that account. */
  setAccountUsage(provider: string, id: string, rateLimits: NonNullable<ProviderInfo["rateLimits"]>): void {
    const key = accountKey(provider, id);
    this.accounts.set(key, { ...this.accounts.get(key), rateLimits });
    this.saveState();
    this.notifyAccount(provider, id);
  }

  private notifyAccount(provider: string, id: string): void {
    for (const t of this.threads.values()) {
      if (t.meta.provider !== provider || this.accountOf(t) !== id) continue;
      for (const fn of this.infoListeners) fn(t.meta.id);
    }
  }

  openSessions(): number {
    return [...this.threads.values()].filter((t) => t.session || t.starting).length;
  }

  get limit(): number {
    return this.maxSessions;
  }

  /**
   * What a device that last applied `cursor` gets. One that starts from the
   * beginning and asks for a `tail` gets only the newest items (tailPage) and
   * a mark to page back from (`earlier`, "" when nothing was left out).
   */
  subscribe(threadId: string, cursor: Cursor | undefined, tail = 0): { resume: Resume; items: Item[]; earlier: string } {
    const t = this.thread(threadId);
    // Turns added elsewhere (a terminal, an IDE) show with the rest; an open
    // session opens again so the AI reads them too.
    if (this.syncHistory(t) > 0 && t.session) void this.park(t).then(() => this.touch(t));
    const resume = resumeFrom(t.journal.bounds(this.epoch), cursor ? { epoch: cursor.epoch, seq: cursor.seq } : undefined);
    if (resume.kind === "reset") return { resume, items: [], earlier: "" };
    const from = resume.fromSeq - 1n;
    if (from === 0n && tail > 0) return { resume, ...tailPage(t.journal.all(), pageSize(tail)) };
    return { resume, items: t.journal.since(from), earlier: "" };
  }

  /** Items older than the device holds: a page before `mark` (ThreadEarlier). */
  earlier(threadId: string, mark: string, limit: number): Page {
    const page = earlierPage(this.thread(threadId).journal.all(), mark, pageSize(limit));
    if (!page) throw new AgentError(ErrorCode.INVALID, "unknown earlier mark");
    return page;
  }

  /**
   * Brings in what the AI's transcript got since the last look (turns typed
   * in a terminal or an IDE), for a device that follows the thread. An open
   * session opens again so the AI reads them too. Never fails: a thread gone
   * or a transcript unreadable now is looked at again next time.
   */
  followHistory(threadId: string): void {
    const t = this.threads.get(threadId);
    if (!t || t.deleted) return;
    try {
      if (this.syncHistory(t) > 0 && t.session) void this.park(t).then(() => this.touch(t));
    } catch {
      // the next look reads from the last mark
    }
  }

  /** Every item of the thread, for a device that was told to reset. */
  snapshot(threadId: string): Item[] {
    return this.thread(threadId).journal.all();
  }

  /** What a device told to reset gets when it asked for a tail: the newest items only (see subscribe). */
  tailSnapshot(threadId: string, tail: number): Page {
    return tailPage(this.snapshot(threadId), pageSize(tail));
  }

  lastSeq(threadId: string): bigint {
    return this.thread(threadId).journal.bounds(this.epoch).lastSeq;
  }

  /** The thread's working directory. */
  threadDir(threadId: string): string {
    return this.thread(threadId).meta.dir;
  }

  fullItem(threadId: string, itemId: string): Item {
    const item = this.thread(threadId).journal.get(itemId);
    if (!item) throw new AgentError(ErrorCode.NOT_FOUND, "no such item", { reason: ErrorReason.ITEM_NOT_FOUND });
    return item;
  }

  /** The folders of the latest sessions, newest first; Advisor's threads and the chats' AI sessions are not sessions of a project of the user's. */
  recentDirs(limit = 10): string[] {
    const seen: string[] = [];
    for (const s of this.list()) if (s.kind !== ThreadKind.ADVISOR && s.chatId === 0n && !seen.includes(s.dir)) seen.push(s.dir);
    return seen.slice(0, limit);
  }

  /** The thread is one of Advisor's own (ThreadKind ADVISOR). */
  isAdvisorThread(threadId: string): boolean {
    return this.threads.get(threadId)?.meta.kind === "advisor";
  }

  /** The folder of an Advisor thread; undefined for any other thread (advisor_git runs only there). */
  advisorSessionDir(threadId: string): string | undefined {
    const t = this.threads.get(threadId);
    return t?.meta.kind === "advisor" && !t.deleted ? t.meta.dir : undefined;
  }

  /** The AI session ids of Advisor's threads (lowercased), which the lists of the machine's sessions leave out. */
  advisorSessionIds(): Set<string> {
    const ids = new Set<string>();
    for (const t of this.threads.values()) {
      if (t.meta.kind !== "advisor") continue;
      for (const seg of t.meta.segments) if (seg.sessionId) ids.add(seg.sessionId.toLowerCase());
    }
    return ids;
  }

  // --- commands ------------------------------------------------------------

  async create(req: {
    provider: string;
    model: string;
    dir: string;
    text: string;
    consent: ConsentGiven;
    device: string;
    /** One of the AI's permission modes to start in; "" or unset follows the machine. */
    permissionMode?: string;
    /** One of the AI's effort levels to start in; "" or unset follows the AI's default. */
    effort?: string;
    /** The Chat conversation the thread is the AI session of: one thread per chat, in its own folder of tunelo's when `dir` is "". */
    chat?: ChatLinkInput;
  }): Promise<ThreadSummary> {
    const provider = this.namedProvider(req.provider);
    const chat = req.chat;
    if (chat !== undefined && chat.chatId <= 0n) {
      throw new AgentError(ErrorCode.INVALID, "chat id must be positive", { reason: ErrorReason.UNSUPPORTED_REQUEST, subject: String(chat.chatId) });
    }
    const chatId = chat === undefined ? undefined : String(chat.chatId);
    let held = chatId === undefined ? undefined : this.chatThread(chatId);
    // A chat is tied to at most one repo on this machine: a different folder than its session's is another repo, so the
    // old session is put away and a new one opens there. No folder keeps what the chat has.
    if (held && req.dir.trim() !== "" && resolve(req.dir) !== held.meta.dir) {
      this.assertChatRepo(provider, chatId ?? "", resolve(req.dir));
      await this.park(held);
      this.setArchived(held.meta.id, true);
      held = undefined;
    }
    if (held) return this.reopenChat(held, req.text, chat?.memoryOff === true);
    const dir = chatId !== undefined && req.dir.trim() === "" ? this.chatFolder(chatId) : resolve(req.dir);
    if (chatId !== undefined && req.dir.trim() !== "") this.assertChatRepo(provider, chatId, dir);
    this.opts.assertMacFolder?.(dir);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new AgentError(ErrorCode.INVALID, "folder not found", { reason: ErrorReason.FOLDER_NOT_FOUND, subject: dir });
    const mode = req.permissionMode ?? "";
    if (mode !== "" && !provider.capabilities.permissionModes.includes(mode)) {
      throw new AgentError(ErrorCode.INVALID, "permission mode not allowed", { reason: ErrorReason.PERMISSION_MODE_NOT_ALLOWED, subject: mode });
    }
    const effort = req.effort ?? "";
    if (effort !== "" && !provider.capabilities.effortLevels.includes(effort)) {
      throw new AgentError(ErrorCode.INVALID, `unknown effort "${effort}"`, { reason: ErrorReason.UNKNOWN_EFFORT, subject: effort });
    }
    await this.admit(provider, dir, req.consent, req.device);
    // Another create for the same chat may have finished while this one was admitted.
    // Read before the thread exists, so nothing else reaches it before its first message (a context the panel sent).
    const first = chatId === undefined ? req.text : await this.withChatMemory(chatId, chat?.memoryOff === true, req.text);
    const raced = chatId === undefined ? undefined : this.chatThread(chatId);
    if (raced) return this.reopenChat(raced, req.text, chat?.memoryOff === true);
    const t = this.addThread({
      title: firstLine(req.text) || (chat === undefined ? "" : chatTitle(chat.title)),
      dir,
      provider: provider.id,
      model: req.model,
      projectSettings: req.consent.projectSettings,
    });
    if (mode !== "" || effort !== "" || chatId !== undefined) {
      if (chatId !== undefined) t.meta.chatId = chatId;
      // A model picked when the chat's session opens is the user's: the router leaves it.
      if (chatId !== undefined && req.model !== "") t.meta.modelPinned = true;
      if (chat?.memoryOff === true) t.meta.memoryOff = true;
      if (mode !== "") t.meta.permissionMode = mode;
      if (effort !== "") {
        t.meta.effort = effort;
        t.info.effort = effort;
      }
      this.saveMeta(t);
    }
    // No first message: the session waits, parked, for the one typed in it.
    if (req.text.trim()) await this.send(t.meta.id, first, "");
    return this.summary(t);
  }

  /** A chat session's first message with the user's memory (or that it is off) in its context; as it was when the index cannot be read in time. */
  private async withChatMemory(chatId: string, memoryOff: boolean, text: string): Promise<string> {
    const read = this.opts.memoryIndex;
    // Only a first question the panel sent carries the chat's context to put memory in (not the chat inbox's turns).
    if (read === undefined || !hasChatContext(text)) return text;
    let index: MemoryIndex | null = null;
    if (!memoryOff) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<null>((done) => {
        timer = setTimeout(() => done(null), MEMORY_INDEX_WAIT_MS);
      });
      index = await Promise.race([read(chatId).catch(() => null), late]);
      clearTimeout(timer);
    }
    return withMemory(text, memoryBlock(chatId, memoryOff, index));
  }

  /** The live (not archived, not deleted) thread of a Chat conversation, if there is one. */
  private chatThread(chatId: string): Thread | undefined {
    return [...this.threads.values()].find((t) => !t.deleted && !t.meta.archived && t.meta.chatId === chatId);
  }

  /**
   * A chat's thread asked for again: a first message given with the request goes on in it rather than being lost. A
   * device asking for it with memory off turns memory off for the session from now on (never back on).
   */
  private async reopenChat(t: Thread, text: string, memoryOff: boolean): Promise<ThreadSummary> {
    if (memoryOff && t.meta.memoryOff !== true) {
      t.meta.memoryOff = true;
      this.saveMeta(t);
      // The AI's own memory of the folder goes off with it: an idle session opens again for that.
      if (t.session && !t.running) await this.park(t);
    }
    if (text.trim()) await this.send(t.meta.id, text, "");
    return this.summary(t);
  }

  /**
   * A repo a chat may be tied to: inside what the machine gives a chat's session (never in the narrowest scope, in the
   * listed folders when the scope is folders), and not a folder the owner closed. Without a setting on the machine,
   * the checks of an ordinary session (admit) are all there is.
   */
  private assertChatRepo(provider: AgentProvider, chatId: string, dir: string): void {
    const grant = this.opts.chatAccess?.(provider.id, chatId);
    if (!grant || dir === this.chatFolder(chatId)) return;
    if (repoOutsideGrant(grant, dir)) throw new AgentError(ErrorCode.INVALID, "this folder is outside what the machine gives a chat's assistant", { reason: ErrorReason.PATH_OUTSIDE_FOLDER, subject: dir });
  }

  /** The folder of tunelo's own a chat's AI session works in, made (owner only) when missing. */
  private chatFolder(chatId: string): string {
    const dir = join(chatSessionsDir(this.opts.dataDir), chatId);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return realpathSync(dir);
  }

  /**
   * The Advisor thread of a folder and an AI (ThreadCreate kind ADVISOR):
   * the one there is, else a new one, archived, read only (advisor-guard.ts),
   * on no settings of the folder. `dir` "" is a scratch folder of the
   * machine; any other folder must be one of its projects or the folder of
   * one of its sessions, and a sensitive one needs the user's consent each
   * time (NEEDS_CONSENT): the machine never gives it itself.
   */
  async createAdvisor(req: { provider: string; model: string; dir: string; consent: { sensitive: boolean }; device: string }): Promise<ThreadSummary> {
    const provider = this.namedProvider(req.provider);
    if (provider.capabilities.advisorSession !== true || !this.advisorAvailable(provider.id)) {
      throw new AgentError(ErrorCode.INVALID, `Advisor cannot run a read-only session of ${provider.name} on this machine`, {
        reason: ErrorReason.ADVISOR_UNAVAILABLE,
        subject: provider.id,
      });
    }
    const dir = req.dir.trim() === "" ? (this.opts.advisorScratch ?? (() => advisorScratchDir(this.opts.isSensitive)))() : resolve(req.dir);
    this.opts.assertMacFolder?.(dir);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new AgentError(ErrorCode.INVALID, "folder not found", { reason: ErrorReason.FOLDER_NOT_FOUND, subject: dir });
    if (req.dir.trim() !== "" && !this.knownFolder(dir)) {
      throw new AgentError(ErrorCode.INVALID, "Advisor opens only in a project of the machine or the folder of one of its sessions", {
        reason: ErrorReason.PROJECT_NOT_FOUND,
        subject: dir,
      });
    }
    if (this.opts.isSensitive(dir) && !req.consent.sensitive) {
      throw new AgentError(ErrorCode.NEEDS_CONSENT, "sensitive folder", { reason: ErrorReason.SENSITIVE_FOLDER, subject: dir });
    }
    const held = [...this.threads.values()].find((t) => t.meta.kind === "advisor" && !t.deleted && t.meta.dir === dir && t.meta.provider === provider.id);
    if (held) return this.summary(held);
    await this.admit(provider, dir, { sensitive: req.consent.sensitive, projectSettings: false }, req.device);
    const t = this.addThread({ title: ADVISOR_TITLE, dir, provider: provider.id, model: req.model, projectSettings: false });
    t.meta.kind = "advisor";
    t.meta.archived = true;
    t.questions = new AdvisorQueue();
    this.saveMeta(t);
    return this.summary(t);
  }

  /** A folder an Advisor thread may open in: a project of the machine, or the folder (or work tree) of one of its sessions. */
  private knownFolder(dir: string): boolean {
    if (this.opts.isKnownFolder?.(dir)) return true;
    for (const t of this.threads.values()) {
      if (t.meta.kind === "advisor" || t.deleted) continue;
      if (t.meta.dir === dir || gitRoot(t.meta.dir) === dir) return true;
    }
    return false;
  }

  /** Refuses what an Advisor thread never does (its mode, its AI, a terminal, a fresh thread, automatic Advisor). */
  private notOnAdvisor(t: Thread, what: string): void {
    if (t.meta.kind !== "advisor") return;
    throw new AgentError(ErrorCode.INVALID, `an Advisor thread cannot ${what}`, { reason: ErrorReason.UNSUPPORTED_REQUEST, subject: what });
  }

  /**
   * `/clear`: the AI forgets the conversation, so the thread must not keep
   * showing it as if it were still in context. Another thread opens in the
   * same folder on the same AI, model, effort, permission mode, automatic
   * Advisor and project settings, with an empty journal; the old thread is archived and stays as
   * history. Nothing is typed into the old session, and an idle one is parked.
   */
  async clear(threadId: string): Promise<ThreadSummary> {
    const old = this.thread(threadId);
    this.notOnAdvisor(old, "be cleared");
    const next = this.addThread({
      title: "",
      dir: old.meta.dir,
      provider: old.meta.provider,
      model: old.meta.model,
      projectSettings: old.meta.projectSettings,
    });
    if (old.meta.effort) next.meta.effort = old.meta.effort;
    if (old.meta.permissionMode) next.meta.permissionMode = old.meta.permissionMode;
    if (old.meta.advisor) next.meta.advisor = true;
    this.saveMeta(next);
    if (!old.running) await this.park(old);
    this.touch(old);
    this.setArchived(threadId, true);
    return this.summary(next);
  }

  /**
   * The checks every session opening in `dir` goes through, in this order:
   * the sensitive folder's consent, the AI installed and signed in, then the
   * project settings' trust (trusted now when the device asked to). Logs
   * what was agreed to.
   */
  private async admit(provider: AgentProvider, dir: string, consent: ConsentGiven, device: string): Promise<void> {
    const sensitive = this.opts.isSensitive(dir);
    if (sensitive && !consent.sensitive) throw new AgentError(ErrorCode.NEEDS_CONSENT, "sensitive folder", { reason: ErrorReason.SENSITIVE_FOLDER, subject: dir });
    const detected = await provider.detect(this.detectOptions(provider));
    this.assertReady(provider, detected);

    const trusted = (this.opts.isTrusted?.(dir) ?? false) || this.projectConfigs.level(dir) === "full";
    const trustNow = consent.projectSettings && !trusted;
    if (trustNow) {
      // Trusting a sensitive folder (home, a disk root) from a device would trust everything under it.
      if (sensitive || !this.opts.trust) {
        throw new AgentError(ErrorCode.INVALID, `this folder's own AI settings are trusted on the machine only; run there: tunelo trust "${dir}"`, {
          reason: ErrorReason.TRUST_ON_MACHINE,
          subject: dir,
        });
      }
      if (!consent.trustProject) {
        throw new AgentError(ErrorCode.INVALID, `this folder's own AI settings are not trusted on the machine; run there: tunelo trust "${dir}"`, {
          reason: ErrorReason.PROJECT_SETTINGS_UNTRUSTED,
          subject: dir,
        });
      }
      this.opts.trust(dir, device);
    }
    if (sensitive) this.opts.audit.write({ device, action: "open_sensitive", path: dir, detail: "" });
    if (consent.projectSettings) {
      this.opts.audit.write({ device, action: "project_settings", path: dir, detail: provider.id });
    }
  }

  /** A new, parked thread with an empty journal. */
  private addThread(init: Pick<ThreadMeta, "title" | "dir" | "provider" | "model" | "projectSettings"> & { sessionId?: string }): Thread {
    const id = randomUUID();
    const folder = join(this.opts.dataDir, "threads", id);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const { sessionId, ...rest } = init;
    const meta: ThreadMeta = {
      id,
      ...rest,
      createdAt: this.now(),
      updatedAt: this.now(),
      segments: [{ provider: init.provider, model: init.model, ...(sessionId ? { sessionId } : {}), startedSeq: "1" }],
    };
    const t = this.newThread(meta, new Journal(join(folder, "journal.jsonl")));
    this.threads.set(id, t);
    this.saveMeta(t);
    return t;
  }

  // --- sessions kept on the machine ------------------------------------------

  /** The AI's sessions on the machine, with the thread that holds each one. */
  async localSessions(req: { provider: string } & SessionQuery): Promise<Omit<SessionPage, "sessions"> & { sessions: LocalSessionView[] }> {
    const history = this.namedProvider(req.provider).history;
    if (!history) return { sessions: [], total: 0, dirs: [] };
    await history.prime?.();
    const page = history.list({ dir: req.dir, query: req.query, offset: req.offset, limit: req.limit, exclude: this.advisorSessionIds() });
    return { ...page, sessions: page.sessions.map((s) => this.localView(s)) };
  }

  private localView(s: LocalSession): LocalSessionView {
    const holder = this.holder(s.sessionId);
    return {
      ...s,
      threadId: holder?.meta.id ?? "",
      // Open in a session of this machine's own: that is here, not elsewhere.
      busyElsewhere: s.busy && !(holder && this.isOpen(holder)),
      sensitive: this.opts.isSensitive(s.dir),
    };
  }

  /** The thread whose AI session this is, if any. */
  private holder(sessionId: string): Thread | undefined {
    const id = sessionId.toLowerCase();
    for (const t of this.threads.values()) {
      if (t.meta.segments.some((seg) => seg.sessionId?.toLowerCase() === id)) return t;
    }
    return undefined;
  }

  /**
   * A session kept on the machine as a thread: its transcript (the newest
   * part of a long one) goes into the journal, and the next message resumes
   * the same session in its folder. A session a thread holds already gives
   * that thread, brought up to date.
   */
  async openLocal(req: { provider: string; sessionId: string; consent: ConsentGiven; openAnyway: boolean; device: string }): Promise<ThreadSummary> {
    const provider = this.namedProvider(req.provider);
    await provider.history?.prime?.();
    const found = provider.history?.find(req.sessionId);
    if (!provider.history || !found) {
      throw new AgentError(ErrorCode.NOT_FOUND, "no such session on this machine", { reason: ErrorReason.SESSION_NOT_FOUND, subject: req.sessionId });
    }
    this.opts.assertMacFolder?.(resolve(found.dir));
    const view = this.localView(found);
    if (view.busyElsewhere && !req.openAnyway) {
      throw new AgentError(ErrorCode.INVALID, "this session seems open elsewhere on the machine", { reason: ErrorReason.SESSION_OPEN_ELSEWHERE, subject: found.dir });
    }
    const held = this.holder(found.sessionId);
    // Advisor's sessions are not the user's to open.
    if (held?.meta.kind === "advisor") {
      throw new AgentError(ErrorCode.NOT_FOUND, "no such session on this machine", { reason: ErrorReason.SESSION_NOT_FOUND, subject: req.sessionId });
    }
    if (held) {
      this.syncHistory(held);
      return this.summary(held);
    }
    const dir = resolve(found.dir);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new AgentError(ErrorCode.INVALID, "folder not found", { reason: ErrorReason.FOLDER_NOT_FOUND, subject: dir });
    await this.admit(provider, dir, req.consent, req.device);
    const t = this.addThread({
      title: found.title.slice(0, 80),
      dir,
      provider: provider.id,
      model: "",
      projectSettings: req.consent.projectSettings,
      sessionId: found.sessionId,
    });
    this.syncHistory(t);
    return this.touch(t);
  }

  /**
   * Reads into the journal what the AI's transcript of the thread's session
   * got since the journal last caught up: turns typed in a terminal or an
   * IDE on the session. Never during a turn of this machine's own. Returns
   * how many items came in.
   */
  private syncHistory(t: Thread): number {
    if (t.running || t.starting || t.switching) return 0;
    const seg = t.meta.segments.at(-1);
    const history = this.opts.providers.find((p) => p.id === t.meta.provider)?.history;
    if (!history || !seg?.sessionId) return 0;
    if (this.renameFromHistory(t, history, seg.sessionId)) {
      this.saveMeta(t);
      const summary = this.summary(t);
      for (const fn of this.statusListeners) fn(summary);
    }
    const mark = t.meta.history?.sessionId === seg.sessionId ? t.meta.history.end : undefined;
    let end: number | undefined;
    try {
      end = history.end(seg.sessionId);
    } catch {
      return 0;
    }
    if (end === undefined || (mark !== undefined && end === mark)) return 0;
    // Cut short (rewritten): nothing to add, start from its new end.
    const read = mark !== undefined && end < mark ? { entries: [], end } : history.read(seg.sessionId, mark ?? "recent");
    if (!read) return 0;
    // Without a mark (a thread from before marks) the journal may hold what the transcript has: skip equal texts.
    const added = this.importHistory(t, read.entries, mark === undefined);
    t.meta.history = { sessionId: seg.sessionId, end: read.end };
    this.saveMeta(t);
    return added;
  }

  /** The transcript holds everything the thread did so far: later appends come from elsewhere. */
  private markHistory(t: Thread): void {
    const seg = t.meta.segments.at(-1);
    const history = this.opts.providers.find((p) => p.id === t.meta.provider)?.history;
    if (!history || !seg?.sessionId) return;
    try {
      const end = history.end(seg.sessionId);
      if (end !== undefined) t.meta.history = { sessionId: seg.sessionId, end };
    } catch {
      // unreadable now: the next look reads from the last mark
    }
    this.renameFromHistory(t, history, seg.sessionId);
  }

  /**
   * Takes the session's name from the AI's transcript: the one it gave the
   * session, or one the user gave it (Claude: /rename). True when it changed.
   */
  private renameFromHistory(t: Thread, history: SessionHistory, sessionId: string): boolean {
    let title: string | undefined;
    try {
      title = history.find(sessionId)?.title.slice(0, 80);
    } catch {
      return false;
    }
    if (!title || title === t.meta.title) return false;
    t.meta.title = title;
    return true;
  }

  private importHistory(t: Thread, entries: HistoryEntry[], skipEqualTexts: boolean): number {
    // Only what came after the latest conversation break is on screen: an item of a conversation the CLI went
    // back to (/resume) is written again after it, and an equal text of an earlier conversation is not this one's.
    const shownFrom = latestBreakSeq(t.journal);
    const texts = new Map<string, number>();
    if (skipEqualTexts) {
      for (const item of t.journal.since(shownFrom)) {
        if (item.body.case === "text") {
          const key = `${item.body.value.role}:${item.body.value.text}`;
          texts.set(key, (texts.get(key) ?? 0) + 1);
        }
      }
    }
    const items: Item[] = [];
    for (const e of entries) {
      const entry = historyItem(e, t.meta.dir, this.opts.isSensitive);
      const found = t.journal.get(entry.id);
      const prev = found && found.seq > shownFrom ? found : undefined;
      // The same item seen live or read before; a subagent may have finished, a todo list changed since.
      if (prev && !(e.type === "todo" || (e.type === "subagent" && e.done && prev.body.case === "subagent" && !prev.body.value.done))) continue;
      if (e.type === "subagent" && prev?.body.case === "subagent") entry.body = { case: "subagent", value: { ...prev.body.value, done: true } };
      if (entry.body.case === "text") {
        const key = `${entry.body.value.role ?? Role.UNSPECIFIED}:${entry.body.value.text ?? ""}`;
        const n = texts.get(key) ?? 0;
        if (n > 0) {
          texts.set(key, n - 1);
          continue;
        }
      }
      items.push(t.journal.put(entry.id, entry.body, { provider: t.meta.provider, model: t.meta.model, now: e.at || this.now() }));
      if (e.type === "tool-end") {
        const verdict = this.readVerdict(t, e, shownFrom);
        if (verdict) items.push(t.journal.put(verdict.id, verdict.body, { provider: t.meta.provider, model: t.meta.model, now: e.at || this.now() }));
      }
    }
    if (items.length === 0) return 0;
    for (const fn of this.listeners) fn(t.meta.id, items);
    t.preview = lastPreview(t.journal.all());
    this.touch(t);
    return items.length;
  }

  // --- attachments -----------------------------------------------------------

  /** What the machine takes with a message (MachineInfo.attachments). */
  get attachmentLimits(): AttachmentLimits {
    return this.uploads.limits;
  }

  /** One piece of a file for a message of `piece.threadId` (checked on the first piece). */
  upload(piece: UploadPiece): void {
    if (piece.offset === 0) this.thread(piece.threadId);
    this.uploads.put(piece);
  }

  cancelUpload(uploadId: string): void {
    this.uploads.cancel(uploadId);
  }

  /**
   * A whole upload of the thread saved in its folder (.tunelo-attachments,
   * as a message's files are), for the device to type into the session's
   * terminal: the absolute path. The upload is gone afterwards.
   */
  saveUpload(threadId: string, uploadId: string): string {
    const t = this.thread(threadId);
    const [u] = this.uploads.take(threadId, [uploadId]);
    if (u === undefined) throw new AttachmentError("no such upload", ErrorReason.ATTACHMENT_NOT_FOUND);
    try {
      const rel = saveInFolder(t.meta.dir, u.file, u.name, { isSensitive: this.opts.isSensitive, now: new Date(this.now()) });
      return join(t.meta.dir, ...rel.split("/"));
    } finally {
      this.uploads.discard(u);
    }
  }

  /** An image a message of the thread carried, as kept with the thread. */
  attachmentImage(threadId: string, attachmentId: string): { mimeType: string; data: Uint8Array } {
    const sent = this.thread(threadId)
      .journal.all()
      .some((i) => i.body.case === "text" && i.body.value.attachments.some((a) => a.id === attachmentId && a.image));
    let data: Buffer | undefined;
    try {
      data = sent ? readFileSync(keptImage(this.imagesDir(threadId), attachmentId)) : undefined;
    } catch {
      data = undefined;
    }
    const type = data && imageType(data.subarray(0, 16));
    if (!data || !type) throw new AttachmentError("no such image in this thread", ErrorReason.ATTACHMENT_NOT_FOUND);
    return { mimeType: type, data: new Uint8Array(data) };
  }

  private imagesDir(threadId: string): string {
    return join(this.opts.dataDir, "threads", threadId, "attachments");
  }

  async send(
    threadId: string,
    text: string,
    clientMsgId: string,
    attachmentIds: readonly string[] = [],
    advisor: { attachments: readonly AdvisorAttachmentInput[]; device: string; tone?: AdvisorToneInput } = { attachments: [], device: "" },
  ): Promise<void> {
    const t = this.thread(threadId);
    if (t.meta.kind === "advisor") return this.askAdvisor(t, { text, clientMsgId, attachmentIds, ...advisor });
    if (advisor.attachments.length > 0) throw new AgentError(ErrorCode.INVALID, "attachments for Advisor go to an Advisor thread only", { reason: ErrorReason.UNSPECIFIED });
    if (!text.trim() && attachmentIds.length === 0) throw new AgentError(ErrorCode.INVALID, "empty message", { reason: ErrorReason.EMPTY_MESSAGE });
    // No two processes write to one session: a CLI being started in the terminal keeps it; one running there gives it back.
    if (t.launching) throw new AgentError(ErrorCode.INVALID, "this session runs in a terminal of the machine", { reason: ErrorReason.SESSION_OPEN_ELSEWHERE, subject: t.meta.dir });
    if (t.meta.terminal || t.takingFromTerminal) await this.takeFromTerminal(t);
    if (clientMsgId && t.clientMsgIds.has(clientMsgId)) return;
    // Placed before anything else changes: a refused file refuses the whole message.
    const taken = this.uploads.take(threadId, attachmentIds);
    let prepared: ReturnType<typeof prepareAttachments> | undefined;
    try {
      prepared = taken.length
        ? prepareAttachments(taken, {
            cwd: t.meta.dir,
            keepDir: this.imagesDir(threadId),
            images: this.provider(t.meta.provider).capabilities.images,
            imageMaxBytes: this.uploads.limits.imageMaxBytes,
            isSensitive: this.opts.isSensitive,
            now: new Date(this.now()),
          })
        : undefined;
    } finally {
      for (const u of taken) this.uploads.discard(u);
    }
    if (clientMsgId) t.clientMsgIds.add(clientMsgId);
    t.limitSeen = false;
    // A session opened without a message is named by its first one.
    if (!t.meta.title) t.meta.title = firstLine(text);
    // Turns typed elsewhere since come first; an open session opens again so the AI reads them.
    // It also opens again when its folder's level changed while it ran a turn.
    if (!t.running && (this.syncHistory(t) > 0 || t.projectLoaded !== this.wantsProject(t) || this.accessStale(t)) && t.session) await this.park(t);
    const attachments = (prepared?.attachments ?? []).map((a) => ({ ...a, size: BigInt(a.size) }));
    this.put(t, `user:${randomUUID()}`, { case: "text", value: { role: Role.USER, text, clientMsgId, attachments } });
    const images = prepared?.images ?? [];
    // Only a routed session waits for Jev: any other message starts its turn in the same tick as before.
    if (this.routes(t)) await this.routeTurn(t, text);
    await this.startTurn(t, { text: textForAi(text, prepared?.files ?? []), ...(images.length ? { images } : {}) }, clientMsgId);
  }

  /**
   * The assistant's routing: a Chat conversation's session whose model the user never picked answers each message
   * with the model Jev picks for it. A switch shows in the session as a model change; any failure keeps the model.
   */
  private routes(t: Thread): boolean {
    return this.opts.routeModel !== undefined && t.meta.chatId !== undefined && !t.meta.modelPinned && !t.running;
  }

  private async routeTurn(t: Thread, text: string): Promise<void> {
    const route = this.opts.routeModel;
    if (!route) return;
    const model = await route(t.meta.provider, text).catch(() => undefined);
    if (!model || model === t.meta.model) return;
    await this.setModel(t.meta.id, model, "router").catch(() => undefined);
  }

  /**
   * A question to an Advisor thread: its client_msg_id names it (required,
   * asked once), it waits behind the questions before it, and its text for
   * the AI is built now (advisor-thread.ts), with what the machine keeps of
   * a git failure an attachment names.
   */
  private async askAdvisor(
    t: Thread,
    q: { text: string; clientMsgId: string; attachmentIds: readonly string[]; attachments: readonly AdvisorAttachmentInput[]; device: string; tone?: AdvisorToneInput },
  ): Promise<void> {
    if (q.clientMsgId.trim() === "") throw new AgentError(ErrorCode.INVALID, "a question to Advisor needs its client_msg_id", { reason: ErrorReason.UNSPECIFIED });
    if (q.attachmentIds.length > 0) throw new AgentError(ErrorCode.INVALID, "Advisor takes no files", { reason: ErrorReason.UNSPECIFIED });
    if (t.clientMsgIds.has(q.clientMsgId) || t.questions?.has(q.clientMsgId) || t.asking?.clientMsgId === q.clientMsgId) return;
    const refused = questionRefusal(q.text, q.attachments);
    if (refused) throw new AgentError(ErrorCode.INVALID, `Advisor cannot take ${refused}`, { reason: q.text.trim() === "" && q.attachments.length === 0 ? ErrorReason.EMPTY_MESSAGE : ErrorReason.UNSPECIFIED });
    const queue = (t.questions ??= new AdvisorQueue());
    if (queue.size >= QUEUE_MAX) throw new AgentError(ErrorCode.INVALID, `at most ${QUEUE_MAX} questions wait for Advisor at once`, { reason: ErrorReason.UNSPECIFIED });
    const attachments = q.attachments.map((a) => ({ ...a }));
    const tone = q.tone ?? "";
    queue.push({
      clientMsgId: q.clientMsgId,
      device: q.device,
      question: q.text.trim(),
      attachments,
      ...(tone ? { tone } : {}),
      prompt: this.questionPrompt(t.meta.dir, q.text, attachments, tone),
    });
    this.saveQueue(t);
    await this.advanceAdvisor(t);
  }

  /** What the AI reads for a question; never a command of the AI's: the question comes after a line of tunelo's. */
  private questionPrompt(dir: string, question: string, attachments: readonly AdvisorAttachmentInput[], tone = ""): string {
    return `[tunelo] The user asks:\n${advisorPrompt(question, attachments, (id) => this.opts.gitFailure?.(id), dir, tone)}`;
  }

  /** The Advisor thread's waiting questions, kept with it (a restart goes on with them), without the text built for the AI. */
  private saveQueue(t: Thread): void {
    const list: SavedQuestion[] = (t.questions?.list() ?? []).map(({ prompt: _prompt, ...saved }) => saved);
    if (list.length) t.meta.advisorQueue = list;
    else delete t.meta.advisorQueue;
    this.saveMeta(t);
  }

  /**
   * Starts the next question of an Advisor thread when none runs: its words
   * go into the journal, its turn (which names it) starts, and it is ended
   * after ADVISOR_TURN_MS. A question that cannot start fails its own turn
   * with an error item; the next one is tried after it.
   */
  private async advanceAdvisor(t: Thread): Promise<void> {
    if (t.deleted || t.running || t.asking || t.starting || t.switching || t.advancing) return;
    if (!t.questions?.size) return;
    // Held from before the first await until the turn runs (or failed): a question arriving meanwhile waits its turn.
    t.advancing = true;
    try {
      await this.startNextQuestion(t);
    } finally {
      delete t.advancing;
    }
  }

  private async startNextQuestion(t: Thread): Promise<void> {
    const next = t.questions?.shift();
    if (!next) return;
    this.saveQueue(t);
    // One question, one prompt: nothing of an earlier question waits to go with this one.
    t.outbox = [];
    t.clientMsgIds.add(next.clientMsgId);
    t.limitSeen = false;
    // Turns typed elsewhere (`claude --resume` on the machine) come first; an open session opens again so the AI reads them.
    if (this.syncHistory(t) > 0 && t.session) await this.park(t);
    this.put(t, `user:${randomUUID()}`, { case: "text", value: { role: Role.USER, text: next.question, clientMsgId: next.clientMsgId, attachments: [] } });
    try {
      await this.startTurn(t, { text: next.prompt }, next.clientMsgId, next.device);
    } catch (err) {
      // The turn failed already (the error item says why); a question asked by this very request hears it too.
      if (t.running && this.askingNow(t) === next.clientMsgId) {
        this.put(t, `error:${randomUUID()}`, { case: "error", value: { message: (err as Error).message.slice(0, 500) } });
        this.endTurn(t, TurnState.FAILED, 0);
      }
      throw err;
    }
  }

  /** An Advisor thread's question ended (answered, failed or stopped): who listens hears of it, and the next one starts. */
  private questionEnded(t: Thread, state: TurnState): void {
    const asked = t.asking?.clientMsgId ?? "";
    this.clearAsking(t);
    delete t.timedOut;
    delete t.resuming;
    // Whatever ended it (an answer, a failure, a stop, no slot, a session that did not open), its prompt never goes later.
    t.outbox = [];
    if (asked !== "") for (const fn of this.advisorAnswerListeners) fn(t.meta.id, asked, state);
    // After the session that ended it settles (a failed start unwinds first).
    setTimeout(() => void this.advanceAdvisor(t).catch(() => undefined), 0);
  }

  /** The Advisor thread's turn ran past ADVISOR_TURN_MS: stopped, failed, and ended by the core if its AI does not end it. */
  private advisorOvertime(t: Thread, turnItem: string): void {
    if (!t.running || t.turnItem !== turnItem) return;
    t.timedOut = turnItem;
    const limit = Math.round((this.opts.advisorTimes?.turnMs ?? ADVISOR_TURN_MS) / 1000);
    this.put(t, `error:${randomUUID()}`, { case: "error", value: { message: `Advisor took longer than ${limit} s: the question was stopped` } });
    this.stopAdvisor(t);
    t.outbox = [];
    const asking = t.asking;
    if (asking) {
      asking.grace = setTimeout(() => {
        if (!t.running || t.turnItem !== turnItem) return;
        this.endTurn(t, TurnState.FAILED, 0);
        void this.park(t).then(() => this.touch(t));
      }, this.opts.advisorTimes?.graceMs ?? ADVISOR_STOP_GRACE_MS);
      asking.grace.unref?.();
    }
    if (t.session) void t.session.interrupt().catch(() => undefined);
    else this.endTurn(t, TurnState.FAILED, 0);
  }

  /** The question an Advisor thread runs now ("" when none); read fresh after an await. */
  private askingNow(t: Thread): string {
    return t.asking?.clientMsgId ?? "";
  }

  private clearAsking(t: Thread): void {
    if (!t.asking) return;
    clearTimeout(t.asking.timer);
    if (t.asking.grace) clearTimeout(t.asking.grace);
    delete t.asking;
  }

  /** A turn starts with this message for the AI; `clientMsgId` names the message (and the question, on an Advisor thread). */
  private async startTurn(t: Thread, message: { text: string; images?: ImageInput[] }, clientMsgId = "", device = ""): Promise<void> {
    const busy = t.running;
    t.turnCount += 1;
    t.turnItem = `turn:${t.turnCount}:${randomUUID().slice(0, 8)}`;
    this.put(t, t.turnItem, { case: "turn", value: { state: TurnState.RUNNING, clientMsgId } });
    t.running = true;
    // Chat goes on in the thread's own conversation: what the CLI left unwritten no longer waits to be told.
    delete t.untranscribedHeld;
    t.lastActive = this.now();
    if (t.meta.kind === "advisor") {
      const turnItem = t.turnItem;
      const timer = setTimeout(() => this.advisorOvertime(t, turnItem), this.opts.advisorTimes?.turnMs ?? ADVISOR_TURN_MS);
      timer.unref?.();
      t.asking = { clientMsgId, device, turnItem, prompt: message.text, timer };
    }
    const on = this.autoAdvisor(t);
    if (busy) {
      // Queued while a turn runs: the running turn's state stays, now mixed; Advisor's cards go with the newest turn.
      const turn = (t.advisorTurn ??= { turnId: t.turnItem, onAllAlong: false, askedNext: false, mixed: true });
      turn.mixed = true;
      turn.turnId = t.turnItem;
    } else {
      t.advisorTurn = { turnId: t.turnItem, onAllAlong: on, askedNext: false, mixed: false };
    }
    t.outbox.push(this.noted(t, message, on));
    this.touch(t);
    this.beginActivity(t);
    await this.ensureSession(t);
  }

  respond(
    threadId: string,
    itemId: string,
    expectedRevision: number,
    answer: { decision?: Decision; answers?: Answers; denyMessage?: string },
    device: string,
  ): void {
    const t = this.thread(threadId);
    const asked = t.reasks.get(itemId);
    if (asked) return this.answerReask(t, itemId, asked, expectedRevision, answer.answers);
    const p = t.pending.get(itemId);
    const item = t.journal.get(itemId);
    if (!p || !item || item.revision !== expectedRevision) {
      throw new AgentError(ErrorCode.STALE, "this prompt changed or was answered", { reason: ErrorReason.PROMPT_STALE });
    }
    const denyMessage = (answer.denyMessage ?? "").trim();
    if (denyMessage && (p.kind !== "approval" || (answer.decision ?? Decision.DENY) !== Decision.DENY)) {
      throw new AgentError(ErrorCode.INVALID, "a message goes with a denial only", { reason: ErrorReason.DENY_MESSAGE_INVALID });
    }
    if (denyMessage.length > DENY_MESSAGE_MAX) {
      throw new AgentError(ErrorCode.INVALID, `the message is longer than ${DENY_MESSAGE_MAX} characters`, { reason: ErrorReason.DENY_MESSAGE_INVALID });
    }
    t.pending.delete(itemId);
    if (p.kind === "approval") {
      let decision = answer.decision ?? Decision.DENY;
      if (decision === Decision.ALLOW_SESSION && p.sensitive) decision = Decision.ALLOW;
      this.update(t, itemId, (b) => {
        if (b.case === "approval") {
          b.value.state = PromptState.ANSWERED;
          b.value.decision = decision;
          if (denyMessage) b.value.denyMessage = denyMessage;
        }
      });
      if (p.sensitive && decision !== Decision.DENY && item.body.case === "approval") {
        this.opts.audit.write({ device, action: "approve_sensitive", path: t.meta.dir, detail: `${item.body.value.name} ${item.body.value.summary}` });
      }
      // Which device answered, in the machine's own log: a card allowed from somewhere else can be traced to it.
      const tool = item.body.case === "approval" ? item.body.value.name : "";
      this.opts.log?.(`prompt ${t.meta.id.slice(0, 8)}: ${tool} ${DECISION_WORD[decision] ?? "deny"} by ${device || "an unnamed device"}`);
      if (decision === Decision.ALLOW) p.resolve({ decision: "allow" });
      else if (decision === Decision.ALLOW_SESSION) p.resolve({ decision: "allow-session" });
      else p.resolve(denyMessage ? { decision: "deny", message: denyMessage } : { decision: "deny" });
    } else {
      this.opts.log?.(`prompt ${t.meta.id.slice(0, 8)}: question answered by ${device || "an unnamed device"}`);
      const values = (answer.answers?.answers ?? []).map((a) => a.values);
      this.update(t, itemId, (b) => {
        if (b.case === "question") {
          b.value.state = PromptState.ANSWERED;
          if (answer.answers) b.value.answers = answer.answers;
        }
      });
      p.resolve({ answers: values });
    }
    this.touch(t);
  }

  /**
   * Stops the thread's turn. On an Advisor thread only the question
   * `clientMsgId` stops, and only for the device that asked it: waiting, it
   * leaves the queue; running, its turn stops; one already answered is left
   * as it is.
   */
  async interrupt(threadId: string, clientMsgId = "", device = ""): Promise<void> {
    const t = this.thread(threadId);
    if (t.meta.kind === "advisor") return this.stopQuestion(t, clientMsgId, device);
    this.cancelPending(t);
    this.cancelReasks(t);
    if (t.turnItem) t.advisorStopped = t.turnItem;
    this.stopAdvisor(t);
    t.outbox = [];
    if (t.session) await t.session.interrupt();
    else if (t.running) this.endTurn(t, TurnState.INTERRUPTED, 0);
  }

  private async stopQuestion(t: Thread, clientMsgId: string, device: string): Promise<void> {
    if (clientMsgId === "") throw new AgentError(ErrorCode.INVALID, "name the question to stop (client_msg_id)", { reason: ErrorReason.UNSPECIFIED });
    const notYours = () => new AgentError(ErrorCode.INVALID, "only the device that asked may stop this question", { reason: ErrorReason.UNSPECIFIED });
    const waiting = t.questions?.get(clientMsgId);
    if (waiting) {
      if (waiting.device !== device) throw notYours();
      t.questions?.remove(clientMsgId);
      this.saveQueue(t);
      return;
    }
    const asking = t.asking;
    if (!asking || asking.clientMsgId !== clientMsgId || !t.running) return;
    if (asking.device !== device) throw notYours();
    t.advisorStopped = asking.turnItem;
    this.stopAdvisor(t);
    t.outbox = [];
    if (t.session) await t.session.interrupt();
    else this.endTurn(t, TurnState.INTERRUPTED, 0);
  }

  /**
   * Closes a thread's session and keeps its history (a device's "close
   * session"); the next message opens it again. Refused while anything goes
   * on in it: closing would cut a turn off and leave it running for good.
   */
  async close(threadId: string): Promise<void> {
    const t = this.thread(threadId);
    if (t.running || t.queued || t.pending.size > 0 || t.reasks.size > 0 || t.starting || t.switching) {
      throw new AgentError(ErrorCode.INVALID, "the thread is running a turn", { reason: ErrorReason.THREAD_RUNNING });
    }
    await this.park(t);
    this.touch(t);
  }

  /** Permission modes and effort levels a device may pick for sessions of this AI; undefined for an AI the machine does not know. */
  aiLimits(provider: string): { permissionModes: string[]; effortLevels: string[] } | undefined {
    const p = this.opts.providers.find((x) => x.id === provider);
    return p ? { permissionModes: [...p.capabilities.permissionModes], effortLevels: [...p.capabilities.effortLevels] } : undefined;
  }

  /** Hides a thread from the list on every device, or shows it again; nothing on disk changes. */
  setArchived(threadId: string, archived: boolean): void {
    const t = this.thread(threadId);
    // An Advisor thread stays hidden from devices that do not know it.
    if (t.meta.kind === "advisor" || Boolean(t.meta.archived) === archived) return;
    if (archived) t.meta.archived = true;
    else delete t.meta.archived;
    this.saveMeta(t);
    this.announce(t);
  }

  /**
   * Deletes a thread: stops its session, moves the AI's transcripts of its
   * sessions and the files sent with its messages to the trash (never
   * anything else, never for good), drops its journal and tells every
   * device. Returns how many files went to the trash.
   */
  async deleteThread(req: { threadId: string; stopRunning: boolean; openAnyway: boolean; device: string }): Promise<number> {
    const t = this.thread(req.threadId);
    if ((t.running || t.pending.size > 0 || t.starting || t.switching) && !req.stopRunning) {
      throw new AgentError(ErrorCode.INVALID, "the thread is running a turn", { reason: ErrorReason.THREAD_RUNNING });
    }
    const sessions = this.threadSessions(t);
    if (!req.openAnyway) {
      // Its AI runs in a terminal of the machine right now: the files it holds open stay where they are.
      if (t.meta.terminal) throw new AgentError(ErrorCode.INVALID, "this session seems open elsewhere on the machine", { reason: ErrorReason.SESSION_OPEN_ELSEWHERE, subject: t.meta.dir });
      for (const { history, sessionId } of sessions) {
        await history.prime?.();
        const live = await history.liveness?.(sessionId);
        // A turn running, or a process holding the session open even idle (a
        // terminal would lose its transcript to the trash), after this
        // thread's own last change is elsewhere.
        if ((live?.state === "busy" || live?.held === true) && !this.isOpen(t) && (live.since ?? this.now()) > t.meta.updatedAt + OWN_WRITE_SLACK_MS) {
          throw new AgentError(ErrorCode.INVALID, "this session seems open elsewhere on the machine", { reason: ErrorReason.SESSION_OPEN_ELSEWHERE, subject: t.meta.dir });
        }
      }
    }
    t.outbox = [];
    t.queued = false;
    if (t.session) {
      if (t.running) await t.session.interrupt();
      await this.park(t);
    }
    const files = [...new Set([...sessions.flatMap(({ history, sessionId }) => history.sessionFiles?.(sessionId) ?? []), ...this.sentFiles(t)])];
    try {
      await (this.opts.trash ?? systemTrash())(files);
    } catch (err) {
      const why = (err as Error).message.slice(0, 300);
      throw new AgentError(ErrorCode.INTERNAL, `the trash did not take the files: ${why}`, { reason: ErrorReason.TRASH_UNAVAILABLE, subject: why });
    }
    t.deleted = true;
    this.releaseLease(t, "terminalLease");
    this.releaseLease(t, "launchLease");
    clearTimeout(t.flushTimer);
    this.clearAsking(t);
    this.endActivity(t);
    this.cancelPending(t);
    this.threads.delete(t.meta.id);
    rmSync(join(this.opts.dataDir, "threads", t.meta.id), { recursive: true, force: true });
    this.opts.audit.write({ device: req.device, action: "delete_session", path: t.meta.dir, detail: sessions.map((x) => x.sessionId).join(" ") });
    for (const fn of this.deletedListeners) fn(t.meta.id, files.length);
    void this.dequeue();
    return files.length;
  }

  /** Every AI session the thread ran, with the record its AI keeps of it. */
  private threadSessions(t: Thread): { history: NonNullable<AgentProvider["history"]>; sessionId: string }[] {
    const out: { history: NonNullable<AgentProvider["history"]>; sessionId: string }[] = [];
    for (const seg of t.meta.segments) {
      const history = this.opts.providers.find((p) => p.id === seg.provider)?.history;
      if (history && seg.sessionId && !out.some((x) => x.sessionId === seg.sessionId)) out.push({ history, sessionId: seg.sessionId });
    }
    return out;
  }

  /**
   * Files the thread's messages saved in its folder: each one that is still a
   * plain file inside <folder>/.tunelo-attachments (no link, nothing
   * sensitive), and nothing else.
   */
  private sentFiles(t: Thread): string[] {
    let inside: string;
    try {
      inside = join(realpathSync.native(t.meta.dir), ATTACHMENTS_FOLDER) + sep;
    } catch {
      return [];
    }
    const out: string[] = [];
    for (const item of t.journal.all()) {
      if (item.body.case !== "text") continue;
      for (const a of item.body.value.attachments) {
        if (a.image || a.path === "") continue;
        const full = resolve(t.meta.dir, a.path);
        try {
          if (!lstatSync(full).isFile()) continue;
          const real = realpathSync.native(full);
          if (real.startsWith(inside) && !this.opts.isSensitive(real)) out.push(real);
        } catch {
          // gone already
        }
      }
    }
    return out;
  }

  /** `by` "user": picked on a device, which also stops the router for the thread; "router": model-router.ts. */
  async setModel(threadId: string, model: string, by: "user" | "router" = "user"): Promise<void> {
    const t = this.thread(threadId);
    if (by === "user" && t.meta.chatId !== undefined && !t.meta.modelPinned) {
      t.meta.modelPinned = true;
      this.saveMeta(t);
    }
    const from = t.meta.model;
    if (from === model) return;
    if (t.session?.setModel) await t.session.setModel(model);
    t.meta.model = model;
    const seg = t.meta.segments.at(-1);
    if (seg) seg.model = model;
    this.saveMeta(t);
    this.put(t, `model:${randomUUID()}`, { case: "modelChange", value: { from: from || "default", to: model } });
    this.touch(t);
  }

  /** Effort for the rest of the session; "" goes back to the AI's default. */
  async setEffort(threadId: string, effort: string): Promise<void> {
    const t = this.thread(threadId);
    if (effort !== "" && !this.provider(t.meta.provider).capabilities.effortLevels.includes(effort)) {
      throw new AgentError(ErrorCode.INVALID, `unknown effort "${effort}"`, { reason: ErrorReason.UNKNOWN_EFFORT, subject: effort });
    }
    if (t.session?.setEffort) await t.session.setEffort(effort);
    if (effort === "") delete t.meta.effort;
    else t.meta.effort = effort;
    t.info.effort = effort;
    this.saveMeta(t);
    for (const fn of this.infoListeners) fn(t.meta.id);
  }

  /**
   * Turns the session's automatic Advisor on or off; kept with the thread.
   * Turning it on needs an AI whose sessions take tunelo's MCP and a machine
   * that runs them with it; turning it off always works.
   */
  setAdvisor(threadId: string, on: boolean, device: string): void {
    const t = this.thread(threadId);
    this.notOnAdvisor(t, "turn automatic Advisor on or off");
    if (on && !this.advisorAvailable(t.meta.provider)) {
      throw new AgentError(ErrorCode.INVALID, "Advisor needs tunelo's MCP in this AI's sessions on this machine", {
        reason: ErrorReason.ADVISOR_UNAVAILABLE,
        subject: t.meta.provider,
      });
    }
    if ((t.meta.advisor === true) === on) return;
    if (on) t.meta.advisor = true;
    else delete t.meta.advisor;
    t.advisorNote = noteStateAfterToggle(on, t.advisorNote ?? "none");
    t.advisorGen = (t.advisorGen ?? 0) + 1;
    // Turned off during a turn: that turn is not held to asking Advisor.
    if (!on) this.dropAdvisorCover(t);
    this.saveMeta(t);
    this.opts.audit.write({ device, action: on ? "advisor_on" : "advisor_off", path: t.meta.dir, detail: t.meta.id });
    for (const fn of this.infoListeners) fn(t.meta.id);
  }

  /** Automatic Advisor went off: the running turn (chat or terminal) is no longer held to asking it. */
  private dropAdvisorCover(t: Thread): void {
    if (t.advisorTurn) t.advisorTurn.onAllAlong = false;
    const turn = t.terminalLease?.turn;
    if (turn) turn.onAllAlong = false;
  }

  /** The thread's automatic Advisor is on; false for an unknown thread. */
  advisorOn(threadId: string): boolean {
    const t = this.threads.get(threadId);
    return t !== undefined && this.wantsAdvisor(t);
  }

  /** The machine-wide switch or the session's own is on (the session's own comes from an older device). */
  private wantsAdvisor(t: Thread): boolean {
    return t.meta.advisor === true || (this.opts.advisorAuto?.() ?? false);
  }

  /** The machine-wide switch changed: every session's info and note state follow it. */
  advisorAutoChanged(): void {
    for (const t of this.threads.values()) {
      if (t.meta.kind === "advisor" || t.meta.advisor === true) continue;
      t.advisorNote = noteStateAfterToggle(this.wantsAdvisor(t), t.advisorNote ?? "none");
      t.advisorGen = (t.advisorGen ?? 0) + 1;
      if (!this.wantsAdvisor(t)) this.dropAdvisorCover(t);
      for (const fn of this.infoListeners) fn(t.meta.id);
    }
  }

  /**
   * Advisor may be asked in the thread now: it is an Advisor thread, or its
   * automatic Advisor is on; and its AI can reach tunelo's MCP.
   */
  advisorAllowed(threadId: string): boolean {
    const t = this.threads.get(threadId);
    return t !== undefined && (t.meta.kind === "advisor" || this.wantsAdvisor(t)) && this.advisorAvailable(t.meta.provider);
  }

  /** The thread's automatic Advisor runs now (never on an Advisor thread, which is asked directly). */
  private autoAdvisor(t: Thread): boolean {
    return t.meta.kind !== "advisor" && this.wantsAdvisor(t) && this.advisorAvailable(t.meta.provider);
  }

  /**
   * Runs a call to Advisor for the thread (advisor_weigh): its signal aborts
   * when the thread's turn is interrupted or ends, or its session closes.
   */
  async advisorCall<T>(threadId: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const t = this.thread(threadId);
    const call = new AbortController();
    const calls = (t.advisorCalls ??= new Set());
    calls.add(call);
    try {
      return await run(call.signal);
    } finally {
      calls.delete(call);
    }
  }

  /** Stops every call to Advisor the thread has in flight. */
  private stopAdvisor(t: Thread): void {
    for (const call of t.advisorCalls ?? []) call.abort();
    t.advisorCalls?.clear();
  }

  /**
   * A message with what tunelo tells the AI about Advisor with it. Where the
   * session stands changes only once the AI got the note (sessionNote), so a
   * message lost on the way (stopped, a session that never opened) leaves
   * the note due for the next one.
   */
  private noted(t: Thread, message: { text: string; images?: ImageInput[] }, on: boolean): { text: string; images?: ImageInput[]; advisor?: PendingNote } {
    const { note, state } = t.meta.kind === "advisor" ? advisorSessionNote(t.advisorNote ?? "none") : advisorNote(message.text, on, t.advisorNote ?? "none");
    return note ? { ...message, advisor: { note, state, gen: t.advisorGen ?? 0 } } : message;
  }

  /** The note of a message, as its session takes it: only while Advisor stayed as it was when the message was sent. */
  private sessionNote(t: Thread, pending: PendingNote): SessionNote {
    const holds = () => (t.advisorGen ?? 0) === pending.gen;
    return {
      take: () => (holds() ? pending.note : undefined),
      delivered: () => {
        if (holds()) t.advisorNote = pending.state;
      },
    };
  }

  /** An advisor_weigh call started or answered: kept, then turned into its transcript item. */
  private trackAdvisor(t: Thread, e: Extract<ProviderEvent, { type: "tool-start" | "tool-end" }>): void {
    if (e.type === "tool-start") {
      if (!isAdvisorWeigh(e.name) || t.advisorOpen?.has(e.toolId)) return;
      const kind = advisorKindOf(e.input);
      this.askedFor(t, kind);
      (t.advisorOpen ??= new Map()).set(e.toolId, { toolId: e.toolId, turnId: t.advisorTurn?.turnId ?? t.turnItem ?? "", kind });
      return;
    }
    const call = t.advisorOpen?.get(e.toolId);
    if (!call) return;
    t.advisorOpen?.delete(e.toolId);
    const result = advisorResultOf(e.output);
    // The kind its start did not tell (an AI that reports the input later): read from the result, else count it as asked.
    if (call.kind === "") this.askedFor(t, result?.advisor === "verdict" ? result.kind : (result?.sent?.kind ?? ""));
    const late = call.turnId !== "" && call.turnId === t.advisorStopped;
    this.put(t, `advisor:${call.toolId}`, verdictItem(call, result, late));
  }

  /**
   * The verdict item of an advisor_weigh call read back from the AI's
   * transcript (its CLI in a terminal asked Advisor: no live tool events),
   * when the journal does not have it yet. No turn of this machine's own
   * holds it, so it names none.
   */
  private readVerdict(t: Thread, e: Extract<HistoryEntry, { type: "tool-end" }>, shownFrom: bigint): { id: string; body: ItemBody } | undefined {
    const id = `advisor:${e.toolId}`;
    const seen = t.journal.get(id);
    if (seen && seen.seq > shownFrom) return undefined;
    const call = t.journal.get(`tool:${e.toolId}`)?.body;
    if (call?.case !== "toolCall" || !isAdvisorWeigh(call.value.name)) return undefined;
    return { id, body: verdictItem({ toolId: e.toolId, turnId: "", kind: advisorKindOf(call.value.input) }, advisorResultOf(e.output), false) };
  }

  /** The turn called advisor_weigh with this kind; "" when unknown, which counts as asking for next steps (never flag a turn by guess). */
  private askedFor(t: Thread, kind: string): void {
    if (t.advisorTurn && (kind === "next_steps" || kind === "")) t.advisorTurn.askedNext = true;
  }

  /** advisor_weigh calls of the ending turn that never answered: each says it was stopped. */
  private closeAdvisorCalls(t: Thread): void {
    for (const call of t.advisorOpen?.values() ?? []) {
      if (call.kind === "") this.askedFor(t, "");
      this.put(t, `advisor:${call.toolId}`, verdictItem(call, undefined, true));
    }
    t.advisorOpen?.clear();
  }

  /**
   * A COMPLETED turn of a session whose automatic Advisor was on all along,
   * with a key kept and tunelo's MCP in the session, that never asked for
   * next steps.
   */
  private advisorMissed(t: Thread, state: TurnState): boolean {
    return state === TurnState.COMPLETED && this.owesNextSteps(t);
  }

  /** The running turn had automatic Advisor on all along, with a key kept and tunelo's MCP in the session, and has not asked for next steps. */
  private owesNextSteps(t: Thread): boolean {
    const turn = t.advisorTurn;
    if (!turn?.onAllAlong || turn.mixed || turn.askedNext) return false;
    return this.autoAdvisor(t) && t.sessionMcpOpen === true && (this.opts.advisorKeySet?.() ?? false);
  }

  /**
   * The AI is about to end the turn (its Stop hook): the reminder it reads when
   * it still owes the next steps, else undefined. The adapter asks once per turn.
   */
  private advisorStopReason(t: Thread): string | undefined {
    return this.owesNextSteps(t) ? stopReminder() : undefined;
  }

  /** Sessions of this AI can ask Advisor: the AI takes tunelo's MCP and the machine runs its sessions with it. */
  advisorAvailable(providerId: string): boolean {
    const ai = this.opts.providers.find((p) => p.id === providerId);
    return ai?.capabilities.sessionMcp === true && this.sessionMcpEnabled();
  }

  /** The machine runs its sessions with tunelo's MCP now. */
  sessionMcpEnabled(): boolean {
    return this.opts.sessionMcpEnabled?.() ?? this.opts.sessionMcp !== undefined;
  }

  /** Modes a device may pick: the AI's safe ones, plus bypass only when the machine itself starts there. */
  /** The permission mode the thread's session reported last; undefined for an unknown thread. */
  permissionMode(threadId: string): string | undefined {
    return this.threads.get(threadId)?.info.permissionMode;
  }

  private permissionModes(t: Thread): string[] {
    const { permissionModes, bypassModeId } = this.provider(t.meta.provider).capabilities;
    const modes = [...permissionModes];
    if (this.machineBypasses(t) && bypassModeId) modes.push(bypassModeId);
    return modes;
  }

  /** The machine's own settings start the thread's AI in its mode that skips every prompt. */
  private machineBypasses(t: Thread): boolean {
    const bypass = this.opts.providers.find((p) => p.id === t.meta.provider)?.capabilities.bypassModeId;
    return bypass !== undefined && t.meta.machineMode === bypass;
  }

  /** The thread's session runs in its AI's mode that skips every prompt now. */
  bypassed(threadId: string): boolean {
    const t = this.threads.get(threadId);
    if (!t) return false;
    const bypass = this.opts.providers.find((p) => p.id === t.meta.provider)?.capabilities.bypassModeId;
    return bypass !== undefined && t.info.permissionMode === bypass;
  }

  /**
   * A write of tunelo's MCP from the thread's session runs without the
   * device's approval: only in its AI's bypass mode, and never for a Chat
   * conversation's AI thread, whose writes reach other people.
   */
  writesSkipApproval(threadId: string): boolean {
    return this.threads.get(threadId)?.meta.chatId === undefined && this.bypassed(threadId);
  }

  /** The user opened the thread's chat session with the AI's memory off: its kb_remember and kb_memory_index are refused. */
  memoryOff(threadId: string): boolean {
    return this.threads.get(threadId)?.meta.memoryOff === true;
  }

  /** The thread is a chat conversation whose session may only read, at the access its owner gives it now (and started with). */
  readsOnly(threadId: string): boolean {
    const t = this.threads.get(threadId);
    if (!t || t.meta.chatId === undefined || t.meta.kind === "advisor" || !this.opts.chatAccess || this.accessStale(t)) return false;
    return this.opts.chatAccess(t.meta.provider, t.meta.chatId).access.action === "read-only";
  }

  /** The chat inbox brings other people's messages into the thread: from now on its kb_remember asks the user first. */
  markFromOthers(threadId: string): void {
    const t = this.threads.get(threadId);
    if (!t || t.meta.fromOthers === true) return;
    t.meta.fromOthers = true;
    this.saveMeta(t);
  }

  /** What the thread's AI remembers needs the user's approval: other people's messages came into it (markFromOthers). */
  memoryNeedsApproval(threadId: string): boolean {
    return this.threads.get(threadId)?.meta.fromOthers === true;
  }

  /**
   * chat_search_sessions of the thread's session: the other sessions kept on this machine whose messages hold the
   * query's words. Never its own, an Advisor thread, one opened with memory off, or one working in a folder tunelo
   * keeps the AI out of. `chatId`: only that conversation's sessions. The caller hides chats hidden from AI.
   */
  searchSessions(threadId: string, query: string, opts: { chatId?: string; limit: number }): SessionHit[] {
    const sessions = [...this.threads.values()]
      .filter((t) => t.meta.id !== threadId && !t.deleted && t.meta.kind !== "advisor" && t.meta.memoryOff !== true)
      .filter((t) => opts.chatId === undefined || t.meta.chatId === opts.chatId)
      .filter((t) => !this.opts.isSensitive(t.meta.dir))
      .map((t) => ({
        id: t.meta.id,
        title: t.meta.title,
        ...(t.meta.chatId !== undefined ? { chatId: t.meta.chatId } : {}),
        updatedAt: t.meta.updatedAt,
        ...(t.meta.fromOthers === true ? { fromOthers: true } : {}),
        items: t.journal.all(),
      }));
    return searchSessions(sessions, query, opts.limit, (text) => redact(text));
  }

  /** The working folder of the thread's session (what chat_send_file may send from); undefined for an Advisor thread or one gone. */
  sessionDir(threadId: string): string | undefined {
    const t = this.threads.get(threadId);
    return t && !t.deleted && t.meta.kind !== "advisor" ? t.meta.dir : undefined;
  }

  /** Every write of tunelo's MCP from the thread's session needs the user's approval, whoever asks for it: a Chat conversation's AI thread. */
  asksEveryWrite(threadId: string): boolean {
    const t = this.threads.get(threadId);
    return t !== undefined && !t.deleted && t.meta.chatId !== undefined;
  }

  /**
   * The approval card of a write of tunelo's MCP that the thread's AI ran
   * without asking (agy in full access): the service asks the user itself.
   * True once the user allows it; false when declined, or cancelled with the
   * session or by `signal`.
   */
  async askWrite(threadId: string, call: { name: string; input: Record<string, unknown>; reason: string; card?: WriteCard }, signal: AbortSignal): Promise<boolean> {
    const t = this.threads.get(threadId);
    if (!t || t.deleted || signal.aborted) return false;
    const full = JSON.stringify(call.input);
    const answer = await this.ask(
      t,
      {
        kind: "approval",
        toolId: `mcp-${randomUUID()}`,
        toolKind: "mcp",
        name: call.name,
        summary: call.card?.summary || call.name,
        input: full.slice(0, APPROVAL_INPUT_CHARS),
        sensitive: false,
        reason: call.reason,
        ...(call.card ? { write: call.card.write } : {}),
      },
      signal,
    );
    return "decision" in answer && answer.decision !== "deny";
  }

  async setPermissionMode(threadId: string, mode: string, device: string): Promise<void> {
    const t = this.thread(threadId);
    // An Advisor thread's session reads only, whatever mode its AI would offer.
    // A chat conversation's session follows the access its owner set on the machine, not a mode picked on a device.
    if (t.meta.kind === "advisor" || (t.meta.chatId !== undefined && this.opts.chatAccess !== undefined) || !this.permissionModes(t).includes(mode)) {
      throw new AgentError(ErrorCode.INVALID, `permission mode "${mode}" is not allowed from a device`, {
        reason: ErrorReason.PERMISSION_MODE_NOT_ALLOWED,
        subject: mode,
      });
    }
    if (t.session?.setPermissionMode) await t.session.setPermissionMode(mode);
    t.meta.permissionMode = mode;
    t.info.permissionMode = mode;
    this.saveMeta(t);
    this.opts.audit.write({ device, action: "permission_mode", path: t.meta.dir, detail: mode });
    for (const fn of this.infoListeners) fn(t.meta.id);
  }

  /** Hands the thread to another AI: summary + changed files as its first message. */
  async switchProvider(threadId: string, providerId: string, model: string): Promise<void> {
    const t = this.thread(threadId);
    this.notOnAdvisor(t, "move to another AI");
    const target = this.namedProvider(providerId);
    if (target.id === t.meta.provider) throw new AgentError(ErrorCode.INVALID, "already on this AI", { reason: ErrorReason.SAME_AI });
    this.assertReady(target, await target.detect(this.detectOptions(target)));
    if (t.running) await this.interrupt(threadId);
    this.cancelPending(t);
    await this.park(t);
    const from = this.provider(t.meta.provider).name;
    const git = await gitChanges(t.meta.dir);
    const summary = buildHandoff({ from, to: target.name, dir: t.meta.dir, items: t.journal.since(latestBreakSeq(t.journal)), gitStat: git.stat });
    t.meta.provider = target.id;
    t.meta.model = model;
    // Another AI: rules in the old one's syntax mean nothing there, and it was told nothing about Advisor yet.
    delete t.meta.sessionRules;
    delete t.advisorNote;
    t.advisorGen = (t.advisorGen ?? 0) + 1;
    t.meta.segments.push({ provider: target.id, model, startedSeq: String(this.lastSeq(threadId) + 1n) });
    this.saveMeta(t);
    this.put(t, `handoff:${randomUUID()}`, {
      case: "agentHandoff",
      value: { from: from, to: target.name, summary, filesChanged: git.files },
    });
    t.turnCount += 1;
    t.turnItem = `turn:${t.turnCount}:${randomUUID().slice(0, 8)}`;
    this.put(t, t.turnItem, { case: "turn", value: { state: TurnState.RUNNING } });
    t.running = true;
    t.outbox.push({ text: summary });
    this.touch(t);
    this.beginActivity(t);
    await this.ensureSession(t);
  }

  // --- sessions ------------------------------------------------------------

  /** The AI is installed and signed in, or the refusal says which is missing. */
  private assertReady(provider: AgentProvider, detected: { installed: boolean; loginState: string }): void {
    if (!detected.installed) {
      throw new AgentError(ErrorCode.PROVIDER_UNAVAILABLE, `${provider.name} is not installed`, { reason: ErrorReason.AI_NOT_INSTALLED, subject: provider.name });
    }
    if (detected.loginState === "needs-login") {
      throw new AgentError(ErrorCode.NEEDS_LOGIN, `${provider.name} needs sign-in`, { reason: ErrorReason.AI_NEEDS_LOGIN, subject: provider.name });
    }
  }

  /** The sign-in to check before a new session: that of the AI's picked account. */
  private detectOptions(provider: AgentProvider): DetectOptions {
    let account: AccountScopeRef | undefined;
    try {
      account = this.opts.selectedScope?.(provider.id);
    } catch (err) {
      const why = (err as Error).message;
      throw new AgentError(ErrorCode.PROVIDER_UNAVAILABLE, why, { reason: ErrorReason.ACCOUNT_UNUSABLE, subject: why.slice(0, 300) });
    }
    return account ? { account } : {};
  }

  private async ensureSession(t: Thread): Promise<void> {
    // Moving to the machine's account: the message goes to the session it opens.
    if (t.switching) await t.switching;
    if (t.session) return this.flushOutbox(t);
    if (t.starting) return;
    if (this.openSessions() >= this.maxSessions) {
      // Advisor never closes an ordinary session for itself: only another Advisor thread's idle one.
      const victim = t.meta.kind === "advisor" ? this.idleVictim(t, true) : this.idleVictim(t);
      if (!victim && t.meta.kind === "advisor") {
        throw new AgentError(ErrorCode.INVALID, `the machine runs its ${this.maxSessions} sessions already`, {
          reason: ErrorReason.SESSION_LIMIT,
          subject: String(this.maxSessions),
        });
      }
      if (!victim) {
        // Starts when a session frees up; the device sees the QUEUED state.
        t.queued = true;
        this.touch(t);
        return;
      }
      await this.park(victim);
      this.touch(victim);
    }
    t.queued = false;
    await this.openSession(t);
  }

  /**
   * A chat's session in an attached repo reads the repo's own settings (CLAUDE.md, skills) once the owner chose to load
   * them for that folder, the mechanism every session uses. Never in the chat's own folder, in the narrowest scope, or
   * while the chat pushes its messages into the session. The repo's hooks never run in a chat's session whatever is
   * chosen (the adapter turns every command hook off).
   */
  private chatLoadsProject(t: Thread, access: EffectiveAccess): boolean {
    if (access.scope === "chat-only" || access.pushesMessages || t.meta.chatId === undefined) return false;
    return t.meta.dir !== this.chatFolder(t.meta.chatId) && this.loadsProject(t);
  }

  /** Whether the next session of the thread loads its folder's settings: a chat's session by the chat's own rules. */
  private wantsProject(t: Thread): boolean {
    const grant = t.meta.chatId !== undefined && t.meta.kind !== "advisor" ? this.opts.chatAccess?.(t.meta.provider, t.meta.chatId) : undefined;
    return grant ? this.chatLoadsProject(t, grant.access) : this.loadsProject(t);
  }

  /** A chat conversation's open session started with access that is not what the machine gives it now. */
  private accessStale(t: Thread): boolean {
    if (t.meta.chatId === undefined || !this.opts.chatAccess || t.accessKey === undefined) return false;
    return t.accessKey !== accessKeyOf(this.opts.chatAccess(t.meta.provider, t.meta.chatId));
  }

  /**
   * The machine's chat access changed: a session that now has less stops at once (its turn and background tasks end,
   * the next message opens it on the new access); one that has more takes it from the next message (accessStale). The
   * allow rules given "for the session" are forgotten either way.
   */
  async applyChatAccess(): Promise<void> {
    if (!this.opts.chatAccess) return;
    for (const t of this.threads.values()) {
      if (t.deleted || t.meta.chatId === undefined || t.meta.kind === "advisor" || !this.accessStale(t)) continue;
      const grant = this.opts.chatAccess(t.meta.provider, t.meta.chatId ?? "");
      const next = grant.access;
      if (t.meta.sessionRules?.length) {
        delete t.meta.sessionRules;
        this.saveMeta(t);
      }
      if (t.session && (t.access === undefined || accessNarrowed(t.access, next, t.accessBlocked ?? [], grant.blocked))) {
        this.cancelPending(t);
        this.cancelReasks(t);
        t.outbox = [];
        await this.park(t);
        this.touch(t);
      }
    }
  }

  /**
   * Opens the thread's session (resumed when it had one) on the machine's account of its AI and sends what waits.
   * `reopens`: how many more times a chat's session may start again because its access narrowed while it was starting.
   */
  private async openSession(t: Thread, reopens = 2): Promise<void> {
    const provider = this.provider(t.meta.provider);
    const seg = t.meta.segments.at(-1);
    const askUser = ((req: ApprovalRequest | QuestionRequest, signal: AbortSignal) => this.ask(t, req, signal)) as AskUser;
    // A session opens on the machine's account of its AI now; an open one moves to it when idle.
    // When the selection cannot be read, the turn fails: never another account quietly.
    let account: { id: string; scope?: AccountScopeRef };
    try {
      account = this.opts.sessionAccount?.(provider.id) ?? { id: "" };
    } catch (err) {
      const why = (err as Error).message;
      const message = `the ${provider.name} account picked on this machine cannot be used: ${why}`.slice(0, 500);
      this.put(t, `error:${randomUUID()}`, { case: "error", value: { message } });
      this.endTurn(t, TurnState.FAILED, 0);
      throw new AgentError(ErrorCode.PROVIDER_UNAVAILABLE, message, { reason: ErrorReason.ACCOUNT_UNUSABLE, subject: why.slice(0, 300) });
    }
    if (account.id) t.meta.accountId = account.id;
    else delete t.meta.accountId;
    const advisorSession = t.meta.kind === "advisor";
    // A chat conversation's session opens on the access its owner gave it on this machine, worked out now.
    const chatGrant = !advisorSession && t.meta.chatId !== undefined ? this.opts.chatAccess?.(provider.id, t.meta.chatId) : undefined;
    if (chatGrant && !chatGrant.access.runnable) {
      const message = `${provider.name} cannot keep the narrowest access this machine gives a chat: the chat's assistant does not run with it`;
      this.put(t, `error:${randomUUID()}`, { case: "error", value: { message } });
      this.endTurn(t, TurnState.FAILED, 0);
      throw new AgentError(ErrorCode.PROVIDER_UNAVAILABLE, message, { reason: ErrorReason.AI_START_FAILED, subject: provider.id });
    }
    // The repo it works in is checked again at every opening, not only when it was tied: the access may be narrower now.
    if (chatGrant && t.meta.chatId !== undefined && t.meta.dir !== this.chatFolder(t.meta.chatId) && repoOutsideGrant(chatGrant, t.meta.dir)) {
      const message = "the folder this chat's assistant works in is outside what this machine gives a chat now: put the repo away or give the access back";
      this.put(t, `error:${randomUUID()}`, { case: "error", value: { message } });
      this.endTurn(t, TurnState.FAILED, 0);
      throw new AgentError(ErrorCode.INVALID, message, { reason: ErrorReason.PATH_OUTSIDE_FOLDER, subject: t.meta.dir });
    }
    if (chatGrant) {
      t.access = chatGrant.access;
      t.accessBlocked = chatGrant.blocked;
      t.accessKey = accessKeyOf(chatGrant);
    } else {
      delete t.access;
      delete t.accessBlocked;
      delete t.accessKey;
    }
    // An Advisor thread's session: read only, on none of the folder's settings, no mode or rule of the user's (advisor-guard.ts).
    const policy = advisorSession
      ? {
          dir: t.meta.dir,
          mcpServers: {},
          projectSettings: false,
          isSensitive: this.opts.isSensitive,
          ...(this.opts.macFolders ? { macFolders: this.opts.macFolders } : {}),
          advisorSession: true,
          ...(t.meta.model ? { model: t.meta.model } : {}),
          ...(t.meta.effort ? { effort: t.meta.effort } : {}),
          ...(account.scope ? { account: account.scope } : {}),
        }
      : {
          dir: t.meta.dir,
          mcpServers: chatGrant ? pickServers(this.opts.mcpServers ?? {}, chatGrant.access.mcp) : (this.opts.mcpServers ?? {}),
          projectSettings: chatGrant ? this.chatLoadsProject(t, chatGrant.access) : this.loadsProject(t),
          isSensitive: this.opts.isSensitive,
          ...(this.opts.macFolders ? { macFolders: this.opts.macFolders } : {}),
          ...(t.meta.model ? { model: t.meta.model } : {}),
          ...(t.meta.effort ? { effort: t.meta.effort } : {}),
          ...(t.meta.permissionMode && !chatGrant ? { permissionMode: t.meta.permissionMode } : {}),
          ...(this.machineBypasses(t) && !chatGrant ? { allowBypass: true } : {}),
          ...(chatGrant
            ? {
                chatAccess: {
                  scope: chatGrant.access.scope,
                  action: chatGrant.access.action,
                  dirs: chatGrant.access.scope === "machine" ? [] : [t.meta.dir, ...chatGrant.access.folders],
                  blocked: [...chatGrant.blocked],
                  memoryOff: t.meta.memoryOff === true,
                  ...(chatGrant.fence ? { fence: chatGrant.fence } : {}),
                },
              }
            : {}),
          ...(account.scope ? { account: account.scope } : {}),
          ...(t.meta.sessionRules?.length ? { sessionRules: [...t.meta.sessionRules] } : {}),
          ...(t.meta.chatId !== undefined ? { askEveryWrite: true } : {}),
        };
    // Its ticket lives as long as this session.
    const lease = provider.capabilities.sessionMcp ? this.opts.sessionMcp?.(t.meta.id) : undefined;
    const advisorAllowed = () => this.advisorAllowed(t.meta.id);
    const advisorStop = () => this.advisorStopReason(t);
    const withMcp = lease
      ? {
          ...policy,
          sessionMcp: {
            ticket: lease.ticket,
            configDir: lease.configDir,
            ...(lease.url ? { url: lease.url } : {}),
            approveWrite: lease.approveWrite,
            describeWrite: lease.describeWrite,
            advisorAllowed,
            ...(advisorSession ? {} : { advisorStop }),
            ...(advisorSession ? { advisorSession: true } : {}),
            ...(lease.browserNotices && !advisorSession ? { browserNotices: lease.browserNotices } : {}),
          },
        }
      : policy;
    t.modeUnseen = true;
    t.sessionMcpOpen = lease !== undefined;
    t.projectLoaded = policy.projectSettings;
    if (advisorSession && seg?.sessionId) t.resuming = { heard: false, failed: false };
    else delete t.resuming;
    const start = (resumeId: string | undefined) => provider.start({ policy: withMcp, askUser, ...(resumeId ? { resumeId } : {}) });
    t.starting = start(seg?.sessionId).catch((err: unknown) => {
      // An Advisor thread whose session cannot be resumed starts a new one (its questions stand on their own): never a failed thread.
      if (!advisorSession || !seg?.sessionId) throw err;
      this.opts.log?.(`advisor ${t.meta.id.slice(0, 8)}: resume failed, new session (${(err as Error).message.slice(0, 200)})`);
      delete seg.sessionId;
      delete t.meta.history;
      delete t.advisorNote;
      this.saveMeta(t);
      return start(undefined);
    });
    try {
      t.session = await t.starting;
    } catch (err) {
      lease?.release();
      const why = (err as Error).message;
      this.put(t, `error:${randomUUID()}`, { case: "error", value: { message: why.slice(0, 500) } });
      this.endTurn(t, TurnState.FAILED, 0);
      throw new AgentError(ErrorCode.PROVIDER_UNAVAILABLE, why, { reason: ErrorReason.AI_START_FAILED, subject: why.slice(0, 300) });
    } finally {
      delete t.starting;
    }
    // The access narrowed while the AI was starting (applyChatAccess passes over a session not open yet): this one
    // never runs, and nothing waiting is lost: the session starts again on what the machine gives now.
    if (chatGrant && t.meta.chatId !== undefined && t.access !== undefined) {
      const now = this.opts.chatAccess?.(provider.id, t.meta.chatId);
      if (now !== undefined && accessKeyOf(now) !== t.accessKey && accessNarrowed(t.access, now.access, t.accessBlocked ?? [], now.blocked)) {
        const started = t.session;
        delete t.session;
        await started.close();
        lease?.release();
        if (reopens > 0) return this.openSession(t, reopens - 1);
        const message = "the chat's access kept changing while its assistant was starting: send the message again";
        this.put(t, `error:${randomUUID()}`, { case: "error", value: { message } });
        this.endTurn(t, TurnState.FAILED, 0);
        throw new AgentError(ErrorCode.PROVIDER_UNAVAILABLE, message, { reason: ErrorReason.AI_START_FAILED, subject: provider.id });
      }
    }
    void this.consume(t, t.session, account.id).finally(() => lease?.release());
    await this.flushOutbox(t);
  }

  private async flushOutbox(t: Thread): Promise<void> {
    const s = t.session;
    if (!s) return;
    const beside = this.provider(t.meta.provider).capabilities.sessionNotes === true;
    while (t.outbox.length) {
      const next = t.outbox.shift();
      if (next === undefined) continue;
      const note = next.advisor ? this.sessionNote(t, next.advisor) : undefined;
      if (beside || !note) {
        await s.send(next.text, next.images, note);
        continue;
      }
      // Below the text: taken now, and the AI has it once the session took the message.
      await s.send(withNote(next.text, note.take()), next.images);
      note.delivered();
    }
  }

  /**
   * An Advisor thread's resumed session ended before it said anything: its
   * old conversation is dropped and the running question goes to a new
   * session, so the thread never fails for it.
   */
  private async freshAdvisorSession(t: Thread): Promise<void> {
    const s = t.session;
    delete t.session;
    void s?.close().catch(() => undefined);
    const seg = t.meta.segments.at(-1);
    this.opts.log?.(`advisor ${t.meta.id.slice(0, 8)}: resume failed, new session`);
    if (seg) delete seg.sessionId;
    delete t.meta.history;
    delete t.advisorNote;
    this.saveMeta(t);
    const prompt = t.asking?.prompt;
    if (!t.running || prompt === undefined) return;
    t.outbox = [this.noted(t, { text: prompt }, false)];
    try {
      await this.openSession(t);
    } catch {
      // openSession ended the turn with an error item
    }
  }

  /** The open, idle session to close to make room: Advisor's threads' first, then the one used longest ago. `advisorOnly`: Advisor's threads' only. */
  private idleVictim(except: Thread, advisorOnly = false): Thread | undefined {
    const advisor = (x: Thread) => (x.meta.kind === "advisor" ? 0 : 1);
    return [...this.threads.values()]
      .filter((x) => x !== except && x.session && !x.running && x.pending.size === 0 && (!advisorOnly || x.meta.kind === "advisor"))
      .sort((a, b) => advisor(a) - advisor(b) || a.lastActive - b.lastActive)[0];
  }

  private async park(t: Thread): Promise<void> {
    const s = t.session;
    if (!s) return;
    delete t.session;
    this.cancelPending(t);
    this.stopAdvisor(t);
    await s.close();
    t.meta.closedAt = this.now();
    this.saveMeta(t);
    void this.dequeue();
  }

  private async parkIdle(): Promise<void> {
    const cutoff = this.now() - this.idleMs;
    for (const t of this.threads.values()) {
      if (t.session && !t.running && t.pending.size === 0 && t.lastActive < cutoff) {
        await this.park(t);
        this.touch(t);
      }
    }
  }

  private async dequeue(): Promise<void> {
    const next = [...this.threads.values()].filter((t) => t.queued).sort((a, b) => a.lastActive - b.lastActive)[0];
    if (!next) return;
    try {
      await this.ensureSession(next);
    } catch {
      // still no room
    }
  }

  /** Events of one session; usage and account it reports belong to the account it opened with. */
  private async consume(t: Thread, session: ProviderSession, accountId: string): Promise<void> {
    for await (const e of session.events) {
      // A deleted thread hears nothing more from the session it had.
      if (t.deleted) return;
      this.handle(t, e, accountId);
    }
    if (t.deleted) return;
    if (t.session === session) {
      delete t.session;
      if (t.running) this.endTurn(t, TurnState.FAILED, 0);
      this.cancelPending(t);
      this.touch(t);
    }
  }

  private handle(t: Thread, e: ProviderEvent, accountId: string): void {
    if (t.resuming && !t.resuming.heard) {
      // An Advisor thread's resume that fails before anything else comes is not the question's failure.
      if (e.type === "error") {
        t.resuming.failed = true;
        return;
      }
      if (e.type === "turn-end" && e.state !== "completed") {
        delete t.resuming;
        void this.freshAdvisorSession(t);
        return;
      }
      t.resuming.heard = true;
      if (t.resuming.failed) this.put(t, `error:${randomUUID()}`, { case: "error", value: { message: "the AI reported an error" } });
    }
    t.lastActive = this.now();
    switch (e.type) {
      case "session": {
        const seg = t.meta.segments.at(-1);
        if (seg && seg.sessionId !== e.sessionId) {
          seg.sessionId = e.sessionId;
          this.saveMeta(t);
        }
        if (seg) this.opts.onSessionId?.(seg.provider, e.sessionId);
        return;
      }
      case "text-delta": {
        if (t.activity) {
          const phase = e.role === "assistant" ? "writing" : "thinking";
          if (t.activity.phase !== phase) {
            t.activity.phase = phase;
            this.markActivity(t);
          }
        }
        const id = this.textItem(t, e.blockId, e.role);
        const item = t.journal.get(id);
        if (item?.body.case === "text") item.body.value.text += e.text;
        t.dirtyText.add(id);
        t.flushTimer ??= setTimeout(() => this.flushText(t), TEXT_FLUSH_MS);
        return;
      }
      case "text": {
        const id = this.textItem(t, e.blockId, e.role);
        t.dirtyText.delete(id);
        this.update(t, id, (b) => {
          if (b.case === "text") {
            b.value.text = e.text;
            b.value.partial = false;
          }
        });
        return;
      }
      case "tool-start":
      case "tool-end":
      case "diff":
      case "todo": {
        const entry = historyItem(e, t.meta.dir, this.opts.isSensitive);
        this.put(t, entry.id, entry.body);
        if (e.type === "tool-start" || e.type === "tool-end") {
          this.trackAdvisor(t, e);
          this.watchMacStall(t, e);
        }
        return;
      }
      case "subagent": {
        const id = `sub:${e.toolId}`;
        const prev = t.journal.get(id);
        const description = e.description || (prev?.body.case === "subagent" ? prev.body.value.description : "");
        this.put(t, id, { case: "subagent", value: { toolId: e.toolId, description, done: e.done } });
        return;
      }
      case "status":
        this.put(t, `status:${randomUUID()}`, { case: "status", value: { text: e.text } });
        return;
      case "info": {
        const { type: _type, rateLimits, account, ...rest } = e;
        // The first mode a session reports, with no device pick, is the machine's own.
        if (rest.permissionMode && t.modeUnseen) {
          t.modeUnseen = false;
          if (!t.meta.permissionMode) t.meta.machineMode = rest.permissionMode;
        }
        Object.assign(t.info, rest);
        this.saveMeta(t);
        if (rest.commands?.length) this.lastCommands.set(t.meta.provider, rest.commands);
        if (rateLimits || rest.commands?.length) this.saveState();
        if (rateLimits || account) {
          const key = accountKey(t.meta.provider, accountId);
          const prev = this.accounts.get(key);
          this.accounts.set(key, { ...prev, ...(rateLimits ? { rateLimits } : {}), ...(account ? { account } : {}) });
          this.saveState();
          if (rateLimits) this.opts.onAccountUsage?.(t.meta.provider, accountId, rateLimits);
          this.notifyAccount(t.meta.provider, accountId);
        } else {
          for (const fn of this.infoListeners) fn(t.meta.id);
        }
        return;
      }
      case "usage":
        t.usage = { tokens: e.contextTokens, window: e.contextWindow };
        return;
      case "output-tokens": {
        const a = t.activity;
        if (!a) return;
        const before = a.tokens.get(e.messageId);
        if (before !== undefined && before >= e.tokens) return;
        a.tokens.set(e.messageId, e.tokens);
        this.markActivity(t);
        return;
      }
      case "compaction":
        this.put(t, `compact:${randomUUID()}`, { case: "compaction", value: { tokensBefore: BigInt(e.tokensBefore) } });
        return;
      case "turn-end":
        this.flushText(t);
        this.endTurn(
          t,
          e.state === "completed" ? TurnState.COMPLETED : e.state === "interrupted" ? TurnState.INTERRUPTED : TurnState.FAILED,
          e.durationMs,
          e.stats,
        );
        return;
      case "error":
        this.put(t, `error:${randomUUID()}`, { case: "error", value: { message: e.message } });
        return;
      case "session-rules": {
        const rules = [...(t.meta.sessionRules ?? [])];
        for (const rule of e.rules) if (!rules.includes(rule)) rules.push(rule);
        t.meta.sessionRules = rules.slice(-SESSION_RULES_MAX);
        this.saveMeta(t);
        return;
      }
      case "limit-reached":
        if (t.limitSeen) return;
        t.limitSeen = true;
        void this.suggest(t, accountId);
        return;
    }
  }

  /** The session's account ran out: offer another one of the same AI with room (a hint for devices, never a switch). */
  private async suggest(t: Thread, accountId: string): Promise<void> {
    let suggestion: AccountSuggestion | undefined;
    try {
      suggestion = await this.opts.suggestAccount?.(t.meta.provider, accountId);
    } catch {
      return;
    }
    // Already moved on (or the machine moved there): nothing to offer.
    if (!suggestion || this.accountOf(t) !== accountId || this.machineAccount(t.meta.provider) === suggestion.id) return;
    t.suggestion = suggestion;
    for (const fn of this.infoListeners) fn(t.meta.id);
  }

  private textItem(t: Thread, blockId: string, role: "assistant" | "thinking"): string {
    let id = t.textItems.get(blockId);
    if (!id) {
      id = `text:${blockId}`;
      t.textItems.set(blockId, id);
      this.put(t, id, { case: "text", value: { role: role === "assistant" ? Role.ASSISTANT : Role.THINKING, text: "", partial: true } });
    }
    return id;
  }

  private flushText(t: Thread): void {
    if (t.flushTimer) clearTimeout(t.flushTimer);
    delete t.flushTimer;
    for (const id of t.dirtyText) this.update(t, id, () => undefined);
    t.dirtyText.clear();
  }

  /**
   * A tool call naming a folder macOS protects that tunelo may not enter yet
   * may wait on a macOS prompt nobody at the machine answers, and with it the
   * whole turn. Once such a call has run MAC_STALL_MS (while no card waits for
   * the user), the turn stops with an error item naming the folder, so the
   * user's next message reaches the AI; the device offers asking macOS for
   * the folder. Works the same for every AI: it only reads tool events.
   */
  private watchMacStall(t: Thread, e: Extract<ProviderEvent, { type: "tool-start" | "tool-end" }>): void {
    const gate = this.opts.macFolders;
    if (!gate) return;
    if (e.type === "tool-end") {
      const watched = t.macStalls?.get(e.toolId);
      if (watched) clearTimeout(watched.timer);
      t.macStalls?.delete(e.toolId);
      return;
    }
    const text = `${e.summary} ${e.input}`;
    const folder = gate.ungrantedIn(text, t.meta.dir);
    if (folder === undefined) return;
    const stalls = (t.macStalls ??= new Map());
    const arm = (): ReturnType<typeof setTimeout> => {
      const timer = setTimeout(() => {
        if (!stalls.has(e.toolId)) return;
        // A card still waits for the user (this call's own approval among them): not stuck on macOS.
        if (t.pending.size > 0) {
          stalls.set(e.toolId, { folder, timer: arm() });
          return;
        }
        // Allowed meanwhile (from a device): the call goes on.
        if (!t.running || gate.ungrantedIn(text, t.meta.dir) === undefined) {
          stalls.delete(e.toolId);
          return;
        }
        this.stopMacStall(t, folder);
      }, MAC_STALL_MS);
      timer.unref?.();
      return timer;
    };
    const previous = stalls.get(e.toolId);
    if (previous) clearTimeout(previous.timer);
    stalls.set(e.toolId, { folder, timer: arm() });
  }

  private stopMacStall(t: Thread, folder: string): void {
    this.clearMacStalls(t);
    this.opts.log?.(`thread ${t.meta.id}: a tool call waited ${MAC_STALL_MS / 1000} s in ${folder}; stopping the turn`);
    this.put(t, `error:${randomUUID()}`, {
      case: "error",
      value: {
        message: `A tool call waited more than ${MAC_STALL_MS / 1000} s in ${folder}, a folder macOS protects that tunelo may not enter yet (macOS may be asking on the Mac's screen). tunelo stopped the turn so the session goes on.`,
        macFolder: folder,
      },
    });
    void this.interrupt(t.meta.id).catch((err: unknown) => this.opts.log?.(`thread ${t.meta.id}: could not stop the turn: ${(err as Error).message}`));
  }

  /**
   * tunelo's access to a protected folder changed: macOS let it into one, or
   * the user took one back. The AI's processes were started in a sandbox set
   * for the access before (safety/mac-sandbox.ts), so each session restarts:
   * an idle one now, a busy one once its turn ends. The next message resumes
   * the same conversation in a process with the new access.
   */
  macAccessChanged(): void {
    for (const t of this.threads.values()) {
      if (!t.session) continue;
      if (t.running || t.pending.size > 0) t.reopenAfterTurn = true;
      else void this.park(t).catch((err: unknown) => this.opts.log?.(`thread ${t.meta.id}: could not restart the session: ${(err as Error).message}`));
    }
  }

  private clearMacStalls(t: Thread): void {
    for (const watched of t.macStalls?.values() ?? []) clearTimeout(watched.timer);
    t.macStalls?.clear();
  }

  private endTurn(t: Thread, ended: TurnState, durationMs: number, stats?: TurnStats): void {
    this.clearMacStalls(t);
    if (t.reopenAfterTurn) {
      delete t.reopenAfterTurn;
      // After this turn's own bookkeeping: the session closes once the turn has ended.
      setTimeout(() => void this.park(t).catch((err: unknown) => this.opts.log?.(`thread ${t.meta.id}: could not restart the session: ${(err as Error).message}`)), 0);
    }
    // An Advisor thread's turn stopped for running too long failed, whatever its AI says.
    const state = t.timedOut !== undefined && t.timedOut === t.turnItem ? TurnState.FAILED : ended;
    this.stopAdvisor(t);
    this.closeAdvisorCalls(t);
    const missed = this.advisorMissed(t, state);
    // A mixed turn may end more than once (one end per message): it stays until a turn starts on an idle session.
    if (!t.advisorTurn?.mixed) delete t.advisorTurn;
    delete t.advisorStopped;
    if (t.turnItem) {
      const usage = t.usage;
      const share = stats ? this.turnShare(t, stats) : undefined;
      this.update(t, t.turnItem, (b) => {
        if (b.case === "turn") {
          b.value.state = state;
          if (missed) b.value.advisorMissed = true;
          b.value.durationMs = BigInt(Math.max(0, durationMs));
          if (usage) {
            b.value.contextTokens = BigInt(usage.tokens);
            b.value.contextWindow = BigInt(usage.window);
          }
          if (stats && share) {
            b.value.model = stats.model;
            b.value.inputTokens = BigInt(Math.round(stats.inputTokens));
            b.value.outputTokens = BigInt(Math.round(stats.outputTokens));
            b.value.cacheReadTokens = BigInt(Math.round(stats.cacheReadTokens));
            b.value.cacheWriteTokens = BigInt(Math.round(stats.cacheWriteTokens));
            b.value.numTurns = Math.round(stats.numTurns);
            b.value.durationApiMs = BigInt(Math.round(share.apiMs));
            b.value.costUsdEstimate = share.costUsd;
          }
        }
      });
    }
    t.running = false;
    delete t.turnItem;
    delete t.runningTool;
    this.endActivity(t);
    this.markHistory(t);
    // A turn that went through: the account has room again.
    if (state === TurnState.COMPLETED && t.suggestion && !t.limitSeen) {
      delete t.suggestion;
      for (const fn of this.infoListeners) fn(t.meta.id);
    }
    this.touch(t);
    this.gitReads.delete(t.meta.id);
    for (const fn of this.turnEndListeners) fn(t.meta.id);
    if (t.meta.kind === "advisor") this.questionEnded(t, state);
    void this.dequeue();
    // The machine switched account during the turn: move now.
    void this.follow(t);
  }

  /**
   * The turn's API time and cost from the session's running totals: what
   * they grew by since the last turn of the same session. Totals that went
   * down started over (a new process that did not carry them): all of them
   * belong to this turn.
   */
  private turnShare(t: Thread, stats: TurnStats): { apiMs: number; costUsd: number } {
    const sessionId = t.meta.segments.at(-1)?.sessionId ?? "";
    const prev = sessionId !== "" && t.meta.turnTotals?.sessionId === sessionId ? t.meta.turnTotals : undefined;
    const grew = (total: number, before: number | undefined) => (before !== undefined && total >= before ? total - before : total);
    const share = { apiMs: grew(stats.apiMsTotal, prev?.apiMs), costUsd: grew(stats.costUsdTotal, prev?.costUsd) };
    if (sessionId !== "") t.meta.turnTotals = { sessionId, apiMs: stats.apiMsTotal, costUsd: stats.costUsdTotal };
    return share;
  }

  // --- prompts -------------------------------------------------------------

  private ask(t: Thread, req: ApprovalRequest | QuestionRequest, signal: AbortSignal): Promise<ApprovalAnswer | QuestionAnswer> {
    const itemId = `ask:${req.toolId || randomUUID()}`;
    if (req.kind === "approval") {
      // The core checks too, so an adapter that misses a path cannot unlock "allow for the session".
      req = { ...req, sensitive: req.sensitive || mentionsSensitive(`${req.summary} ${req.input}`, this.opts.isSensitive, { cwd: t.meta.dir }) };
      this.put(t, itemId, {
        case: "approval",
        value: {
          toolId: req.toolId,
          kind: KIND[req.toolKind],
          name: req.name,
          summary: req.summary,
          input: req.input,
          sensitive: req.sensitive,
          reason: req.reason ?? "",
          state: PromptState.PENDING,
          macFolder: req.macFolder ?? "",
          ...(req.write ? { write: req.write } : {}),
        },
      });
    } else {
      this.put(t, itemId, {
        case: "question",
        value: {
          questions: req.questions.map((q) => ({ question: q.question, header: q.header, options: q.options, multiSelect: q.multiSelect })),
          state: PromptState.PENDING,
        },
      });
    }
    return new Promise((resolveAnswer) => {
      const deny = req.kind === "approval" ? ({ decision: "deny" } as const) : ({ cancelled: true } as const);
      // A sensitive card, or one that asks macOS for a protected folder, is never allowed for the session.
      t.pending.set(itemId, { itemId, kind: req.kind, sensitive: req.kind === "approval" && (req.sensitive || Boolean(req.macFolder)), resolve: resolveAnswer });
      this.markActivity(t);
      signal.addEventListener("abort", () => {
        if (!t.pending.has(itemId)) return;
        t.pending.delete(itemId);
        this.update(t, itemId, (b) => {
          if (b.case === "approval" || b.case === "question") b.value.state = PromptState.CANCELLED;
        });
        resolveAnswer(deny);
        this.touch(t);
      });
      const summary = this.touch(t);
      this.opts.onNeedsInput?.(summary);
    });
  }

  private cancelPending(t: Thread): void {
    for (const p of t.pending.values()) {
      this.update(t, p.itemId, (b) => {
        if (b.case === "approval" || b.case === "question") b.value.state = PromptState.CANCELLED;
      });
      p.resolve(p.kind === "approval" ? { decision: "deny" } : { cancelled: true });
    }
    t.pending.clear();
  }

  /**
   * The service stops: prompts waiting for the user expire (not cancelled:
   * nobody declined them), and questions are kept to be asked again.
   */
  private expirePending(t: Thread): void {
    const again = [...t.reasks.keys()];
    for (const p of t.pending.values()) {
      if (p.kind === "question") again.push(p.itemId);
      p.resolve(p.kind === "approval" ? { decision: "deny" } : { cancelled: true });
    }
    for (const id of [...t.pending.keys(), ...t.reasks.keys()]) {
      this.update(t, id, (b) => {
        if (b.case === "approval" || b.case === "question") b.value.state = PromptState.EXPIRED;
      });
    }
    t.pending.clear();
    t.reasks.clear();
    if (again.length === 0 || t.deleted) return;
    t.meta.reask = again;
    this.saveMeta(t);
  }

  /** A question the AI asked before the service restarted, as a new card the user can answer. */
  private reaskQuestion(t: Thread, questions: Question[]): void {
    if (questions.length === 0) return;
    const itemId = `ask:again:${randomUUID()}`;
    t.reasks.set(itemId, questions);
    this.put(t, itemId, { case: "question", value: { questions, state: PromptState.PENDING } });
  }

  /** The answer to a question asked again: the AI gets it as a message, in a turn of its own. */
  private answerReask(t: Thread, itemId: string, questions: Question[], expectedRevision: number, answers: Answers | undefined): void {
    const item = t.journal.get(itemId);
    if (!item || item.revision !== expectedRevision) {
      throw new AgentError(ErrorCode.STALE, "this prompt changed or was answered", { reason: ErrorReason.PROMPT_STALE });
    }
    t.reasks.delete(itemId);
    this.update(t, itemId, (b) => {
      if (b.case === "question") {
        b.value.state = PromptState.ANSWERED;
        if (answers) b.value.answers = answers;
      }
    });
    const values = (answers?.answers ?? []).map((a) => a.values);
    const lines = questions.map((q, i) => `- ${q.question}: ${(values[i] ?? []).join(", ") || "(no answer)"}`);
    const text = [
      "The machine running this session restarted while your question waited for the user, so your call to ask it was cancelled. The user answered it afterwards:",
      ...lines,
      "Go on from there.",
    ].join("\n");
    this.touch(t);
    void this.startTurn(t, { text }).catch(() => undefined);
  }

  /** The user stopped the thread: questions asked again are dropped too. */
  private cancelReasks(t: Thread): void {
    for (const id of t.reasks.keys()) {
      this.update(t, id, (b) => {
        if (b.case === "question") b.value.state = PromptState.CANCELLED;
      });
    }
    if (t.reasks.size === 0) return;
    t.reasks.clear();
    this.touch(t);
  }

  // --- helpers -------------------------------------------------------------

  private newThread(meta: ThreadMeta, journal: Journal): Thread {
    return {
      meta,
      journal,
      queued: false,
      outbox: [],
      running: false,
      turnCount: 0,
      lastActive: meta.updatedAt,
      pending: new Map(),
      textItems: new Map(),
      dirtyText: new Set(),
      clientMsgIds: new Set(),
      modeUnseen: false,
      limitSeen: false,
      preview: "",
      info: (meta.info ??= {}),
      reasks: new Map(),
      ...(meta.kind === "advisor"
        ? { questions: new AdvisorQueue((meta.advisorQueue ?? []).map((q) => ({ ...q, attachments: q.attachments ?? [], prompt: this.questionPrompt(meta.dir, q.question, q.attachments ?? [], q.tone ?? "") }))) }
        : {}),
    };
  }

  private thread(id: string): Thread {
    const t = this.threads.get(id);
    if (!t) throw new AgentError(ErrorCode.NOT_FOUND, "no such thread", { reason: ErrorReason.THREAD_NOT_FOUND });
    return t;
  }

  /** The AI a request names: none named, or one the machine does not know, is refused. */
  private namedProvider(id: string): AgentProvider {
    if (id === "") throw new AgentError(ErrorCode.INVALID, "no AI named", { reason: ErrorReason.PROVIDER_REQUIRED });
    return this.provider(id);
  }

  private provider(id: string): AgentProvider {
    const p = this.opts.providers.find((x) => x.id === id);
    if (!p) throw new AgentError(ErrorCode.PROVIDER_UNAVAILABLE, `unknown AI "${id}"`, { reason: ErrorReason.UNKNOWN_AI, subject: id });
    return p;
  }

  private put(t: Thread, id: string, body: ItemBody): Item {
    const item = t.journal.put(id, body, { provider: t.meta.provider, model: t.meta.model, now: this.now() });
    for (const fn of this.listeners) fn(t.meta.id, [item]);
    this.notePreview(t, item);
    return item;
  }

  private update(t: Thread, id: string, change: (b: Item["body"]) => void): void {
    const item = t.journal.update(id, change);
    if (!item) return;
    for (const fn of this.listeners) fn(t.meta.id, [item]);
    this.notePreview(t, item);
  }

  /**
   * Keeps the thread's preview line and running tool. Devices hear of it with
   * the thread list event when a tool starts or ends and when a text is
   * complete (not on every streamed piece); the turn's end tells the rest.
   */
  private notePreview(t: Thread, item: Item): void {
    const b = item.body;
    if (b.case === "text") {
      const line = previewOf(item);
      if (line !== undefined) t.preview = line;
      if (!b.value.partial && b.value.role === Role.ASSISTANT) this.announce(t);
    } else if (b.case === "toolCall" && t.running) {
      t.runningTool = { toolId: b.value.toolId, name: b.value.name };
      this.announce(t);
      this.markActivity(t);
    } else if (b.case === "toolResult" && t.runningTool?.toolId === b.value.toolId) {
      delete t.runningTool;
      // The AI reads the result next.
      if (t.activity) t.activity.phase = "thinking";
      this.announce(t);
      this.markActivity(t);
    } else if ((b.case === "approval" || b.case === "question") && b.value.state !== PromptState.PENDING) {
      // Waiting for the user ended (answered, cancelled).
      this.markActivity(t);
    }
  }

  /** The thread list event, without counting as activity (no new updated_at). */
  private announce(t: Thread): void {
    const s = this.summary(t);
    for (const fn of this.statusListeners) fn(s);
  }

  private saveMeta(t: Thread): void {
    if (t.deleted) return;
    writeFileSync(join(this.opts.dataDir, "threads", t.meta.id, "meta.json"), JSON.stringify(t.meta), { mode: 0o600 });
  }

  private touch(t: Thread): ThreadSummary {
    t.meta.updatedAt = this.now();
    this.saveMeta(t);
    const s = this.summary(t);
    for (const fn of this.statusListeners) fn(s);
    return s;
  }

  private summary(t: Thread): ThreadSummary {
    const state = t.queued
      ? ThreadState.QUEUED
      : t.pending.size || t.reasks.size || t.outsidePrompts
        ? ThreadState.WAITING
        : t.running
          ? ThreadState.RUNNING
          : ThreadState.IDLE;
    const elsewhere = this.busyElsewhere(t);
    return create(ThreadSummarySchema, {
      id: t.meta.id,
      title: t.meta.title,
      dir: t.meta.dir,
      provider: t.meta.provider,
      model: t.meta.model,
      state,
      pending: t.pending.size + t.reasks.size + (t.outsidePrompts ?? 0),
      updatedAt: BigInt(t.meta.updatedAt),
      open: this.isOpen(t),
      preview: t.preview,
      previewTool: t.running ? (t.runningTool?.name ?? "") : elsewhere ? (t.elsewhere?.tool ?? "") : "",
      archived: Boolean(t.meta.archived),
      busyElsewhere: elsewhere,
      elsewhereActiveAt: elsewhere ? BigInt(t.elsewhere?.since ?? 0) : 0n,
      terminalSession: t.meta.terminal?.session ?? 0,
      backgroundTasks: t.background ?? 0,
      projectConfig: this.threadProjectConfig(t),
      gitRoot: gitRoot(t.meta.dir),
      kind: t.meta.kind === "advisor" ? ThreadKind.ADVISOR : ThreadKind.UNSPECIFIED,
      chatId: chatIdOf(t.meta),
      memoryOff: t.meta.memoryOff === true,
    });
  }

  // --- the folders' project configuration -------------------------------------

  /**
   * Whether the thread's next session loads its folder's project
   * configuration: the level chosen for the folder (off wins over the consent
   * the thread was opened with), else that consent.
   */
  private loadsProject(t: Thread): boolean {
    const chosen = this.projectConfigs.chosen(t.meta.dir);
    return chosen === undefined ? t.meta.projectSettings : chosen === "full";
  }

  /** What the thread runs with: its open session's own, else what the next one opens with. */
  private threadProjectConfig(t: Thread): ProjectConfigLevel {
    const loaded = this.isOpen(t) && t.projectLoaded !== undefined ? t.projectLoaded : this.loadsProject(t);
    return loaded ? ProjectConfigLevel.FULL : ProjectConfigLevel.OFF;
  }

  /** The level that applies in `dir` (its own or a folder's above it). */
  projectConfig(dir: string): ProjectConfigLevel {
    return this.projectConfigs.level(dir) === "full" ? ProjectConfigLevel.FULL : ProjectConfigLevel.OFF;
  }

  /** Called with the folder whenever a device sets a folder's level. */
  onProjectConfig(fn: (dir: string) => void): () => void {
    this.projectConfigListeners.add(fn);
    return () => this.projectConfigListeners.delete(fn);
  }

  /**
   * Sets a folder's level for every chat session there from now on, logged
   * in the consent log. A sensitive folder is turned on only on the machine
   * (trusting it would trust everything under it). Idle open sessions whose
   * level changes close, to open again (resumed) with the next message; a
   * running one keeps its level until then. Returns the folder as resolved.
   */
  async setProjectConfig(req: { dir: string; level: ProjectConfigLevel; device: string }): Promise<string> {
    if (req.level !== ProjectConfigLevel.OFF && req.level !== ProjectConfigLevel.FULL) {
      const name = ProjectConfigLevel[req.level] ?? String(req.level);
      throw new AgentError(ErrorCode.INVALID, `project configuration level ${name} is not offered by this machine`, {
        reason: ErrorReason.UNSUPPORTED_REQUEST,
        subject: name,
      });
    }
    const dir = resolve(req.dir);
    if (!req.dir || !existsSync(dir) || !statSync(dir).isDirectory()) {
      throw new AgentError(ErrorCode.INVALID, "folder not found", { reason: ErrorReason.FOLDER_NOT_FOUND, subject: dir });
    }
    const full = req.level === ProjectConfigLevel.FULL;
    if (full && this.opts.isSensitive(dir)) {
      throw new AgentError(ErrorCode.INVALID, `this folder's own AI settings are trusted on the machine only; run there: tunelo trust "${dir}"`, {
        reason: ErrorReason.TRUST_ON_MACHINE,
        subject: dir,
      });
    }
    const before = new Map([...this.threads.values()].map((t) => [t, this.threadProjectConfig(t)]));
    this.projectConfigs.set(dir, full ? "full" : "off");
    this.opts.audit.write({ device: req.device, action: "project_settings", path: dir, detail: full ? "level:full" : "level:off" });
    for (const [t, was] of before) {
      if (t.deleted) continue;
      const idle = t.session !== undefined && !t.running && !t.starting && !t.switching && t.pending.size === 0;
      if (idle && t.projectLoaded !== this.wantsProject(t)) await this.park(t);
      if (this.threadProjectConfig(t) === was) continue;
      this.announce(t);
      // Closed, its last session's commands are the old level's: devices get the folder's commands at the new level
      // now (learned in the background), not after a reload. A running session keeps its own until it opens again.
      if (t.session === undefined && t.info.commands !== undefined) {
        delete t.info.commands;
        this.saveMeta(t);
      }
      for (const fn of this.infoListeners) fn(t.meta.id);
    }
    for (const fn of this.projectConfigListeners) fn(dir);
    return dir;
  }

  // --- the thread's AI in a terminal of the machine ------------------------------

  /**
   * What the terminal process runs to open the thread's session in its AI's
   * own CLI: the program and arguments come from the AI's adapter, the folder
   * and account from the thread and the machine, never from a device. The
   * machine's own idle session of the thread closes first, so only the
   * terminal writes to it. Refused while a turn runs here or elsewhere, and
   * while another process of the AI has the session open even idle.
   */
  async terminalLaunch(threadId: string, opts: TerminalLaunchOptions = {}): Promise<TerminalSpec> {
    const t = this.thread(threadId);
    this.notOnAdvisor(t, "open in a terminal");
    // A terminal runs the AI's own CLI with the machine's own settings: outside the access the owner gave a chat's session.
    if (t.meta.chatId !== undefined && this.opts.chatAccess !== undefined) {
      throw new AgentError(ErrorCode.INVALID, "a chat conversation's session does not open in a terminal", { reason: ErrorReason.UNSUPPORTED_REQUEST, subject: "chat" });
    }
    const provider = this.provider(t.meta.provider);
    if (!provider.terminal) {
      throw new AgentError(ErrorCode.INVALID, `${provider.name} does not open in a terminal`, { reason: ErrorReason.UNSUPPORTED_REQUEST, subject: provider.name });
    }
    // A message from chat taking the thread back from the terminal is a turn about to run.
    if (this.turnHolds(t) || t.takingFromTerminal) throw new AgentError(ErrorCode.INVALID, "the thread is running a turn", { reason: ErrorReason.THREAD_RUNNING });
    // The conversation on screen when the CLI ended never got a transcript: it cannot be opened again, and opening
    // the earlier one in its place unasked would be another session. Said once; the next open shows the earlier one.
    if (t.untranscribedHeld !== undefined) {
      const held = t.untranscribedHeld;
      delete t.untranscribedHeld;
      throw new AgentError(ErrorCode.NOT_FOUND, "the conversation the terminal ended in has nothing written to resume", { reason: ErrorReason.SESSION_NOT_FOUND, subject: held });
    }
    if (this.busyElsewhere(t)) {
      throw new AgentError(ErrorCode.INVALID, "this session seems open elsewhere on the machine", { reason: ErrorReason.SESSION_OPEN_ELSEWHERE, subject: t.meta.dir });
    }
    const dir = t.meta.dir;
    if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new AgentError(ErrorCode.INVALID, "folder not found", { reason: ErrorReason.FOLDER_NOT_FOUND, subject: dir });
    this.assertReady(provider, await provider.detect(this.detectOptions(provider)));
    let account: { id: string; scope?: AccountScopeRef };
    try {
      account = this.opts.sessionAccount?.(provider.id) ?? { id: "" };
    } catch (err) {
      const why = (err as Error).message;
      throw new AgentError(ErrorCode.PROVIDER_UNAVAILABLE, `the ${provider.name} account picked on this machine cannot be used: ${why}`.slice(0, 500), {
        reason: ErrorReason.ACCOUNT_UNUSABLE,
        subject: why.slice(0, 300),
      });
    }
    await this.park(t);
    const seg = t.meta.segments.at(-1);
    if (seg?.sessionId) await this.refuseOpenInOtherProcess(t, provider.history, seg.sessionId);
    if (t.session || this.turnHolds(t)) throw new AgentError(ErrorCode.INVALID, "the thread is running a turn", { reason: ErrorReason.THREAD_RUNNING });
    // From here until the terminal runs the CLI (terminalStarted) or gives up (terminalAbandoned), chat sends nothing.
    t.launching = true;
    // A launch that never reported back gives way to this one.
    this.releaseLease(t, "launchLease");
    const lease = this.terminalAdvisorLease(t, provider, opts.httpTicket === true);
    let command: Awaited<ReturnType<TerminalRunner["command"]>>;
    try {
      command = await provider.terminal.command({
        dir,
        ...(seg?.sessionId ? { resumeId: seg.sessionId } : {}),
        ...(account.scope ? { account: account.scope } : {}),
        ...(t.meta.model ? { model: t.meta.model } : {}),
        ...(t.meta.effort ? { effort: t.meta.effort } : {}),
        ...(t.meta.permissionMode ? { permissionMode: t.meta.permissionMode } : {}),
        ...(lease ? { advisor: lease.advisor } : {}),
      });
    } catch (err) {
      lease?.lease.release();
      delete t.launching;
      throw err;
    }
    if (!command) {
      lease?.lease.release();
      delete t.launching;
      throw new AgentError(ErrorCode.PROVIDER_UNAVAILABLE, `${provider.name} is not installed`, { reason: ErrorReason.AI_NOT_INSTALLED, subject: provider.name });
    }
    if (account.id) t.meta.accountId = account.id;
    else delete t.meta.accountId;
    // The CLI starts the new session with this id: the thread holds it from now on.
    if (seg && !seg.sessionId && command.sessionId) {
      seg.sessionId = command.sessionId;
      this.pendingTerminalSession.set(t.meta.id, command.sessionId);
    }
    if (seg?.sessionId) this.opts.onSessionId?.(seg.provider, seg.sessionId);
    if (lease) {
      t.launchLease = {
        lease: lease.lease,
        ticketHash: ticketHash(lease.lease.ticket),
        ...(command.advisorTool ? { tool: command.advisorTool } : {}),
        ...(seg?.sessionId ? { session: seg.sessionId } : {}),
      };
    }
    this.saveMeta(t);
    return { shell: command.file, args: command.args, cwd: dir, env: command.env };
  }

  /**
   * A ticket of tunelo's MCP (advisor_weigh only) for the thread's CLI in a
   * terminal, with what its adapter needs: only for an AI whose CLI takes
   * Advisor, on a machine that runs its sessions with tunelo's MCP and keeps
   * a key for Advisor (a key set later counts from the next terminal; without
   * one the CLI opens exactly as it did before Advisor). The ticket is issued
   * whether or not automatic Advisor is on now, so turning it on works from
   * the next message without opening the CLI again.
   */
  private terminalAdvisorLease(t: Thread, provider: AgentProvider, httpTicket: boolean): { lease: SessionMcpLease; advisor: NonNullable<TerminalLaunch["advisor"]> } | undefined {
    if (provider.capabilities.terminalAdvisor !== true || !this.sessionMcpEnabled() || this.opts.advisorKeySet?.() !== true) return undefined;
    const noteCommand = advisorNoteCommand(t.meta.id);
    const stopCommand = advisorStopCommand(t.meta.id);
    if (!noteCommand || !stopCommand) return undefined;
    const lease = this.opts.sessionMcp?.(t.meta.id, "advisor-weigh");
    if (!lease) return undefined;
    return { lease, advisor: { ticket: lease.ticket, configDir: lease.configDir, ...(lease.url && httpTicket ? { url: lease.url } : {}), noteCommand, stopCommand } };
  }

  /**
   * The thread's CLI kept running in the terminal process while the service
   * restarted: its ticket (meta.terminal.advisor) is taken back, so its
   * advisor_weigh calls and Advisor hooks go on. Ended like any other once
   * that terminal ends (terminalAlive, terminalEnded).
   */
  private restoreTerminalLease(t: Thread): void {
    const at = t.meta.terminal?.advisor;
    if (!at) return;
    const lease = this.opts.restoreTerminalMcp?.(t.meta.id, at.ticketHash);
    if (lease) t.terminalLease = { lease, ticketHash: at.ticketHash, ...(at.tool ? { tool: at.tool } : {}) };
  }

  /** Ends a ticket of the thread's CLI in a terminal (running, or being started), if any. */
  private releaseLease(t: Thread, which: "terminalLease" | "launchLease"): void {
    const at = t[which];
    if (which === "terminalLease") delete t.terminalLease;
    else delete t.launchLease;
    at?.lease.release();
  }

  /**
   * Advisor's note for a message typed into the thread's CLI in a terminal
   * (its UserPromptSubmit hook, `tunelo advisor note`): as a chat message
   * would carry it (advisorNote: the whole text first, then a reminder; one
   * line once it is turned off; nothing for a "/" command, nor for the
   * CLI's "!" shell or "#" memory input, which the model may never get).
   * Only while the terminal holds the thread with the ticket this service
   * issued. `session`: the CLI's conversation the message goes to; another
   * one than before (/clear, /resume) has heard nothing, so it gets the whole
   * text again. Where the session stands changes as the note is handed out:
   * the hook gives no word that the AI got it.
   */
  terminalNote(threadId: string, prompt: string, session?: string): string | undefined {
    const t = this.threads.get(threadId);
    const at = t?.terminalLease;
    if (!t || !at || t.deleted || t.meta.kind === "advisor" || !t.meta.terminal) return undefined;
    if (session !== undefined && session !== at.session) {
      at.session = session;
      t.advisorNote = "none";
    }
    const typed = prompt.trimStart();
    // A "/" command, "!" shell or "#" memory input carries no note: no turn of it is held to asking Advisor.
    if (/^[!#/]/.test(typed)) delete at.turn;
    else at.turn = { onAllAlong: this.autoAdvisor(t), askedNext: false, held: false };
    if (/^[!#]/.test(typed)) return undefined;
    const { note, state } = advisorNote(prompt, this.autoAdvisor(t), t.advisorNote ?? "none", at.tool);
    t.advisorNote = state;
    return note;
  }

  /** advisor_weigh was called for the thread (AdvisorHooks.asked): a CLI turn in a terminal that asked for next steps is no longer owed. */
  advisorAsked(threadId: string, kind: string): void {
    const turn = this.threads.get(threadId)?.terminalLease?.turn;
    if (turn && (kind === "next_steps" || kind === "")) turn.askedNext = true;
  }

  /**
   * The CLI's turn in a terminal is about to end (its Stop hook,
   * `tunelo advisor stop`): the reminder to hand it back with when automatic
   * Advisor was on since the message and it never asked for next steps, once
   * per turn; undefined to let it end. The turn is closed once it is let go.
   * `active`: the CLI already continues because a Stop hook held it.
   */
  terminalStop(threadId: string, session?: string, active = false): string | undefined {
    const t = this.threads.get(threadId);
    const at = t?.terminalLease;
    const turn = at?.turn;
    if (!t || !at || !turn || t.deleted || t.meta.kind === "advisor" || !t.meta.terminal) return undefined;
    if ((session !== undefined && session !== at.session) || active || turn.held) {
      delete at.turn;
      return undefined;
    }
    const owed = turn.onAllAlong && !turn.askedNext && this.autoAdvisor(t) && (this.opts.advisorKeySet?.() ?? false);
    if (!owed) {
      delete at.turn;
      return undefined;
    }
    turn.held = true;
    return stopReminder(at.tool);
  }

  /**
   * Something the thread waits on that only chat can carry on: a turn here,
   * a message queued or about to go, an approval or question waiting, a
   * question asked again after a restart (answered as a chat message).
   */
  private turnHolds(t: Thread): boolean {
    return t.running || t.queued || t.pending.size > 0 || t.reasks.size > 0 || Boolean(t.starting) || Boolean(t.switching);
  }

  /**
   * Refuses to start the thread's CLI on a session another running process
   * of its AI has open, busy or idle (the owner's own terminal window, say):
   * two processes writing one transcript would each show their own
   * conversation. Not counted: the thread's own CLI from its terminal, which
   * may still be exiting (see ownCli), and the machine's own session closed
   * in the last PARKED_EXIT_MS (here, or when it went idle), given that long
   * to exit. A message that opens the machine's own session meanwhile is a
   * turn, not another window: THREAD_RUNNING. An AI that cannot tell never
   * refuses.
   */
  private async refuseOpenInOtherProcess(t: Thread, history: SessionHistory | undefined, sessionId: string): Promise<void> {
    if (!history?.openInOtherProcess) return;
    const except = this.ownCli(t);
    const grace = t.meta.closedAt === undefined ? 0 : Math.max(0, t.meta.closedAt + PARKED_EXIT_MS - this.now());
    for (let waited = 0; ; waited += PARKED_EXIT_POLL_MS) {
      if (t.session || this.turnHolds(t)) throw new AgentError(ErrorCode.INVALID, "the thread is running a turn", { reason: ErrorReason.THREAD_RUNNING });
      await history.prime?.();
      if (!(await history.openInOtherProcess(sessionId, except))) return;
      if (waited >= grace) {
        throw new AgentError(ErrorCode.INVALID, "another process of the AI on the machine has this session open", { reason: ErrorReason.SESSION_OPEN_ELSEWHERE, subject: t.meta.dir });
      }
      await new Promise((resolve) => setTimeout(resolve, PARKED_EXIT_POLL_MS));
    }
  }

  /**
   * The thread's own CLI as the AI's record of running processes tells it
   * apart (folder and start): the one its terminal runs, or the one its
   * terminal ran until moments ago (it may still be exiting). Undefined when
   * neither.
   */
  private ownCli(t: Thread): { dir: string; startedAt: number } | undefined {
    const last = t.lastTerminal && this.now() - t.lastTerminal.endedAt < OWN_CLI_EXIT_MS ? t.lastTerminal.startedAt : undefined;
    const startedAt = t.meta.terminal?.startedAt ?? last;
    return startedAt === undefined ? undefined : { dir: t.meta.dir, startedAt };
  }

  /**
   * Chat takes the thread back from its CLI in the terminal, as opening the
   * terminal takes it from chat: only while that CLI is idle (no turn, no
   * prompt, quiet), its terminal is hung up and the message waits until no
   * process of the AI has the session open any more. A CLI answering or
   * waiting on a prompt keeps it: TERMINAL_TURN_RUNNING. Messages arriving
   * meanwhile wait for the same hand-over.
   */
  private takeFromTerminal(t: Thread): Promise<void> {
    t.takingFromTerminal ??= (async () => {
      const at = t.meta.terminal;
      if (!at) return;
      const close = this.opts.closeTerminal;
      if (!close) throw new AgentError(ErrorCode.INVALID, "this session runs in a terminal of the machine", { reason: ErrorReason.SESSION_OPEN_ELSEWHERE, subject: t.meta.dir });
      if (!(await this.terminalIdle(t.meta.id, TAKE_FROM_TERMINAL_QUIET_MS))) {
        throw new AgentError(ErrorCode.INVALID, "the session's AI is busy in the machine's terminal", { reason: ErrorReason.TERMINAL_TURN_RUNNING });
      }
      await close(at.session);
      // TerminalService.close reports the end; a closer that did not still lets the thread go here.
      if (t.meta.terminal?.session === at.session) this.endTerminal(t);
      await this.waitTerminalCliGone(t);
      this.forgetUntranscribedSession(t);
    })().finally(() => {
      delete t.takingFromTerminal;
    });
    return t.takingFromTerminal;
  }

  /**
   * The CLI that held the thread's session ended before anything was typed in
   * it, so the session was never written and cannot be resumed: the thread
   * starts a new one with the message from chat.
   */
  private forgetUntranscribedSession(t: Thread): void {
    const seg = t.meta.segments.at(-1);
    const history = this.opts.providers.find((p) => p.id === t.meta.provider)?.history;
    if (!seg?.sessionId || !history || history.end(seg.sessionId) !== undefined) return;
    delete seg.sessionId;
    delete t.untranscribedHeld;
    this.saveMeta(t);
  }

  /** Waits until no process of the AI has the thread's session open (its CLI from the terminal exiting); refuses after TAKE_FROM_TERMINAL_EXIT_MS. */
  private async waitTerminalCliGone(t: Thread): Promise<void> {
    const sessionId = t.meta.segments.at(-1)?.sessionId;
    const history = this.opts.providers.find((p) => p.id === t.meta.provider)?.history;
    if (!sessionId || !history?.openInOtherProcess) return;
    for (let waited = 0; ; waited += PARKED_EXIT_POLL_MS) {
      await history.prime?.();
      if (!(await history.openInOtherProcess(sessionId))) return;
      if (waited >= TAKE_FROM_TERMINAL_EXIT_MS) {
        throw new AgentError(ErrorCode.INVALID, "the session's CLI in the terminal did not exit", { reason: ErrorReason.SESSION_OPEN_ELSEWHERE, subject: t.meta.dir });
      }
      await new Promise((resolve) => setTimeout(resolve, PARKED_EXIT_POLL_MS));
    }
  }

  /** Starting the thread's CLI in a terminal did not go through: chat may write to the thread again. */
  terminalAbandoned(threadId: string): void {
    const t = this.threads.get(threadId);
    if (!t) return;
    delete t.launching;
    this.releaseLease(t, "launchLease");
  }

  /** The terminal session of terminal process `pid` running the thread's AI; undefined when none. */
  terminalSession(threadId: string, pid: number): number | undefined {
    const at = this.threads.get(threadId)?.meta.terminal;
    return at && at.pid === pid ? at.session : undefined;
  }

  /**
   * The thread's AI in the terminal can be closed and opened again resumed
   * without losing anything: its session has a transcript to resume (or none
   * yet, because nothing was typed in it: then there is nothing to lose and
   * its AI's own record of the running CLI says it is idle), its AI
   * says no turn runs and the transcript ends outside a turn (no tool call
   * waiting for its result or a prompt, however old), a running process of
   * the AI still holds that very session (not another one after a /clear),
   * nothing was written to it for `quietMs` and the thread waits on no
   * prompt. False whenever it cannot tell.
   */
  async terminalIdle(threadId: string, quietMs: number): Promise<boolean> {
    const t = this.threads.get(threadId);
    const seg = t?.meta.segments.at(-1);
    const history = t ? this.opts.providers.find((p) => p.id === t.meta.provider)?.history : undefined;
    if (!t || t.deleted || !t.meta.terminal || !seg?.sessionId || !history?.liveness) return false;
    if (t.running || t.queued || t.pending.size > 0 || (t.outsidePrompts ?? 0) > 0) return false;
    try {
      const written = history.end(seg.sessionId) !== undefined;
      await history.prime?.();
      const live = await history.liveness(seg.sessionId);
      // A session nothing was typed in has no transcript: only its running CLI saying it is idle tells it from one it cannot read.
      if (!written && live.untranscribed !== true) return false;
      return live.state === "idle" && live.turnOpen === false && live.held === true && live.since !== undefined && this.now() - live.since >= quietMs;
    } catch {
      return false;
    }
  }

  /**
   * Whether the sessions of terminal process `pid` that no thread owns may
   * end when a newer terminal process replaces it: every program it runs
   * (one per live session, `sessions` of them) is an AI's CLI with nothing
   * written to that AI's sessions in its folder for `quietMs`. `hold` ""
   * when they may, else what keeps them, with `why` for the agent's log. A
   * shell or any program no AI claims ("shell"), an AI's CLI active lately
   * ("cli"), or programs that cannot be read ("unknown") keep them.
   */
  async terminalOrphansQuiet(pid: number, sessions: number, quietMs: number, list: (pid: number) => Promise<ChildProcess[] | undefined>): Promise<OrphanVerdict> {
    const programs = await list(pid);
    if (programs === undefined) return { hold: "unknown", why: "the terminal's programs cannot be read on this machine" };
    if (programs.length !== sessions) return { hold: "unknown", why: `the terminal runs ${programs.length} program(s) for ${sessions} session(s)` };
    const histories = this.opts.providers.flatMap((p) => (p.history?.terminalCliQuiet ? [p.history] : []));
    for (const program of programs) {
      let quiet: boolean | undefined;
      for (const history of histories) {
        await history.prime?.();
        quiet = history.terminalCliQuiet?.(program, quietMs);
        if (quiet !== undefined) break;
      }
      if (quiet === undefined) return { hold: "shell", why: `a session no thread owns runs ${program.command.split("/").pop() ?? "a program"}, not an AI's CLI` };
      if (!quiet) return { hold: "cli", why: `an AI's CLI no thread owns was active in ${program.cwd || "an unknown folder"} within ${Math.round(quietMs / 60_000)} min` };
    }
    return { hold: "", why: "" };
  }

  /** The thread whose AI runs in `session` of terminal process `pid`; "" when none. */
  terminalThread(session: number, pid: number): string {
    for (const t of this.threads.values()) if (t.meta.terminal?.session === session && t.meta.terminal.pid === pid) return t.meta.id;
    return "";
  }

  /** The thread's AI now runs in `session` of terminal process `pid`. */
  terminalStarted(threadId: string, session: number, pid: number): void {
    const t = this.threads.get(threadId);
    if (!t || t.deleted) return;
    const newSession = this.pendingTerminalSession.get(threadId);
    this.pendingTerminalSession.delete(threadId);
    delete t.launching;
    delete t.lastTerminal;
    delete t.untranscribedHeld;
    // The CLI that ran before in another terminal process (replaced) is gone: its ticket ends; this one's holds.
    this.releaseLease(t, "terminalLease");
    if (t.launchLease) t.terminalLease = t.launchLease;
    delete t.launchLease;
    const lease = t.terminalLease;
    t.meta.terminal = {
      session,
      pid,
      startedAt: this.now(),
      ...(newSession ? { newSession } : {}),
      ...(lease ? { advisor: { ticketHash: lease.ticketHash, ...(lease.tool ? { tool: lease.tool } : {}) } } : {}),
    };
    this.saveMeta(t);
    this.announce(t);
  }

  /**
   * Before the terminal process is replaced and the thread's CLI opens again
   * resumed: the thread takes the session that CLI holds now (see
   * followTerminal), so it opens in the conversation that was on screen.
   * True when the thread changed session. Never fails.
   */
  terminalFollow(threadId: string): boolean {
    const t = this.threads.get(threadId);
    if (!t?.meta.terminal || t.deleted || !this.followTerminal(t)) return false;
    try {
      this.syncHistory(t);
    } catch {
      // read again on the next look
    }
    this.announce(t);
    return true;
  }

  /**
   * The CLI in the thread's terminal may have gone on in another session
   * than the one the thread holds (Claude: /resume to another conversation,
   * /clear for a new one), as the AI's record of its running processes tells
   * (matched by folder and start time, or by still holding the thread's
   * session; nothing when no single process matches). Once that session has
   * a transcript the thread takes it: in place of a launch session that never
   * got one, else as a new segment. True when the thread changed session.
   * Never fails.
   */
  private followTerminal(t: Thread, exitSession?: string): boolean {
    const at = t.meta.terminal;
    const seg = t.meta.segments.at(-1);
    const history = this.opts.providers.find((p) => p.id === t.meta.provider)?.history;
    if (!at?.startedAt || !seg || t.deleted || t.running || t.starting || t.switching || !history?.terminalHeldSession) return false;
    let held: string | undefined;
    let before: number | undefined;
    try {
      // The session the CLI printed when it exited is exact; the register of running claudes is gone by then.
      held = exitSession?.toLowerCase() ?? history.terminalHeldSession({ dir: t.meta.dir, startedAt: at.startedAt, ...(seg.sessionId ? { sessionId: seg.sessionId } : {}) })?.toLowerCase();
      // Nothing can be told: what was known stays.
      if (!held) return false;
      if (held === seg.sessionId?.toLowerCase()) {
        delete t.untranscribedHeld;
        return false;
      }
      if (history.end(held) === undefined) {
        t.untranscribedHeld = held;
        return false;
      }
      // A session is one thread's: another thread that already shows it keeps it, so one conversation never has two rows.
      const holder = this.holder(held);
      if (holder && holder !== t) return false;
      before = seg.sessionId ? history.end(seg.sessionId) : undefined;
    } catch {
      return false;
    }
    if (seg.sessionId && before !== undefined) {
      // The conversation left behind keeps its last turn, written moments before the switch.
      try {
        this.syncHistory(t);
      } catch {
        // read again on the next look
      }
      t.meta.segments.push({ provider: seg.provider, model: seg.model, sessionId: held, startedSeq: String(this.lastSeq(t.meta.id) + 1n) });
    } else {
      seg.sessionId = held;
    }
    // Also in place of a launch session that never got a transcript: a conversation gone on in (/resume) starts
    // apart from what an earlier segment showed.
    this.breakConversation(t, held);
    // The session the CLI was started with is not the thread's any more: nothing of it is undone when the terminal ends.
    delete at.newSession;
    this.opts.onSessionId?.(seg.provider, held);
    this.saveMeta(t);
    return true;
  }

  /**
   * The thread's journal moves on to the conversation `sessionId` its CLI
   * went on in: one break item, written before any item of that conversation
   * is read in, so devices tell the two apart by seq and show the new one
   * alone. Nothing earlier is removed. A thread that showed nothing yet needs
   * no break. Its id names the segment it opens: followTerminal moves the
   * thread once per segment, so a break is never written twice, and coming
   * back to a conversation left earlier writes a new one.
   */
  private breakConversation(t: Thread, sessionId: string): void {
    if (!t.journal.since(latestBreakSeq(t.journal)).some(isMessage)) return;
    const { id, body } = conversationBreakItem(t.meta.segments.length - 1, sessionId);
    if (t.journal.get(id)) return;
    const item = t.journal.put(id, body, { provider: t.meta.provider, model: t.meta.model, now: this.now() });
    for (const fn of this.listeners) fn(t.meta.id, [item]);
  }

  /**
   * `session` of terminal process `pid` ended (its AI exited, or it was closed).
   * `exitSession`: the session the CLI said it ended in ("claude --resume <id>"), which the thread opens again.
   */
  terminalEnded(session: number, pid: number, exitSession?: string): void {
    const id = this.terminalThread(session, pid);
    const t = id ? this.threads.get(id) : undefined;
    if (t) this.endTerminal(t, exitSession);
  }

  /** Only these sessions of terminal process `pid` still run: every other thread's terminal ended (a new process, or ends missed). */
  terminalAlive(pid: number, sessions: ReadonlySet<number>): void {
    for (const t of [...this.threads.values()]) {
      const at = t.meta.terminal;
      if (at && (at.pid !== pid || !sessions.has(at.session))) this.endTerminal(t);
    }
  }

  /** The terminal let go of the thread: chat may write again; what the CLI wrote comes in. */
  private endTerminal(t: Thread, exitSession?: string): void {
    // A CLI still running (closed from a device) may have gone on in another session: the thread keeps that one.
    this.followTerminal(t, exitSession);
    if (t.meta.terminal?.startedAt !== undefined) t.lastTerminal = { startedAt: t.meta.terminal.startedAt, endedAt: this.now() };
    const started = t.meta.terminal?.newSession;
    delete t.meta.terminal;
    this.releaseLease(t, "terminalLease");
    t.meta.closedAt = this.now();
    const seg = t.meta.segments.at(-1);
    const history = this.opts.providers.find((p) => p.id === t.meta.provider)?.history;
    // A new session the CLI never wrote to: there is nothing to resume.
    if (seg && started && seg.sessionId === started) {
      let end: number | undefined;
      try {
        end = history?.end(started);
      } catch {
        end = 0;
      }
      if (end === undefined) delete seg.sessionId;
    }
    this.saveMeta(t);
    try {
      this.syncHistory(t);
    } catch {
      // read again on the next look
    }
    this.announce(t);
  }
}

/** What devices see of a thread's activity elsewhere, to tell when it changed. */
function elsewhereKey(s: ThreadSummary): string {
  return `${s.busyElsewhere ? `${s.elsewhereActiveAt}:${s.previewTool}` : ""}|${s.backgroundTasks}`;
}

/** A session's name from a message: its first line, at most 80 characters. */
function firstLine(text: string): string {
  return text.trim().split("\n")[0]?.slice(0, 80) ?? "";
}

/** The title of a chat's AI thread opened without a first message. */
function chatTitle(title: string): string {
  const name = firstLine(title);
  return name === "" ? "AI" : firstLine(`AI · ${name}`);
}

/** The chat id kept in a thread's meta, 0 for none (or one a hand edit broke). */
function chatIdOf(meta: ThreadMeta): bigint {
  if (meta.chatId === undefined || !/^\d+$/.test(meta.chatId)) return 0n;
  return BigInt(meta.chatId);
}

/** The preview line of a user or AI text item; undefined for anything else (thinking, empty text). */
function previewOf(item: Item): string | undefined {
  const b = item.body;
  if (b.case !== "text" || (b.value.role !== Role.USER && b.value.role !== Role.ASSISTANT)) return undefined;
  // A message of files only: their names.
  const line = previewLine(b.value.text) || previewLine(b.value.attachments.map((a) => a.name).join(", "));
  return line === "" ? undefined : line;
}

/** The seq of the journal's latest conversation break (see AgentCore.breakConversation); 0 when it has none. */
function latestBreakSeq(journal: Journal): bigint {
  let seq = 0n;
  for (const item of journal.all()) if (isConversationBreak(item) && item.seq > seq) seq = item.seq;
  return seq;
}

/** A message of the user or the AI (what the chat counts as one), not a thought, a tool or a note. */
function isMessage(item: Item): boolean {
  const b = item.body;
  return b.case === "text" && (b.value.role === Role.USER || b.value.role === Role.ASSISTANT) && (b.value.text !== "" || b.value.attachments.length > 0);
}

/** The preview of a loaded thread: its last user or AI text. */
function lastPreview(items: Item[]): string {
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    const line = item ? previewOf(item) : undefined;
    if (line !== undefined) return line;
  }
  return "";
}

/**
 * The journal item of a tool call, result, diff or todo list, live or read
 * back from a transcript, and of what only transcripts give (user messages,
 * whole texts, finished subagents, compactions). Ids match between the two.
 */
function historyItem(e: HistoryEntry | Extract<ProviderEvent, { type: "tool-start" | "tool-end" | "diff" | "todo" }>, dir: string, isSensitive: (p: string) => boolean): { id: string; body: ItemBody } {
  switch (e.type) {
    case "user":
      // The journal keeps the user's words: never tunelo's note or the list of attached files the AI read with them.
      return { id: e.id, body: { case: "text", value: { role: Role.USER, text: userWords(e.text) } } };
    case "text":
      return { id: `text:${e.blockId}`, body: { case: "text", value: { role: e.role === "assistant" ? Role.ASSISTANT : Role.THINKING, text: e.text } } };
    case "tool-start":
      return {
        id: `tool:${e.toolId}`,
        body: {
          case: "toolCall",
          value: { toolId: e.toolId, kind: KIND[e.kind], name: e.name, summary: e.summary, input: e.input, sensitive: mentionsSensitive(`${e.summary} ${e.input}`, isSensitive, { cwd: dir }) },
        },
      };
    case "tool-end": {
      // A transcript read back keeps a bounded copy; a live result is kept whole.
      const output = "at" in e && e.output.length > HISTORY_OUTPUT_MAX ? e.output.slice(0, HISTORY_OUTPUT_MAX) : e.output;
      return { id: `result:${e.toolId}`, body: { case: "toolResult", value: { toolId: e.toolId, ok: e.ok, output } } };
    }
    case "diff":
      return {
        id: `diff:${e.toolId}`,
        body: { case: "diff", value: { toolId: e.toolId, path: e.path, unified: e.unified, added: e.added, removed: e.removed, parentToolId: e.parentToolId ?? "" } },
      };
    case "todo":
      return {
        id: "todo",
        body: {
          case: "todo",
          value: {
            entries: e.entries.map((x) => ({
              text: x.text,
              state: x.state === "done" ? TodoState.DONE : x.state === "in-progress" ? TodoState.IN_PROGRESS : TodoState.PENDING,
            })),
          },
        },
      };
    case "subagent":
      return { id: `sub:${e.toolId}`, body: { case: "subagent", value: { toolId: e.toolId, description: e.description, done: e.done } } };
    case "compaction":
      return { id: `compact:at:${e.at}`, body: { case: "compaction", value: { tokensBefore: BigInt(e.tokensBefore) } } };
  }
}

/** The kind of an advisor_weigh call from its input as the AI reported it; "" when it cannot be read. */
function advisorKindOf(input: string): string {
  try {
    const kind = (JSON.parse(input) as { kind?: unknown } | null)?.kind;
    return typeof kind === "string" ? kind : "";
  } catch {
    return "";
  }
}

/** Whether a repo is not one the machine gives a chat's session: never in the narrowest scope, in the listed folders when the scope is folders, and not a closed one. */
function repoOutsideGrant(grant: { access: EffectiveAccess; blocked: readonly string[] }, dir: string): boolean {
  const { access, blocked } = grant;
  const inside = (list: readonly string[]) => list.some((f) => within(dir, f));
  return !access.runnable || access.scope === "chat-only" || (access.scope === "folders" && !inside(access.folders)) || inside(blocked);
}

/** The access a session started with, as text: two sessions with the same key were given the same. */
/** How the machine's log names an approval's answer. */
const DECISION_WORD: Partial<Record<Decision, string>> = { [Decision.ALLOW]: "allowed", [Decision.ALLOW_SESSION]: "allowed for the session", [Decision.DENY]: "denied" };

function accessKeyOf(grant: { access: EffectiveAccess; blocked: readonly string[] }): string {
  const { runnable, scope, action, folders, mcp, pushesMessages } = grant.access;
  return JSON.stringify([runnable, scope, action, [...folders].sort(), [...mcp].sort(), [...grant.blocked].sort(), pushesMessages]);
}

/** Whether `next` lets a session do less than `before` did (closed folders count: one added narrows it). */
function accessNarrowed(before: EffectiveAccess, next: EffectiveAccess, blockedBefore: readonly string[], blockedNext: readonly string[]): boolean {
  if (!next.runnable) return true;
  if (SCOPES.indexOf(next.scope) < SCOPES.indexOf(before.scope) || ACTIONS.indexOf(next.action) < ACTIONS.indexOf(before.action)) return true;
  if (next.pushesMessages && !before.pushesMessages) return true;
  if (blockedNext.some((dir) => !blockedBefore.includes(dir))) return true;
  if (before.mcp.some((name) => !next.mcp.includes(name))) return true;
  // The whole machine lists no folders: every folder is in it, so leaving a list of folders for it is more, not less.
  return next.scope === "folders" && before.folders.some((dir) => !next.folders.includes(dir));
}

function pickServers<T>(all: Record<string, T>, names: readonly string[]): Record<string, T> {
  return Object.fromEntries(Object.entries(all).filter(([name]) => names.includes(name)));
}
