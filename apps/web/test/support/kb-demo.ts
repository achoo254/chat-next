// The demo Knowledge of the visual harness, after the approved mockups:
// personal documents tagged by topic (Nhà cửa, Du lịch, Ghi chú kỹ thuật, the
// names of the collections they had) and by topic paths («Mục lục»), the
// Library's articles tagged by their topic, «AI ghi» with a confidential
// capture, a file hidden from AI, a pinned note and
// one document in the trash. Never imported by production code.
import { FakeKb } from "./fake-kb.ts";

export interface KbDemo {
	readonly kb: FakeKb;
	readonly ids: { readonly heater: string; readonly warranty: string };
	/** The token of the memory undo link of the topic «Họp hành». */
	readonly undoToken: string;
}

export function seedKbDemo(selfId: number): KbDemo {
	const kb = new FakeKb();
	kb.selfId = selfId;
	const inbox = kb.addInbox();
	const phone = kb.addDocument("Số điện thoại thợ sửa", "Anh Tư: gọi buổi sáng.", { tags: ["Nhà cửa"], updatedAgo: 86_400 * 8 });
	const heater = kb.addDocument(
		"Lịch bảo trì máy nước nóng",
		[
			"> [!TLDR]",
			"> Xả cặn 6 tháng một lần. Thay thanh magie sau 2 năm.",
			"",
			"## Các bước",
			"",
			"1. **Tắt nguồn** điện và khoá van nước vào.",
			"2. **Chờ nguội** hẳn rồi mở van xả.",
			"3. **Ghi lại** ngày làm vào bảng bên dưới.",
			"",
			"> [!WARNING] Không xả khi nước còn nóng.",
			"",
			"## Lịch",
			"",
			"| Việc | Lần tới |",
			"|---|---|",
			"| Xả cặn | Tháng 3 |",
			"| Thay thanh magie | Tháng 11 |",
			"",
			"Xem thêm [[Số điện thoại thợ sửa]].",
			"",
			"## Lệnh hẹn giờ",
			"",
			"```sh",
			"# nhắc mỗi 6 tháng",
			'echo "xả cặn" | at now + 180 days',
			"```",
		].join("\n"),
		{ updatedAgo: 300, tags: ["bảo trì", "nhà", "Nhà cửa"], sources: [{ chatId: 999_999, seq: 1 }] },
	);
	kb.link(heater.id, phone.id);
	// An earlier text, for the history: the interval was 4 months then.
	const heaterText = kb.docs.get(heater.id)?.markdown ?? "";
	const versions = kb.docs.get(heater.id)?.versions;
	if (versions?.[0] !== undefined) {
		versions[0].markdown = heaterText.replace("Xả cặn 6 tháng một lần.", "Xả cặn 4 tháng một lần.").replace("3. **Ghi lại** ngày làm vào bảng bên dưới.\n", "");
		versions[0].createdAt -= 86_400 * 20;
	}
	kb.addVersion(heater.id, heaterText, 300);
	const warranty = kb.addDocument("Phiếu bảo hành máy nước nóng.pdf", "", {
		tags: ["Nhà cửa", "Giấy tờ"],
		hidden: true,
		file: { name: "Phiếu bảo hành máy nước nóng.pdf", size: 1_258_291 },
		updatedAgo: 86_400,
	});
	kb.addDocument("Bảng chi phí sửa bếp.xlsx", "", {
		tags: ["Nhà cửa"],
		file: { name: "Bảng chi phí sửa bếp.xlsx", size: 86_016, textState: "running", textStatus: "" },
		hidden: true,
		updatedAgo: 86_400 + 3600,
	});
	kb.addDocument("Lịch trình Đà Lạt 4 ngày", "## Ngày 1\n\nĐồi chè Cầu Đất.", { tags: ["Du lịch"], updatedAgo: 86_400 * 3 });
	kb.addDocument("Tự dựng máy chủ thử nghiệm", "Ghi chú.", { tags: ["Ghi chú kỹ thuật", "Hạ tầng/Máy chủ"], isPublic: true, classification: "public", updatedAgo: 86_400 * 9 });
	const old = kb.addDocument("Danh sách đồ cũ", "Tủ, bàn.", { updatedAgo: 86_400 * 40 });
	kb.moveToTrash(old.id);
	kb.pins.push(heater.id);
	kb.addDocument("Sửa lỗi kết nối Postgres bị đầy", "> [!TLDR]\n> Tăng pool.", {
		collectionId: inbox.id,
		origin: { origin: "ai_session", aiModel: "claude-sonnet-5-5", confidence: 0.8 },
		tags: ["Hạ tầng/Cơ sở dữ liệu/Postgres"],
		classification: "confidential",
		updatedAgo: 86_400 * 2,
	});
	for (const name of ["Cloud", "Docker", "Kubernetes", "Linux", "Networking", "Observability", "Bảo mật hạ tầng", "Cơ sở dữ liệu", "Hạ tầng email", "Lập trình web & API", "CI/CD & tự động hoá", "AI cho kỹ sư", "Marketing kỹ thuật & insight", "Pháp lý & tiêu chuẩn an ninh mạng"]) {
		for (let i = 1; i <= 2; i++) kb.addDocument(`${name}: bài ${i}`, `Nội dung về ${name}.`, { tags: [name], library: true, updatedAgo: 86_400 * 60 });
	}
	kb.topicArt = [{ branch: "Hạ tầng", crystal: "devops" }, { branch: "Cloud", crystal: "cloud" }, { branch: "Docker", crystal: "docker" }];
	kb.addTopic("Thói quen làm việc", ["2026-11-20: Làm việc buổi tối.", "2026-11-25: Thích trà hơn cà phê.", "2026-11-30: Họp ngắn, có biên bản."]);
	kb.addTopic("Nhà cửa", ["2026-10-03: Nhà dùng máy nước nóng gián tiếp.", "2026-11-08: Thợ quen là anh Tư."], { updatedAgo: 86_400 * 2 });
	kb.addTopic("Nhóm dự án", ["2026-11-29: Nhóm họp thứ Hai lúc 9 giờ."], { chatId: 42, updatedAgo: 86_400 });
	const meeting = kb.addTopic("Họp hành", ["2026-12-01: Thích họp vào buổi sáng."], { updatedAgo: 60 });
	const undoToken = "demo-undo-token";
	kb.undos.set(undoToken, meeting.id);
	return { kb, ids: { heater: heater.id, warranty: warranty.id }, undoToken };
}
