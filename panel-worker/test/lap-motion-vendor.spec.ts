import { beforeEach, describe, expect, it, vi } from "vitest";

const turso = vi.hoisted(() => ({ current: null as null | { d1: unknown; raw: import("node:sqlite").DatabaseSync } }));
vi.mock("../src/lib/turso", () => ({ getTurso: () => turso.current!.d1, tursoGeneration: () => 0 }));

import { lapGetConfig, lapGetResults, lapMotionVendorImport, lapSaveConfig } from "../src/api/lap";
import { checkLogin } from "../src/api/auth";
import { resetAutoInputTablesFlag } from "../src/lib/auto-input";
import { hashPassword } from "../src/lib/crypto";
import { normMotionCfg, resetLapAdminSiteForTest } from "../src/lib/lap";
import { fakeD1, fakeEnv } from "./helpers/fake-env";

// Lap Motion > Rekap Vendor (port skrip Google Sheets pemilik): konfigurasi vendor + hasil ringkasan API per vendor.

let env: Env;
let db: import("node:sqlite").DatabaseSync;

async function login(websites: string[]) {
	db.prepare(`INSERT INTO users (username, username_lc, password_hash, role, websites) VALUES ('Op','op',?, 'OPERATOR', ?)`).run(await hashPassword("pw"), JSON.stringify(websites));
	return ((await checkLogin(env, "Op", "pw", "")) as { sessionToken: string }).sessionToken;
}
const results = async (tok: string, w: string) =>
	JSON.parse(await ((await lapGetResults(env, tok, ["motionApiSum", "motionVendorDp", "motionVendorWd"], w)) as Response).text()).results;

beforeEach(() => {
	turso.current = fakeD1(["turso_001_schema.sql"]);
	resetAutoInputTablesFlag();
	resetLapAdminSiteForTest();
	const f = fakeEnv();
	env = f.env;
	db = f.db;
});

describe("normMotionCfg", () => {
	it("membaca baris 'nama | kategori | id', membuang baris rusak, menormalkan kategori", () => {
		const { cfg, json } = normMotionCfg({
			gameId: "682e8b3daa0a12f996e44110",
			dep: "Vendor A | Above 100k | 101\nVendor B | apa saja | 102\nrusak | tanpa id\nKosong | above | -\nId Aneh | above | a b",
			wd: "WD A | CREATE | 201\nWD B | paid | 202",
		});
		expect(cfg.dep).toEqual([{ n: "Vendor A", c: "above", i: "101" }, { n: "Vendor B", c: "below", i: "102" }]);
		expect(cfg.wd).toEqual([{ n: "WD A", c: "create", i: "201" }, { n: "WD B", c: "paid", i: "202" }]);
		expect(JSON.parse(json).gameId).toBe("682e8b3daa0a12f996e44110");
	});
	it("Game ID asal-asalan ditolak; semua kosong = string kosong; JSON lama bisa dibaca ulang", () => {
		expect(normMotionCfg({ gameId: "x;drop table", dep: "", wd: "" })).toMatchObject({ json: "", cfg: { gameId: "" } });
		const again = normMotionCfg(normMotionCfg({ dep: "A | above | 1" }).json);
		expect(again.cfg.dep).toEqual([{ n: "A", c: "above", i: "1" }]);
	});
	it("maksimal 40 vendor", () => {
		const dep = Array.from({ length: 60 }, (_, i) => `V${i} | above | ${i + 1}`).join("\n");
		expect(normMotionCfg({ dep }).cfg.dep).toHaveLength(40);
	});
});

