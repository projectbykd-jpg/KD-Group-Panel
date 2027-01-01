import { beforeEach, describe, expect, it } from "vitest";
import { checkLogin, requireSession } from "../src/api/auth";
import { adminBulkSetMenus, adminListUsers } from "../src/api/admin";
import { getLivePanelData } from "../src/api/live";
import { hashPassword } from "../src/lib/crypto";
import { MENU_KEYS } from "../src/lib/menus";
import { fakeEnv } from "./helpers/fake-env";

// Admin > Users > AKSES MASSAL: atur Akses Menu banyak user sekaligus.

let ctx: ReturnType<typeof fakeEnv>;
const menusOf = (u: string) => (ctx.db.prepare(`SELECT menus FROM users WHERE username_lc = ?`).get(u.toLowerCase()) as { menus: string }).menus;
async function add(u: string, role: string, menus = "") {
	ctx.db.prepare(`INSERT INTO users (username, username_lc, password_hash, role, status) VALUES (?, ?, ?, ?, 'AKTIF')`).run(u, u.toLowerCase(), await hashPassword("pw"), role);
	ctx.db.prepare(`UPDATE users SET menus = ? WHERE username_lc = ?`).run(menus, u.toLowerCase());
}
const tok = async (u: string) => ((await checkLogin(ctx.env, u, "pw", "")) as { sessionToken: string }).sessionToken;

beforeEach(async () => {
	ctx = fakeEnv();
	try { ctx.db.exec(`ALTER TABLE users ADD COLUMN menus TEXT NOT NULL DEFAULT ''`); } catch { /* sudah ada */ }
	await add("Boss", "ADMIN");
	await add("Ani", "OPERATOR");
	await add("Budi", "OPERATOR", '["result","invest"]');
	await add("Cici", "VIEWER", '["lap-admin"]');
	await add("Bot", "BOT");
});

