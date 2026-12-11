// Puts the machine online: its place in Chat (registration-status.ts adds it
// to the signed-in account), and once it has one, the machine tunnel, a
// heartbeat every minute (and whenever the tunnel address changes, or a
// device the machine does not know yet shakes hands), the account's trusted
// devices from each heartbeat, removal from the web, "needs you" pushes,
// usage hint pushes, the levels of the operators' alerts while the
// machine keeps an Advisor key (core/alert-triage.ts), searches by meaning
// of the owner's Knowledge Base with the same key (kb/meaning-search.ts), the usage digests
// and plan usage warnings into the operators' group (usage/ops-reports.ts),
// and whether this machine sorts the owner's inbox, from each heartbeat
// (chat-inbox/inbox-triage.ts). The heartbeat also brings the account's
// other machines (ADR 0048); while a link to or from one is open it beats
// every 10 s, so a machine removed on the web loses its links within about
// that long.
//
// Chat, Localman and the tunnel fail apart: a heartbeat, registration or
// Localman link that fails only changes that app's state, and the tunnel
// keeps running. The tunnel tells the machine whether its server gates
// Localman's requests for localhost (tunnels/forward.ts).
//
// The service also renews the sign-in about once a day
// (identity/session-renewal.ts): a tunnel that stays connected asks for no
// token, and the IdP ends a grant unused for 30 days.
import { listMetricsAnalysisJobs, postMetricsAnalysis } from "./metrics-analysis/metrics-machine-api.ts";
import { claimIntelTriage, postIntelTriage } from "./intel-triage/intel-triage-machine-api.ts";
import { startAlertTriage } from "./core/alert-triage.ts";
import { startKbMeaningSearch } from "./kb/meaning-search.ts";
import { SessionRenewal } from "./identity/session-renewal.ts";
import { identitySession } from "./identity/session.ts";
import { LocalmanLink, deviceIdOf } from "./localman/self-link.ts";
import {
  MachineApiError,
  heartbeat,
  listAlertsToTriage,
  notifyAdvisorAnswer,
  notifyMachineKeyChanged,
  notifyMachineSsh,
  notifySessionMessage,
  notifyNeedsInput,
  notifyUsageHint,
  postOpsReport,
  registerMachine,
  setChatInboxLevel,
  submitAlertTriage,
} from "./machine-api.ts";
import type { Machine } from "./machine.ts";
import { Registration } from "./registration-status.ts";
import { TUNNEL_SERVER, isSignedIn, openTunnel } from "./tunnel.ts";
import { AGENT_VERSION } from "./version.ts";
import { userInfo } from "node:os";

const HEARTBEAT_MS = 60_000;
/** The heartbeat while a link to or from another machine of the account is open. */
export const MACHINE_LINK_HEARTBEAT_MS = 10_000;

/** The user the service runs as, which other machines log in as over `ssh <machine>.tunelo` ("" when the system does not say). */
function serviceUser(): string {
  try {
    return userInfo().username;
  } catch {
    return "";
  }
}

export type Online = {
  registration: Registration;
  stop: () => void;
};

export function goOnline(m: Machine, localPort: number, log: (l: string) => void): Online {
  let stopMachine: (() => void) | undefined;
  const session = identitySession(m.config.dir);
  const localman = new LocalmanLink({
    config: m.config,
    session,
    tunnelServer: TUNNEL_SERVER,
    forward: () => m.localForward.state(),
    log,
  });
  const renewal = new SessionRenewal({
    session,
    log,
    // The tunnel is the app that needs the sign-in; Chat runs on the machine secret.
    onSignedOut: (detail) => registration.setTunnel({ status: "sign-in", detail }),
  });
  let onlineAs: string | undefined;
  const online = () => {
    // Registering again keeps the machine's row, so its id; a new id is another machine tunnel.
    const machineId = m.config.get().machineId;
    if (stopMachine && onlineAs !== machineId) {
      stopMachine();
      stopMachine = undefined;
    }
    onlineAs = machineId;
    stopMachine ??= machineOnline(m, localPort, registration, log, () => (stopMachine = undefined));
  };
  const registration = new Registration({
    config: m.config,
    session,
    api: { register: registerMachine },
    machineKey: () => m.keyPair,
    agentVersion: AGENT_VERSION,
    onRegistered: () => {
      online();
      localman.start();
    },
    localman,
    renewal,
    log,
  });
  const c = m.config.get();
  // A machine with a place in Chat opens its tunnel at once.
  if (c.machineId && c.machineSecret) online();
  registration.start();
  localman.start();
  renewal.start();
  return {
    registration,
    stop: () => {
      registration.stop();
      localman.stop();
      renewal.stop();
      stopMachine?.();
    },
  };
}

