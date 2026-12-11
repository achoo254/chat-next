// A consent log line names the device the account added or revoked, in
// every language, and keeps the other actions as they were.
import { render } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { AuditEntrySchema } from "@achoo254/chat-proto/remote/remote";
import { describe, expect, it } from "vitest";
import { AuditEntryText } from "../../src/machines/audit-entry-text.tsx";
import { enMachines } from "../../src/machines/copy-en.ts";
import { viMachines } from "../../src/machines/copy-vi.ts";
import { zhCNMachines } from "../../src/machines/copy-zh-CN.ts";

const line = (action: string, detail: string, copy = viMachines.detail, path = "", device = "Pixel") =>
	render(<AuditEntryText entry={create(AuditEntrySchema, { at: 1n, device, action, path, detail })} copy={copy} />).container.textContent;

describe("a consent log line", () => {
	it("says which device the account added or revoked", () => {
		expect(line("device_added", "")).toBe("Pixel được thêm vào tài khoản");
		expect(line("revoke", "abcdefabcdef")).toBe("Pixel bị thu hồi khỏi tài khoản");
		expect(line("device_added", "", enMachines.detail)).toBe("Pixel was added to the account");
		expect(line("revoke", "", enMachines.detail)).toBe("Pixel was revoked from the account");
		expect(line("device_added", "", zhCNMachines.detail)).toBe("Pixel 已添加到账号");
		expect(line("revoke", "", zhCNMachines.detail)).toBe("Pixel 已从账号中撤销");
	});

	it("keeps the other actions as they were, and an unknown one by its name", () => {
		expect(line("approve_sensitive", "Bash", viMachines.detail, "/etc")).toBe("Pixel cho phép /etc · Bash");
		expect(line("some_new_action", "detail")).toBe("Pixel some_new_action");
	});

	it("names this machine and the account's other machines in the user's language", () => {
		expect(line("session_message", "sent", viMachines.detail, "t1", "local")).toBe("Máy này tin giữa phiên: t1 · sent");
		expect(line("session_message", "", viMachines.detail, "t1", "machine PC (a1b2c3d4)")).toBe("Máy PC (a1b2c3d4) tin giữa phiên: t1");
		expect(line("device_added", "", enMachines.detail, "", "local")).toBe("This machine was added to the account");
		expect(line("device_added", "", zhCNMachines.detail, "", "machine PC")).toBe("机器 PC 已添加到账号");
		expect(line("terminal", "", viMachines.detail, "", "machinery")).toContain("machinery");
	});

	it("says the detail of a message between sessions in the user's language, and an unknown one as written", () => {
		const msg = (detail: string, copy = viMachines.detail, device = "machine PC") => line("session_message", detail, copy, "b1", device);
		expect(msg("received 9f3a from PC a1 · 812 B · waiting")).toBe("Máy PC tin giữa phiên: b1 · nhận tin · từ phiên a1 trên máy PC · 812 B · chờ duyệt");
		expect(msg("accepted 9f3a from My Mac a1 · 2048 B · whole session", viMachines.detail, "Edge · macOS (x)")).toBe(
			"Edge · macOS (x) tin giữa phiên: b1 · đưa tin vào phiên · từ phiên a1 trên máy My Mac · 2 KB · cho cả phiên",
		);
		expect(msg("forwarded 9f3a forwarded from PC a1 · 10 B · by the owner", viMachines.detail, "local")).toBe(
			"Máy này tin giữa phiên: b1 · đưa tin chủ chuyển vào phiên · chủ chuyển từ phiên a1 trên máy PC · 10 B",
		);
		expect(msg("expired 9f3a from PC a1 · 10 B · not decided within 24 hours", enMachines.detail)).toBe(
			"Machine PC message between sessions: b1 · message expired · from session a1 on PC · 10 B · not decided within 24 hours",
		);
		expect(msg("sent to PC a1 (waiting there)", viMachines.detail, "local")).toBe("Máy này tin giữa phiên: b1 · gửi tới phiên a1 trên máy PC · chờ duyệt bên đó");
		expect(msg("granted the whole-session pair with a1 there")).toBe("Máy PC tin giữa phiên: b1 · cho phép cả phiên với phiên a1 bên đó");
		expect(msg("revoked the whole-session pair with PC a1", zhCNMachines.detail, "local")).toBe("本机 会话间消息： b1 · 撤销与机器 PC 上会话 a1 的整个会话");
		expect(line("session_messages_switch", "off", viMachines.detail, "", "local")).toBe("Máy này đổi quyền nhận tin từ máy khác: · tắt");
		expect(msg("received 9f3a from PC a1 · 812 B · something new")).toBe("Máy PC tin giữa phiên: b1 · received 9f3a from PC a1 · 812 B · something new");
		expect(msg("a future form")).toBe("Máy PC tin giữa phiên: b1 · a future form");
	});
});
