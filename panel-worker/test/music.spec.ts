import { beforeEach, describe, expect, it, vi } from "vitest";

const turso = vi.hoisted(() => ({ current: null as null | { d1: unknown; raw: import("node:sqlite").DatabaseSync } }));
vi.mock("../src/lib/turso", () => ({ getTurso: () => turso.current!.d1, tursoGeneration: () => 0 }));

import { adminSaveMasterData } from "../src/api/master-data";
import { getMusicList } from "../src/api/music";
import { checkLogin } from "../src/api/auth";
import { setClosedMenus } from "../src/api/settings";
import { hashPassword } from "../src/lib/crypto";
import { resetMasterCache } from "../src/lib/master-data";
import { normalizeSoundcloud } from "../src/lib/music";
import { fakeEnv, fakeTurso } from "./helpers/fake-env";

// Menu Musik: daftar putar SoundCloud diatur admin (Data Master); hanya link soundcloud.com yang lolos; akses dijaga di server.

let ctx: ReturnType<typeof fakeEnv>;
turso.current = fakeTurso();
beforeEach(async () => {
	ctx = fakeEnv();
	resetMasterCache();
	for (const [u, p, r] of [["Boss", "pw-boss", "ADMIN"], ["Ani", "pw-ani", "OPERATOR"], ["Bot", "pw-bot", "BOT"]] as const)
		ctx.db.prepare(`INSERT INTO users (username, username_lc, password_hash, role, status) VALUES (?, ?, ?, ?, 'AKTIF')`).run(u, u.toLowerCase(), await hashPassword(p), r);
});
const tok = async (u: string, p: string) => ((await checkLogin(ctx.env, u, p, "")) as { sessionToken: string }).sessionToken;
const err = async (p: Promise<unknown>) => p.then(() => "", (e: Error) => e.message);

describe("normalizeSoundcloud", () => {
	it("menerima link soundcloud.com dan membuang query/hash pelacak", () => {
		expect(normalizeSoundcloud("https://soundcloud.com/forss/flickermood")).toBe("https://soundcloud.com/forss/flickermood");
		expect(normalizeSoundcloud("https://www.soundcloud.com/forss/sets/soulhack?si=abc123&utm_source=x#t=1")).toBe("https://soundcloud.com/forss/sets/soulhack");
		expect(normalizeSoundcloud("https://m.soundcloud.com/forss")).toBe("https://soundcloud.com/forss");
		expect(normalizeSoundcloud("  https://soundcloud.com/forss/secret-track/s-AbCd123  ")).toBe("https://soundcloud.com/forss/secret-track/s-AbCd123");
	});
	it("menolak host lain, skema bukan https, kredensial/port, spasi, path aneh, dan link pendek", () => {
		for (const bad of [
			"", "soundcloud.com/forss", "http://soundcloud.com/forss", "https://evil.com/soundcloud.com/forss", "https://soundcloud.com.evil.com/forss",
			"https://evilsoundcloud.com/forss", "https://user:pw@soundcloud.com/forss", "https://soundcloud.com:8443/forss", "https://soundcloud.com/",
			"https://soundcloud.com/for ss", "https://soundcloud.com/a/b/c/d/e/f", "javascript:alert(1)", "https://soundcloud.com/<script>", "https://on.soundcloud.com/AbC123",
			"https://w.soundcloud.com/player/?url=x", "https://soundcloud.com/" + "a".repeat(400),
		]) expect(normalizeSoundcloud(bad), bad).toBeNull();
	});
});

