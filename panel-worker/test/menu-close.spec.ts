import { beforeEach, describe, expect, it, vi } from "vitest";

const turso = vi.hoisted(() => ({ current: null as null | { d1: unknown; raw: import("node:sqlite").DatabaseSync } }));
vi.mock("../src/lib/turso", () => ({ getTurso: () => turso.current!.d1, tursoGeneration: () => 0 }));

import { checkLogin, requireSession } from "../src/api/auth";
import { getLivePanelData } from "../src/api/live";
import { getClosedMenus, setClosedMenus } from "../src/api/settings";
import { hashPassword } from "../src/lib/crypto";
import { LAP_MENU_KEYS } from "../src/lib/menus";
import { fakeEnv, fakeTurso } from "./helpers/fake-env";

// Tutup Menu: admin menutup menu untuk SEMUA akun (operator DAN admin), dijaga di server (requireSession), bukan cuma tombol disembunyikan.

let ctx: ReturnType<typeof fakeEnv>;
turso.current = fakeTurso();
beforeEach(async () => {
	ctx = fakeEnv();
	for (const [u, p, r] of [["Boss", "pw-boss", "ADMIN"], ["Ani", "pw-ani", "OPERATOR"]] as const)
		ctx.db.prepare(`INSERT INTO users (username, username_lc, password_hash, role, status) VALUES (?, ?, ?, ?, 'AKTIF')`).run(u, u.toLowerCase(), await hashPassword(p), r);
});
const tok = async (u: string, p: string) => ((await checkLogin(ctx.env, u, p, "")) as { sessionToken: string }).sessionToken;
const err = async (p: Promise<unknown>) => p.then(() => "", (e: Error) => e.message);

describe("Tutup Menu untuk semua akun", () => {
	it("menu yang ditutup ditolak di server untuk OPERATOR dan ADMIN (pesan memuat alasan); menu lain tetap terbuka", async () => {
		const boss = await tok("Boss", "pw-boss"), ani = await tok("Ani", "pw-ani");
		const r = await setClosedMenus(ctx.env, boss, ["result", "lap-motion"], "Sedang audit angka");
		expect(r).toMatchObject({ success: true, closedMenus: ["result", "lap-motion"], message: "Sedang audit angka" });
		for (const t of [ani, boss]) {
			const m = await err(requireSession(ctx.env, t, { menu: "result" }));
			expect(m).toMatch(/Menu Result sedang ditutup oleh admin\. Sedang audit angka/);
			expect(m).not.toMatch(/sesi|akun sedang/i); // jangan dikira sesi habis oleh panel
			expect(await err(requireSession(ctx.env, t, { menu: "prediction" }))).toBe("");
		}
	});

	it("menu berkunci banyak (Setting Laporan) tertutup hanya bila SEMUA kuncinya ditutup", async () => {
		const boss = await tok("Boss", "pw-boss");
		await setClosedMenus(ctx.env, boss, ["lap-admin", "lap-motion"], "");
		expect(await err(requireSession(ctx.env, boss, { menu: LAP_MENU_KEYS }))).toBe("");
		await setClosedMenus(ctx.env, boss, [...LAP_MENU_KEYS], "");
		expect(await err(requireSession(ctx.env, boss, { menu: LAP_MENU_KEYS }))).toMatch(/ditutup oleh admin/);
	});

	it("hanya ADMIN yang boleh mengatur; kunci tak dikenal dibuang; Admin/Dashboard tidak bisa ditutup; daftar kosong membuka semua", async () => {
		const boss = await tok("Boss", "pw-boss"), ani = await tok("Ani", "pw-ani");
		expect(await err(setClosedMenus(ctx.env, ani, ["result"], ""))).toMatch(/Hanya ADMIN/);
		expect(await err(getClosedMenus(ctx.env, ani))).toMatch(/Hanya ADMIN/);
		const r = await setClosedMenus(ctx.env, boss, ["admin", "home", "bukan-menu", "activity"], "x");
		expect(r.closedMenus).toEqual(["activity"]);
		expect(await err(requireSession(ctx.env, boss, { admin: true }))).toBe("");
		expect(await getClosedMenus(ctx.env, boss)).toMatchObject({ closedMenus: ["activity"], message: "x" });
		expect((await setClosedMenus(ctx.env, boss, [], "")).closedMenus).toEqual([]);
		expect(await err(requireSession(ctx.env, ani, { menu: "activity" }))).toBe("");
	});

	it("profil login memuat daftar menu tertutup (dipakai sidebar), dan data Aktivitas ikut dikunci", async () => {
		const boss = await tok("Boss", "pw-boss");
		await setClosedMenus(ctx.env, boss, ["activity"], "Perawatan");
		const p = (await checkLogin(ctx.env, "Ani", "pw-ani", "")) as { maintenance: { closedMenus: string[]; closedMessage: string } };
		expect(p.maintenance).toMatchObject({ closedMenus: ["activity"], closedMessage: "Perawatan" });
		const live = (await getLivePanelData(ctx.env, boss, { activity: {} })) as { errors: Record<string, string>; activity?: unknown };
		expect(live.activity).toBeUndefined();
		expect(live.errors.activity).toMatch(/Aktivitas sedang ditutup oleh admin\. Perawatan/);
	});
});
