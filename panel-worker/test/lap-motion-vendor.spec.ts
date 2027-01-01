import { beforeEach, describe, expect, it, vi } from "vitest";

const turso = vi.hoisted(() => ({ current: null as null | { d1: unknown; raw: import("node:sqlite").DatabaseSync } }));
vi.mock("../src/lib/turso", () => ({ getTurso: () => turso.current!.d1, tursoGeneration: () => 0 }));

import { lapGetConfig, lapGetResults, lapMotionVendorImport, lapSaveConfig } from "../src/api/lap";
import { checkLogin } from "../src/api/auth";
import { resetAutoInputTablesFlag } from "../src/lib/auto-input";
import { hashPassword } from "../src/lib/crypto";
import { normMotionCfg, resetLapAdminSiteForTest } from "../src/lib/lap";
import { fakeD1, fakeEnv } from "./helpers/fake-env";
import { loadMasterData, resetMasterCache } from "../src/lib/master-data";

// Lap Motion > Rekap Vendor (port skrip Google Sheets pemilik): konfigurasi vendor + hasil ringkasan API per vendor.

let env: Env;
let db: import("node:sqlite").DatabaseSync;

async function login(websites: string[]) {
	db.prepare(`INSERT INTO users (username, username_lc, password_hash, role, websites) VALUES ('Op','op',?, 'OPERATOR', ?)`).run(await hashPassword("pw"), JSON.stringify(websites));
	return ((await checkLogin(env, "Op", "pw", "")) as { sessionToken: string }).sessionToken;
}
const results = async (tok: string, w: string) =>
	JSON.parse(await ((await lapGetResults(env, tok, ["motionApiSum", "motionVendor", "motionErrDp", "motionWdDetail"], w)) as Response).text()).results;

beforeEach(async () => {
	turso.current = fakeD1(["turso_001_schema.sql"]);
	resetAutoInputTablesFlag();
	resetLapAdminSiteForTest();
	const f = fakeEnv();
	env = f.env;
	db = f.db;
	resetMasterCache();
	await loadMasterData(env);
});

describe("normMotionCfg", () => {
	it("hanya menyimpan nama, ID, status; membuang baris rusak dan ID kembar", () => {
		const { cfg, json } = normMotionCfg({
			gameId: "682e8b3daa0a12f996e44110",
			vendors: [
				{ n: "Vendor A", i: "101", a: true },
				{ n: "Vendor A lagi", i: "101" }, // ID kembar -> dibuang
				{ n: "Mati", i: "102", a: false },
				{ n: "Mati2", i: "104", a: "Nonaktif" },
				{ n: "", i: "105" }, { n: "Tanpa id", i: "" }, { n: "Id aneh", i: "a b" },
				{ n: "Lama", i: "103", d: "above", w: "create" }, // bentuk lama (d/w) tetap terbaca, d/w diabaikan
			],
		});
		expect(cfg.vendors).toEqual([
			{ n: "Vendor A", i: "101", a: true },
			{ n: "Mati", i: "102", a: false },
			{ n: "Mati2", i: "104", a: false },
			{ n: "Lama", i: "103", a: true },
		]);
		expect(JSON.parse(json).gameId).toBe("682e8b3daa0a12f996e44110");
	});
	it("Game ID asal-asalan ditolak; semua kosong = string kosong; JSON bisa dibaca ulang", () => {
		expect(normMotionCfg({ gameId: "x;drop table", vendors: [] })).toMatchObject({ json: "", cfg: { gameId: "" } });
		expect(normMotionCfg(normMotionCfg({ vendors: [{ n: "A", i: "1" }] }).json).cfg.vendors).toEqual([{ n: "A", i: "1", a: true }]);
	});
	it("maksimal 120 vendor", () => {
		const vendors = Array.from({ length: 150 }, (_, i) => ({ n: "V" + i, i: String(i + 1) }));
		expect(normMotionCfg({ vendors }).cfg.vendors).toHaveLength(120);
	});
});

describe("Setting Vendor Motion", () => {
	it("tersimpan per website, kembali ke browser, tidak menimpa bila tidak dikirim", async () => {
		const tok = await login(["HUGO", "FOLA"]);
		const v = [{ n: "A", i: "1", a: true }, { n: "B", i: "2", a: false }];
		await lapSaveConfig(env, tok, { adminSites: [{ website: "HUGO", motionCfg: { gameId: "", vendors: v } }] });
		let c = (await lapGetConfig(env, tok)) as { config: { adminSites: { website: string; motionCfg: { vendors: unknown[] } }[]; vendorDefault: unknown[] } };
		expect(c.config.adminSites.find((x) => x.website === "HUGO")!.motionCfg.vendors).toEqual(v);
		expect(c.config.adminSites.find((x) => x.website === "FOLA")!.motionCfg).toEqual({ gameId: "", vendors: [] });
		await lapSaveConfig(env, tok, { adminSites: [{ website: "HUGO", vendorIdMotion: "12" }] }); // tanpa motionCfg -> dipertahankan
		c = (await lapGetConfig(env, tok)) as typeof c;
		expect(c.config.adminSites.find((x) => x.website === "HUGO")!.motionCfg.vendors).toEqual(v);
		// daftar bawaan dari Data Master ikut dikirim (tanpa duplikat ID)
		const def = c.config.vendorDefault as [string, string][];
		expect(def.length).toBeGreaterThan(50);
		expect(new Set(def.map((r) => r[0])).size).toBe(def.length);
		expect(def.find((r) => r[1] === "Green")).toEqual(["67511a108d62c429e1ffa5c2", "Green"]);
	});
	it("isian umum (Semua website) juga tersimpan", async () => {
		const tok = await login(["HUGO"]);
		await lapSaveConfig(env, tok, { motionCfg: { gameId: "682e8b3daa0a12f996e44110", vendors: [{ n: "A", i: "1" }] } });
		const c = (await lapGetConfig(env, tok)) as { config: { motionCfg: { gameId: string; vendors: unknown[] } } };
		expect(c.config.motionCfg).toEqual({ gameId: "682e8b3daa0a12f996e44110", vendors: [{ n: "A", i: "1", a: true }] });
	});
});