describe("Data Master > Daftar Putar Musik", () => {
	it("admin menyimpan daftar (link dibakukan), operator membaca; bawaan kosong dan bisa dikembalikan", async () => {
		const boss = await tok("Boss", "pw-boss"), ani = await tok("Ani", "pw-ani");
		expect(await getMusicList(ctx.env, ani)).toEqual({ success: true, items: [] });
		const r = (await adminSaveMasterData(ctx.env, boss, "md_music", [["Santai Sore", "https://www.soundcloud.com/forss/sets/soulhack?si=zz"], ["Semangat", "https://soundcloud.com/forss/flickermood"]])) as { success: boolean };
		expect(r.success).toBe(true);
		expect(await getMusicList(ctx.env, ani)).toEqual({ success: true, items: [{ name: "Santai Sore", url: "https://soundcloud.com/forss/sets/soulhack" }, { name: "Semangat", url: "https://soundcloud.com/forss/flickermood" }] });
		await adminSaveMasterData(ctx.env, boss, "md_music", null);
		expect(await getMusicList(ctx.env, ani)).toEqual({ success: true, items: [] });
	});
	it("data tidak valid ditolak dengan pesan jelas dan daftar lama tidak berubah", async () => {
		const boss = await tok("Boss", "pw-boss"), ani = await tok("Ani", "pw-ani");
		await adminSaveMasterData(ctx.env, boss, "md_music", [["Lama", "https://soundcloud.com/a/b"]]);
		const bad = async (v: unknown) => ((await adminSaveMasterData(ctx.env, boss, "md_music", v)) as { success: boolean; message: string });
		expect(await bad([["X", "https://evil.com/a"]])).toMatchObject({ success: false, message: expect.stringMatching(/tidak valid.*soundcloud\.com/) });
		expect(await bad([["X", "https://on.soundcloud.com/Abc"]])).toMatchObject({ success: false, message: expect.stringMatching(/on\.soundcloud\.com.*tidak didukung/) });
		expect(await bad([["", "https://soundcloud.com/a/c"]])).toMatchObject({ success: false, message: expect.stringMatching(/Nama lagu/) });
		expect(await bad([["A", "https://soundcloud.com/a/c"], ["B", "https://soundcloud.com/a/c?si=1"]])).toMatchObject({ success: false, message: expect.stringMatching(/sudah ada/) });
		expect(await bad(Array.from({ length: 41 }, (_, i) => ["L" + i, "https://soundcloud.com/a/t" + i]))).toMatchObject({ success: false, message: expect.stringMatching(/Maksimal 40/) });
		expect(await getMusicList(ctx.env, ani)).toEqual({ success: true, items: [{ name: "Lama", url: "https://soundcloud.com/a/b" }] });
	});
	it("hanya ADMIN yang boleh mengubah daftar", async () => {
		const ani = await tok("Ani", "pw-ani");
		expect(await err(adminSaveMasterData(ctx.env, ani, "md_music", []))).toMatch(/ADMIN/);
	});
});

describe("Akses menu Musik", () => {
	it("BOT ditolak; menu ditutup admin ditolak untuk OPERATOR dan ADMIN; akun dengan Akses Menu tanpa Musik ditolak", async () => {
		const boss = await tok("Boss", "pw-boss"), ani = await tok("Ani", "pw-ani"), bot = await tok("Bot", "pw-bot");
		expect(await err(getMusicList(ctx.env, bot))).toMatch(/BOT/);
		expect(await err(getMusicList(ctx.env, ani))).toBe("");
		ctx.db.prepare(`UPDATE users SET menus = ? WHERE username_lc = 'ani'`).run(JSON.stringify(["result"]));
		expect(await err(getMusicList(ctx.env, ani))).toMatch(/Menu Musik tidak diizinkan/);
		ctx.db.prepare(`UPDATE users SET menus = '' WHERE username_lc = 'ani'`).run();
		await setClosedMenus(ctx.env, boss, ["music"], "Jam kerja");
		for (const t of [ani, boss]) expect(await err(getMusicList(ctx.env, t))).toMatch(/Menu Musik sedang ditutup oleh admin\. Jam kerja/);
		await setClosedMenus(ctx.env, boss, [], "");
		expect(await err(getMusicList(ctx.env, ani))).toBe("");
	});
});