describe("Setting Rekap Vendor", () => {
	it("tersimpan per website, kembali ke browser sebagai teks, tidak menimpa bila tidak dikirim", async () => {
		const tok = await login(["HUGO", "FOLA"]);
		await lapSaveConfig(env, tok, { adminSites: [{ website: "HUGO", motionCfg: { gameId: "", dep: "A | above | 1\nB | below | 2", wd: "W | create | 9" } }] });
		let c = (await lapGetConfig(env, tok)) as { config: { adminSites: { website: string; motionCfg: { dep: string; wd: string } }[] } };
		expect(c.config.adminSites.find((x) => x.website === "HUGO")!.motionCfg).toEqual({ gameId: "", dep: "A | above | 1\nB | below | 2", wd: "W | create | 9" });
		expect(c.config.adminSites.find((x) => x.website === "FOLA")!.motionCfg).toEqual({ gameId: "", dep: "", wd: "" });
		await lapSaveConfig(env, tok, { adminSites: [{ website: "HUGO", vendorIdMotion: "12" }] }); // tanpa motionCfg -> dipertahankan
		c = (await lapGetConfig(env, tok)) as typeof c;
		expect(c.config.adminSites.find((x) => x.website === "HUGO")!.motionCfg.dep).toBe("A | above | 1\nB | below | 2");
	});
	it("isian umum (Semua website) juga tersimpan", async () => {
		const tok = await login(["HUGO"]);
		await lapSaveConfig(env, tok, { motionCfg: { gameId: "682e8b3daa0a12f996e44110", dep: "A | above | 1", wd: "" } });
		const c = (await lapGetConfig(env, tok)) as { config: { motionCfg: { gameId: string; dep: string } } };
		expect(c.config.motionCfg).toMatchObject({ gameId: "682e8b3daa0a12f996e44110", dep: "A | above | 1" });
	});
});

describe("lapMotionVendorImport", () => {
	it("Deposit lalu Withdraw digabung di ringkasan yang sama; galat Motion tampil apa adanya (bukan 0); per website terpisah", async () => {
		const tok = await login(["HUGO", "FOLA"]);
		const dp = await lapMotionVendorImport(env, tok, "2026-10-24", "2026-10-24", "HUGO", "deposit", {
			gameId: "g".repeat(24),
			total: { paidRecords: 10, paidAmount: 500000, createRecords: 12, createAmount: 600000 },
			vendors: [{ name: "A", cat: "above", vendorId: "1", paid: 300000, create: 350000 }, { name: "B", cat: "x", vendorId: "2", paid: "Err 403", create: "Timeout" }],
		});
		expect(dp).toMatchObject({ success: true, vendors: 2, part: "deposit", website: "HUGO" });
		await lapMotionVendorImport(env, tok, "2026-10-24", "2026-10-24", "HUGO", "withdraw", {
			total: { wdRecords: 3, wdAmount: 90000 },
			vendors: [{ name: "W", cat: "create", vendorId: "9", records: 3, amount: 90000 }],
		});
		const h = await results(tok, "HUGO");
		expect(h.motionApiSum[0]).toMatchObject({ paidRecords: 10, paidAmount: 500000, createRecords: 12, wdRecords: 3, wdAmount: 90000, range: "2026-10-24|2026-10-24" });
		expect(h.motionVendorDp).toEqual([
			{ name: "A", cat: "above", vendorId: "1", paid: 300000, create: 350000 },
			{ name: "B", cat: "below", vendorId: "2", paid: "Err 403", create: "Timeout" },
		]);
		expect(h.motionVendorWd).toEqual([{ name: "W", cat: "create", vendorId: "9", records: 3, amount: 90000 }]);
		expect((await results(tok, "FOLA")).motionVendorDp).toBeUndefined();
	});
	it("menolak tanggal/bagian tidak valid, dan butuh sesi sah", async () => {
		const tok = await login(["HUGO"]);
		expect(await lapMotionVendorImport(env, tok, "besok", "2026-10-24", "HUGO", "deposit", {})).toMatchObject({ success: false });
		expect(await lapMotionVendorImport(env, tok, "2026-10-24", "2026-10-24", "HUGO", "lainnya", {})).toMatchObject({ success: false });
		await expect(lapMotionVendorImport(env, "token-palsu", "2026-10-24", "2026-10-24", "HUGO", "deposit", {})).rejects.toThrow();
	});
});
