// One line of a machine's consent log: who did what (or, for the account's
// devices, which device was added or revoked), the path, and the detail of
// the actions that have a readable one.
import type { AuditEntry } from "@achoo254/chat-proto/remote/remote";
import { machineAuditDetail } from "./audit-detail.ts";
import type { MachinesCopy } from "./copy-vi.ts";

/** Actions whose detail is shown as is after the line. */
function showsDetail(action: string): boolean {
	return (
		action === "approve_sensitive" ||
		action === "browser_control" ||
		action === "browser_hosts" ||
		action === "local_forward" ||
		action === "service_control" ||
		action === "mcp_local_writes" ||
		action === "hanhtrinh_access" ||
		action === "machine_ssh" ||
		action === "machine_ssh_switch" ||
		action === "session_message" ||
		action === "session_messages_switch" ||
		action.startsWith("profile_")
	);
}

/** The machine itself ("local") and another machine of the account ("machine <name>"), as the machine writes them, said in the user's language. */
function deviceName(device: string, copy: MachinesCopy["detail"]): string {
	if (device === "local") return copy.auditDeviceLocal;
	const machine = /^machine (.+)$/.exec(device);
	return machine?.[1] !== undefined ? copy.auditDeviceMachine(machine[1]) : device;
}

export function AuditEntryText({ entry, copy }: { entry: AuditEntry; copy: MachinesCopy["detail"] }) {
	return (
		<>
			{deviceName(entry.device, copy)} {copy.auditActions[entry.action] ?? entry.action}
			{entry.path !== "" && (
				<>
					{" "}
					<span className="mono">{entry.path}</span>
				</>
			)}
			{showsDetail(entry.action) && entry.detail !== "" && <Detail entry={entry} copy={copy} />}
		</>
	);
}

function Detail({ entry, copy }: { entry: AuditEntry; copy: MachinesCopy["detail"] }) {
	const said = machineAuditDetail(entry.action, entry.detail, copy.auditDetail);
	return said === null ? <span className="mono"> · {entry.detail}</span> : <span> · {said}</span>;
}
