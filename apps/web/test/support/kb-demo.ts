// The demo Knowledge of the visual harness, after the approved mockups:
// personal collections (Nhà cửa with a hidden Giấy tờ, Du lịch, Ghi chú kỹ
// thuật), the Library's topic collections, a file, a pinned note and one
// document in the trash. Never imported by production code.
import { FakeKb } from "./fake-kb.ts";

export interface KbDemo {
	readonly kb: FakeKb;
	readonly ids: { readonly heater: string; readonly warranty: string; readonly home: string; readonly library: string };
	/** The token of the memory undo link of the topic «Họp hành». */
	readonly undoToken: string;
}

export function seedKbDemo(selfId: number): KbDemo {
	const kb = new FakeKb();
	kb.selfId = selfId;
	const home = kb.addCollection("Nhà cửa");
	const papers = kb.addCollection("Giấy tờ", { parentId: home.id, hidden: true });
	const travel = kb.addCollection("Du lịch");
	const tech = kb.addCollection("Ghi chú kỹ thuật");
	const phone = kb.addDocument("Số điện thoại thợ sửa", "Anh Tư: gọi buổi sáng.", { collectionId: home.id, updatedAgo: 86_400 * 8 });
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
		{ collectionId: home.id, updatedAgo: 300, tags: ["bảo trì", "nhà"], sources: [{ chatId: 999_999, seq: 1 }] },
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
		collectionId: papers.id,
		file: { name: "Phiếu bảo hành máy nước nóng.pdf", size: 1_258_291 },
		updatedAgo: 86_400,
	});
	kb.addDocument("Bảng chi phí sửa bếp.xlsx", "", {
		collectionId: home.id,
		file: { name: "Bảng chi phí sửa bếp.xlsx", size: 86_016, textState: "running", textStatus: "" },
		hidden: true,
		updatedAgo: 86_400 + 3600,
	});
	kb.addDocument("Lịch trình Đà Lạt 4 ngày", "## Ngày 1\n\nĐồi chè Cầu Đất.", { collectionId: travel.id, updatedAgo: 86_400 * 3 });
	kb.addDocument("Tự dựng máy chủ thử nghiệm", "Ghi chú.", { collectionId: tech.id, isPublic: true, updatedAgo: 86_400 * 9 });
	const old = kb.addDocument("Danh sách đồ cũ", "Tủ, bàn.", { updatedAgo: 86_400 * 40 });
	kb.moveToTrash(old.id);
	kb.pins.push(heater.id);
	let library = "";
	for (const name of ["Cloud", "Docker", "Kubernetes", "Linux", "Networking", "Observability", "Bảo mật hạ tầng", "Cơ sở dữ liệu", "Hạ tầng email", "Lập trình web & API", "CI/CD & tự động hoá", "AI cho kỹ sư", "Marketing kỹ thuật & insight", "Pháp lý & tiêu chuẩn an ninh mạng"]) {
		const space = kb.addCollection(name);
		library ||= space.id;
		for (let i = 1; i <= 2; i++) kb.addDocument(`${name}: bài ${i}`, `Nội dung về ${name}.`, { collectionId: space.id, library: true, updatedAgo: 86_400 * 60 });
	}
	kb.addTopic("Thói quen làm việc", ["2026-11-20: Làm việc buổi tối.", "2026-11-25: Thích trà hơn cà phê.", "2026-11-30: Họp ngắn, có biên bản."]);
	kb.addTopic("Nhà cửa", ["2026-10-03: Nhà dùng máy nước nóng gián tiếp.", "2026-11-08: Thợ quen là anh Tư."], { updatedAgo: 86_400 * 2 });
	kb.addTopic("Nhóm dự án", ["2026-11-29: Nhóm họp thứ Hai lúc 9 giờ."], { chatId: 42, updatedAgo: 86_400 });
	const meeting = kb.addTopic("Họp hành", ["2026-12-01: Thích họp vào buổi sáng."], { updatedAgo: 60 });
	const undoToken = "demo-undo-token";
	kb.undos.set(undoToken, meeting.id);
	return { kb, ids: { heater: heater.id, warranty: warranty.id, home: home.id, library }, undoToken };
}