/**
 * The tunnel and heartbeat of a registered machine. The machine secret is
 * read from the config at every call: registering again (after `tunelo
 * login`) gives a new one. `onRemoved` hears that the owner removed the
 * machine on the web (everything here has stopped then).
 */
function machineOnline(m: Machine, localPort: number, registration: Registration, log: (l: string) => void, onRemoved: () => void): () => void {
  const machineId = m.config.get().machineId;
  if (!m.config.get().machineSecret || !machineId) return () => undefined;
  const secret = (): string => m.config.get().machineSecret ?? "";
  if (!isSignedIn(m.config.dir)) {
    log("tunnel sign-in missing: run `tunelo login`");
    registration.setTunnel({ status: "sign-in", detail: "run `tunelo login`" });
  }

  let tunnelUrl = "";
  let stopped = false;
  let closeTunnel: () => void = () => undefined;

  m.setNotify((thread, pending, providerId) => {
    notifyNeedsInput(secret(), { kind: "approval", pendingCount: pending, sessionId: thread.id, providerId }).catch((e: Error) =>
      log(`push failed: ${e.message}`),
    );
  });
  // A chat server without usage hint pushes refuses the kind: not asked again until tunelo restarts.
  let usagePushRefused = false;
  m.setNotifyUsage(async () => {
    if (usagePushRefused) throw new Error("the chat server does not send usage hint pushes");
    try {
      await notifyUsageHint(secret());
    } catch (err) {
      if (err instanceof MachineApiError && err.code === "invalid_argument") usagePushRefused = true;
      throw err;
    }
  });

  // A chat server without Advisor's push refuses the kind: not asked again until tunelo restarts.
  let advisorPushRefused = false;
  m.setNotifyAdvisor(async () => {
    if (advisorPushRefused) throw new Error("the chat server does not send Advisor pushes");
    try {
      await notifyAdvisorAnswer(secret());
    } catch (err) {
      if (err instanceof MachineApiError && err.code === "invalid_argument") advisorPushRefused = true;
      throw err;
    }
  });

  // The account's TypeSafe key stays here: the server asks this machine to level the operators' alerts.
  const stopTriage = startAlertTriage({
    keySet: () => m.advisorKeys.status().keySet,
    key: () => m.advisorKeys.key(),
    isSensitive: m.isSensitive,
    list: () => listAlertsToTriage(secret()),
    submit: (body) => submitAlertTriage(secret(), body),
    log,
  });

  // Search by meaning of the owner's Knowledge Base, with the same key (kb/meaning-search.ts); off with the kb tool group.
  const stopKbSearch = startKbMeaningSearch({
    keySet: () => m.advisorKeys.status().keySet,
    key: () => m.advisorKeys.key(),
    enabled: () => {
      const groups = m.config.get().mcpGroups;
      return !groups || groups.includes("kb");
    },
    secret,
    token: () => identitySession(m.config.dir).getAppToken("chat"),
    log,
  });

  // A link this machine refused to another of the account's machines, whose key changed (ADR 0048).
  m.setNotifyMachineKeyChanged((machineId) => notifyMachineKeyChanged(secret(), machineId).then(() => undefined));
  // Another machine of the account opened SSH into this one.
  m.setNotifyMachineSsh((machineId, count) => notifyMachineSsh(secret(), machineId, count).then(() => undefined));
  // A session of another machine sent a message that waits for the owner here.
  m.setNotifySessionMessage((machineId, threadId, waiting) => notifySessionMessage(secret(), machineId, threadId, waiting).then(() => undefined));

  // The usage digests and plan usage warnings go into the operators' group with the machine secret.
  m.opsReports.setPoster((body) => postOpsReport(secret(), body));
  // The owner's metric boards are analysed here when the server names this machine (ADR 0036).
  m.metricsAnalysis?.setApi({ list: () => listMetricsAnalysisJobs(secret()), post: (a) => postMetricsAnalysis(secret(), a) });
  // The «Tình báo» bot's AI checks of the news this machine reads (ADR 0044).
  m.intelTriage?.setApi({ claim: () => claimIntelTriage(secret()), post: (jobId, outcome) => postIntelTriage(secret(), jobId, outcome) });

  const stop = (why: string) => {
    if (stopped) return;
    stopped = true;
    stopTriage();
    stopKbSearch();
    m.opsReports.setPoster(undefined);
    m.metricsAnalysis?.setApi(undefined);
    m.intelTriage?.setApi(undefined);
    m.setInboxTriage(false, undefined);
    m.trust.setRefresh(undefined);
    m.setNotifyMachineKeyChanged(undefined);
    m.setNotifyMachineSsh(undefined);
    m.setNotifySessionMessage(undefined);
    m.setOnMachineLinks(undefined);
    closeTunnel();
    m.localForward.tunnelDisconnected();
    clearTimeout(timer);
    log(why);
  };

  const beat = async (): Promise<void> => {
    if (stopped) return;
    const used = secret();
    try {
      const r = await heartbeat(used, {
        tunnelUrl,
        agentVersion: AGENT_VERSION,
        connectedDeviceKeys: m.connectedDeviceKeys(),
        workCredentials: await m.claudeSignedIn(),
        serviceUser: serviceUser(),
      });
      if (r.revoked) {
        stop("this machine was removed on the web; tunnel closed");
        m.leftAccount();
        registration.removed();
        registration.setTunnel({ status: "off", detail: "closed: the machine was removed on the web" });
        onRemoved();
        return;
      }
      registration.tunnelListed(!r.tunnelRefused);
      m.applyTrustedDevices(r.trustedDevices);
      m.applySiblingMachines(r.siblingMachines);
      // Only the machine the server names sorts the owner's inbox; the levels go with the machine secret.
      m.setInboxTriage(r.inboxTriage, (body) => setChatInboxLevel(secret(), body), r.inboxTriageSince);
    } catch (err) {
      if (err instanceof MachineApiError && err.reason === "agent_update_required") {
        stop("this tunelo is too old for the server: run the install command on the chat's Machines page again");
        onRemoved();
        return;
      }
      // Registered again while this beat was on its way: the old secret no longer opens; beat with the new one.
      if (secret() !== used) {
        void beat();
        return;
      }
      log(`heartbeat failed: ${(err as Error).message}`);
    }
  };
  // A device the machine does not know yet asks Chat at once (device-trust.ts limits how often).
  m.trust.setRefresh(beat);

  closeTunnel = openTunnel(
    { dir: m.config.dir, localPort, deviceId: deviceIdOf(machineId) },
    {
      onUrl: (url, features) => {
        tunnelUrl = url;
        m.localForward.tunnelConnected(url, features);
        registration.setTunnel({ status: "ok", detail: `online at ${url}` });
        log(`online at ${url}`);
        void beat();
      },
      onDown: () => m.localForward.tunnelDisconnected(),
      onFatal: (code, message) => {
        tunnelUrl = "";
        registration.setTunnel({ status: "error", detail: `refused (${code}): ${message}` });
        log(`tunnel refused (${code}): ${message}`);
        void beat();
      },
      log,
    },
  );
  // The next beat, every minute, or every 10 s while a link to or from another machine is open.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const schedule = () => {
    clearTimeout(timer);
    if (stopped) return;
    timer = setTimeout(
      () => {
        void beat().finally(schedule);
      },
      m.machineLinksOpen() ? MACHINE_LINK_HEARTBEAT_MS : HEARTBEAT_MS,
    );
    timer.unref?.();
  };
  m.setOnMachineLinks(schedule);
  schedule();
  void beat();
  return () => stop("offline");
}