describe("adminBulkSetMenus", () => {
	it("add: menambah tanpa membuang menu lama; user 'semua menu' tetap semua", async () => {
		const boss = await tok("Boss");
		const r = await adminBulkSetMenus(ctx.env, boss, ["Ani", "budi", "CICI"], ["music", "result"], "add");
		expect(r).toMatchObject({ success: true, changed: 2, unchanged: 1, skipped: [] });
		expect(menusOf("Ani")).toBe("");
		expect(JSON.parse(menusOf("Budi"))).toEqual(["result", "invest", "music"].sort((a, b) => MENU_KEYS.indexOf(a as never) - MENU_KEYS.indexOf(b as never)));
		expect(JSON.parse(menusOf("Cici"))).toEqual(MENU_KEYS.filter((k) => ["result", "lap-admin", "music"].includes(k)));
	});

	it("remove: mencabut hanya menu dicentang; 'semua menu' jadi semua kecuali itu", async () => {
		const boss = await tok("Boss");
		await adminBulkSetMenus(ctx.env, boss, ["Ani", "Budi"], ["invest"], "remove");
		expect(JSON.parse(menusOf("Ani"))).toEqual(MENU_KEYS.filter((k) => k !== "invest"));
		expect(JSON.parse(menusOf("Budi"))).toEqual(["result"]);
	});

	it("set: persis; kosong = hanya Dashboard ('[]'); semua dicentang = '' (menu baru nanti ikut); all = kembali bawaan", async () => {
		const boss = await tok("Boss");
		await adminBulkSetMenus(ctx.env, boss, ["Ani", "Budi"], ["lap-motion", "hack"], "set");
		expect(menusOf("Ani")).toBe('["lap-motion"]');
		expect(menusOf("Budi")).toBe('["lap-motion"]');
		await adminBulkSetMenus(ctx.env, boss, ["Ani"], [], "set");
		expect(menusOf("Ani")).toBe("[]");
		await adminBulkSetMenus(ctx.env, boss, ["Ani"], [...MENU_KEYS], "set");
		expect(menusOf("Ani")).toBe("");
		await adminBulkSetMenus(ctx.env, boss, ["Budi", "Cici"], [], "all");
		expect([menusOf("Budi"), menusOf("Cici")]).toEqual(["", ""]);
	});

	it("ADMIN, BOT, dan user tak dikenal dilewati dengan alasan; nilai mereka tidak berubah", async () => {
		const boss = await tok("Boss");
		const r = await adminBulkSetMenus(ctx.env, boss, ["Boss", "Bot", "hantu", "Ani", "ani"], ["result"], "set");
		expect(r).toMatchObject({ success: true, changed: 1 });
		expect((r as { skipped: { username: string; reason: string }[] }).skipped).toEqual([
			{ username: "Boss", reason: "ADMIN selalu semua menu" },
			{ username: "Bot", reason: "akun BOT punya menu sendiri" },
			{ username: "hantu", reason: "tidak ditemukan" },
		]);
		expect([menusOf("Boss"), menusOf("Bot")]).toEqual(["", ""]);
	});

	it("validasi: mode, user kosong, menu kosong untuk add/remove, batas 500; hanya ADMIN", async () => {
		const boss = await tok("Boss"), ani = await tok("Ani");
		expect(await adminBulkSetMenus(ctx.env, boss, ["Ani"], ["result"], "hapus")).toMatchObject({ success: false });
		expect(await adminBulkSetMenus(ctx.env, boss, [], ["result"], "add")).toMatchObject({ success: false, message: expect.stringMatching(/minimal 1 user/) });
		expect(await adminBulkSetMenus(ctx.env, boss, "Ani", ["result"], "add")).toMatchObject({ success: false });
		expect(await adminBulkSetMenus(ctx.env, boss, ["Ani"], ["hack"], "remove")).toMatchObject({ success: false, message: expect.stringMatching(/minimal 1 menu/) });
		expect(await adminBulkSetMenus(ctx.env, boss, Array.from({ length: 501 }, (_, i) => "u" + i), [], "all")).toMatchObject({ success: false, message: expect.stringMatching(/500/) });
		await expect(adminBulkSetMenus(ctx.env, ani, ["Budi"], [], "all")).rejects.toThrow();
		expect(menusOf("Budi")).toBe('["result","invest"]');
	});

	it("berlaku langsung tanpa login ulang, terlihat di daftar user, dan tercatat di Aktivitas", async () => {
		const boss = await tok("Boss"), budi = await tok("Budi");
		await adminBulkSetMenus(ctx.env, boss, ["Budi"], ["music"], "add");
		await expect(requireSession(ctx.env, budi, { menu: "music" })).resolves.toBeTruthy();
		await adminBulkSetMenus(ctx.env, boss, ["Budi"], ["music"], "remove");
		await expect(requireSession(ctx.env, budi, { menu: "music" })).rejects.toThrow(/tidak diizinkan/);
		// live-poll membawa akses menu terbaru -> sidebar user berubah tanpa login ulang
		expect(await getLivePanelData(ctx.env, budi, {})).toMatchObject({ success: true, menus: ["result", "invest"] });
		await adminBulkSetMenus(ctx.env, boss, ["Budi"], [], "all");
		expect(await getLivePanelData(ctx.env, budi, {})).toMatchObject({ success: true, menus: null });
		expect(await getLivePanelData(ctx.env, boss, {})).toMatchObject({ menus: null });
		await adminBulkSetMenus(ctx.env, boss, ["Budi"], ["result", "invest"], "set");
		const list = await adminListUsers(ctx.env, boss);
		expect(list.find((u) => u.username === "Budi")?.menus).toEqual(["result", "invest"]);
		const log = ctx.db.prepare(`SELECT action, status, detail FROM activity_log WHERE action = 'AKSES MENU MASSAL' ORDER BY rowid`).all() as { detail: string }[];
		expect(log).toHaveLength(4);
		expect(log[1].detail).toMatch(/cabut: Musik \| diubah 1, sama 0, dilewati 0/);
	});
});