describe("lapMotionVendorImport", () => {
	const dep = (o: Record<string, unknown> = {}) => ({
		gameId: "g".repeat(24), failedPages: 2,
		total: { paidRecords: 10, paidAmount: 500000, createRecords: 12, createAmount: 600000, belowRecords: 6, belowAmount: 100000, aboveRecords: 4, aboveAmount: 400000 },
		vendors: [
			{ name: "A", vendorId: "1", cat: "below", paidRec: 4, paidAmt: 300000, createRec: 5, createAmt: 350000 },
			{ name: "A", vendorId: "1", cat: "above", paidRec: 0, paidAmt: 0, createRec: 0, createAmt: 0 },
			{ name: "B", vendorId: "2", cat: "below", paidRec: "Err 403", paidAmt: "Err 403", createRec: "Timeout", createAmt: "Timeout" },
		],
		errRows: [{ vendor: "A", user: "u1", refNo: "R1", amount: 50000, createdAt: "2026-10-24 01:00:00", paidAt: "2026-10-25 01:00:00", note: "Beda Tanggal (2026-10-24 vs 2026-10-25)" }],
		...o,
	});
	it("Deposit lalu Withdraw: baris vendor dipisah per kategori; detail tersimpan; galat Motion tampil apa adanya (bukan 0); per website terpisah", async () => {
		const tok = await login(["HUGO", "FOLA"]);
		const r1 = await lapMotionVendorImport(env, tok, "2026-10-24", "2026-10-24", "HUGO", "deposit", dep());
		expect(r1).toMatchObject({ success: true, vendors: 3, detail: 1, failed: 2, part: "deposit", website: "HUGO" });
		await lapMotionVendorImport(env, tok, "2026-10-24", "2026-10-24", "HUGO", "withdraw", {
			total: { wdRecords: 3, wdAmount: 90000 },
			vendors: [{ name: "A", vendorId: "1", cat: "wd", paidRec: 3, paidAmt: 90000, createRec: 2, createAmt: 70000 }],
			wdRows: [{ vendor: "A", user: "u9", refNo: "W1", bank: "BCA", rekNo: "123", rekName: "Budi", amount: 90000, createdAt: "2026-10-24 02:00:00", payout: "x - SUCCESS" }],
		});
		const h = await results(tok, "HUGO");
		expect(h.motionApiSum[0]).toMatchObject({ paidRecords: 10, paidAmount: 500000, belowAmount: 100000, aboveAmount: 400000, wdRecords: 3, wdAmount: 90000, failedDp: 2, range: "2026-10-24|2026-10-24" });
		// Withdraw tidak menghapus baris deposit, dan sebaliknya
		expect((h.motionVendor as { cat: string }[]).map((r) => r.cat)).toEqual(["below", "above", "below", "wd"]);
		expect(h.motionVendor[2]).toMatchObject({ name: "B", paidRec: "Err 403", createAmt: "Timeout" });
		expect(h.motionVendor[3]).toMatchObject({ cat: "wd", paidAmt: 90000, createAmt: 70000 });
		expect(h.motionErrDp).toEqual([{ vendor: "A", user: "u1", refNo: "R1", amount: 50000, createdAt: "2026-10-24 01:00:00", paidAt: "2026-10-25 01:00:00", note: "Beda Tanggal (2026-10-24 vs 2026-10-25)" }]);
		expect(h.motionWdDetail[0]).toMatchObject({ user: "u9", bank: "BCA", amount: 90000 });
		expect((await results(tok, "FOLA")).motionVendor).toBeUndefined();
	});
	it("tarik ulang Deposit mengganti baris lama (vendor yang dihapus tidak tertinggal)", async () => {
		const tok = await login(["HUGO"]);
		await lapMotionVendorImport(env, tok, "2026-10-24", "2026-10-24", "HUGO", "deposit", dep());
		await lapMotionVendorImport(env, tok, "2026-10-25", "2026-10-25", "HUGO", "deposit", dep({ vendors: [{ name: "C", vendorId: "3", cat: "above", paidRec: 1, paidAmt: 5, createRec: 1, createAmt: 5 }, { name: "X", vendorId: "9", cat: "wd", paidRec: 1, paidAmt: 1, createRec: 1, createAmt: 1 }] }));
		const h = await results(tok, "HUGO");
		expect((h.motionVendor as { name: string }[]).map((r) => r.name)).toEqual(["C"]); // baris 'wd' nyasar di bagian deposit diabaikan
	});
	it("menolak tanggal/bagian tidak valid, dan butuh sesi sah", async () => {
		const tok = await login(["HUGO"]);
		expect(await lapMotionVendorImport(env, tok, "besok", "2026-10-24", "HUGO", "deposit", {})).toMatchObject({ success: false });
		expect(await lapMotionVendorImport(env, tok, "2026-10-24", "2026-10-24", "HUGO", "lainnya", {})).toMatchObject({ success: false });
		await expect(lapMotionVendorImport(env, "token-palsu", "2026-10-24", "2026-10-24", "HUGO", "deposit", {})).rejects.toThrow();
	});
});
