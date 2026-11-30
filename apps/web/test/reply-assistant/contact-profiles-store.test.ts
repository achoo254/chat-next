// The store of the contact profiles: what was missed while no screen used it
// is made up for, and an answer asked for before a change made here never
// shows over it. Servers with and without revisions may answer in turn (an
// update, a way back). The form: what one side changed is kept, what both
// changed is the user's to pick.
import { EventBus, EventKeys } from "@achoo254/chat-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ProfilesStore } from "../../src/messaging/data/contact-profiles.ts";
import type { ContactProfile, ProfileInput, ReplyAssistantApi } from "../../src/messaging/data/reply-assistant-api.ts";
import { baseOf, formOf, mergeForm, profileInput, type FormBase } from "../../src/messaging/ui/contact-profile-form.ts";

function profile(displayName: string, revision: number | undefined, extra: Partial<ContactProfile> = {}): ContactProfile {
	return { userId: 7, app: "telegram", displayName, addressForm: "", role: "boss", department: "", projects: [], notes: "", aiSummary: "", aiTopics: [], aiUpdatedAt: 0, updatedAt: 0, revision, openItemCount: 0, ...extra };
}

const INPUT: ProfileInput = { userId: 7, displayName: "Mới", addressForm: "", role: "boss", department: "", projects: [], notes: "" };

/** A server whose lists are answered one by one, with what `stored` held when each was asked for. */
function setup(stored: ContactProfile[]) {
	const server = { stored, saved: profile("Mới", 9) };
	const lists: (() => void)[] = [];
	const api = {
		profiles: vi.fn(() => {
			const then = [...server.stored];
			return new Promise<ContactProfile[]>((resolve) => lists.push(() => resolve(then)));
		}),
		upsertProfile: vi.fn(async () => {
			server.stored = [server.saved];
			return server.saved;
		}),
		deleteProfile: vi.fn(async () => {
			server.stored = [];
		}),
	};
	const store = new ProfilesStore(api as unknown as ReplyAssistantApi);
	const settle = () => new Promise((resolve) => setTimeout(resolve));
	/** Answers the oldest list still waiting. */
	const answer = async () => {
		lists.shift()?.();
		await settle();
	};
	const shown = () => store.snapshot().byId.get(7)?.displayName;
	return { server, api, store, lists, answer, shown, bus: new EventBus((flush) => flush()) };
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("the profiles store", () => {
	it("lists anew when a first screen uses it, once for all of them, showing what it had meanwhile", async () => {
		const { server, api, store, answer, shown, bus } = setup([profile("Cũ", 1)]);
		const first = [store.use(bus), store.use(bus)];
		await answer();
		expect(api.profiles).toHaveBeenCalledTimes(1);
		for (const release of first) release();

		// Renamed on another device with no screen listening.
		server.stored = [profile("Tên mới", 2)];
		bus.emit(EventKeys.contactProfiles);
		expect(api.profiles).toHaveBeenCalledTimes(1);
		const release = store.use(bus);
		expect(store.snapshot().status).toBe("ready");
		expect(shown()).toBe("Cũ");
		await answer();
		expect(shown()).toBe("Tên mới");
		release();
	});

	it("lists again after the account was synced anew and when the window shows again, not once unused", async () => {
		const { api, store, answer, bus } = setup([]);
		const release = store.use(bus);
		await answer();
		bus.emit(EventKeys.accountReset);
		await answer();
		expect(api.profiles).toHaveBeenCalledTimes(2);
		const visible = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden");
		document.dispatchEvent(new Event("visibilitychange"));
		expect(api.profiles).toHaveBeenCalledTimes(2);
		visible.mockReturnValue("visible");
		document.dispatchEvent(new Event("visibilitychange"));
		await answer();
		expect(api.profiles).toHaveBeenCalledTimes(3);
		release();
		bus.emit(EventKeys.accountReset);
		document.dispatchEvent(new Event("visibilitychange"));
		expect(api.profiles).toHaveBeenCalledTimes(3);
	});

	it("never shows a list asked for before a change made here", async () => {
		for (const change of ["save", "remove"] as const) {
			const { store, answer, shown, lists, bus } = setup([profile("Cũ", 1)]);
			const release = store.use(bus);
			await answer();
			bus.emit(EventKeys.contactProfiles);
			const after = change === "save" ? "Mới" : undefined;
			await (change === "save" ? store.save(INPUT) : store.remove(7));
			expect(shown()).toBe(after);
			await answer();
			expect(shown()).toBe(after);
			expect(lists).toHaveLength(1);
			await answer();
			expect(shown()).toBe(after);
			expect(lists).toHaveLength(0);
			release();
		}
	});

	it("keeps a newer profile over a late answer, and takes one of a server without revisions", async () => {
		const { server, store, answer, shown, bus } = setup([profile("Máy khác", 12)]);
		const release = store.use(bus);
		await answer();
		await store.save(INPUT);
		expect(shown()).toBe("Máy khác");
		server.saved = profile("Server cũ", undefined);
		await store.save(INPUT);
		expect(shown()).toBe("Server cũ");
		server.saved = profile("Server mới", 3);
		await store.save(INPUT);
		expect(shown()).toBe("Server mới");
		release();
	});

	it("tells of the changes made here, and keeps what it shows when reading fails", async () => {
		const { api, store, answer, shown, bus } = setup([profile("Cũ", 1)]);
		const heard = vi.fn();
		const off = store.onWrite(heard);
		const release = store.use(bus);
		await answer();
		await store.save(INPUT);
		expect(heard).toHaveBeenCalledTimes(1);
		off();
		await store.remove(7);
		expect(heard).toHaveBeenCalledTimes(1);
		await answer();
		await answer();
		await store.save(INPUT);
		await answer();
		api.profiles.mockRejectedValueOnce(new Error("down"));
		bus.emit(EventKeys.contactProfiles);
		await new Promise((resolve) => setTimeout(resolve));
		expect(store.snapshot().status).toBe("ready");
		expect(shown()).toBe("Mới");
		release();
	});
});

describe("the profile form", () => {
	const stored = profile("Nam", 4, { aiSummary: "AI viết", aiTopics: ["KPI"], notes: "cũ" });
	const base = baseOf(stored);

	it("sends the AI fields only when changed here, and the revision it was made from", () => {
		const renamed = profileInput(7, { ...base.form, displayName: "Anh Nam" }, base);
		expect(renamed).toMatchObject({ displayName: "Anh Nam", expectedRevision: 4 });
		expect(renamed).not.toHaveProperty("aiSummary");
		expect(renamed).not.toHaveProperty("aiTopics");
		expect(profileInput(7, { ...base.form, aiSummary: "" }, base)).toMatchObject({ aiSummary: "" });
		expect(profileInput(7, { ...base.form, aiTopics: "" }, base)).toMatchObject({ aiTopics: [] });
	});

	it("says there should be no profile only for a new one, never for one of a server without revisions", () => {
		const added: FormBase = { form: base.form, revision: 0, withAi: false };
		expect(profileInput(7, base.form, added)).toMatchObject({ expectedRevision: 0 });
		expect(profileInput(7, base.form, baseOf(profile("Nam", undefined)))).not.toHaveProperty("expectedRevision");
	});

	it("takes what one side changed and leaves to the user what both changed differently", () => {
		const mine = { ...base.form, displayName: "Anh Nam", notes: "của tôi", department: "Kỹ thuật" };
		const theirs = formOf({ ...stored, aiSummary: "AI viết lại", notes: "máy khác", department: "Kỹ thuật" });
		expect(mergeForm(base.form, mine, theirs)).toEqual({
			form: { ...mine, aiSummary: "AI viết lại" },
			conflicts: ["notes"],
		});
		expect(mergeForm(base.form, base.form, theirs)).toEqual({ form: theirs, conflicts: [] });
	});

	it("compares what would be saved, not how it is written", () => {
		const lists = { ...base.form, projects: "A" };
		expect(mergeForm(lists, { ...lists, projects: "A,B", notes: "mới " }, { ...lists, projects: "A, B", notes: "mới" })).toMatchObject({ form: { projects: "A,B" }, conflicts: [] });
		const spaced = profileInput(7, { ...base.form, aiSummary: " AI viết", aiTopics: "KPI," }, base);
		expect(spaced).not.toHaveProperty("aiSummary");
		expect(spaced).not.toHaveProperty("aiTopics");
	});
});
