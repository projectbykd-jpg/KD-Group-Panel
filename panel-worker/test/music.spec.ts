import { beforeEach, describe, expect, it, vi } from "vitest";

const turso = vi.hoisted(() => ({ current: null as null | { d1: unknown; raw: import("node:sqlite").DatabaseSync } }));
vi.mock("../src/lib/turso", () => ({ getTurso: () => turso.current!.d1, tursoGeneration: () => 0 }));

import { adminSaveMasterData } from "../src/api/master-data";
import { getMusicList, resetMusicSearchCache, searchMusic } from "../src/api/music";
import { adminSaveIntegrations } from "../src/api/master-data";
import { resetIntegrationsCache } from "../src/lib/integrations";
import { resetSysCache } from "../src/lib/settings";
import { checkLogin } from "../src/api/auth";
import { setClosedMenus } from "../src/api/settings";
import { hashPassword } from "../src/lib/crypto";
import { resetMasterCache } from "../src/lib/master-data";
import { normalizeSoundcloud, resetSoundcloudToken } from "../src/lib/music";
import { fakeEnv, fakeTurso } from "./helpers/fake-env";

// Menu Musik: daftar putar SoundCloud diatur admin (Data Master); hanya link soundcloud.com yang lolos; akses dijaga di server.

let ctx: ReturnType<typeof fakeEnv>;
turso.current = fakeTurso();
beforeEach(async () => {
	ctx = fakeEnv();
	resetMasterCache();
	resetIntegrationsCache();
	resetSysCache();
	resetSoundcloudToken();
	resetMusicSearchCache();
	vi.unstubAllGlobals();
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
		expect(await getMusicList(ctx.env, ani)).toEqual({ success: true, items: [], searchReady: false });
		const r = (await adminSaveMasterData(ctx.env, boss, "md_music", [["Santai Sore", "https://www.soundcloud.com/forss/sets/soulhack?si=zz"], ["Semangat", "https://soundcloud.com/forss/flickermood"]])) as { success: boolean };
		expect(r.success).toBe(true);
		expect(await getMusicList(ctx.env, ani)).toMatchObject({ success: true, items: [{ name: "Santai Sore", url: "https://soundcloud.com/forss/sets/soulhack" }, { name: "Semangat", url: "https://soundcloud.com/forss/flickermood" }] });
		await adminSaveMasterData(ctx.env, boss, "md_music", null);
		expect(await getMusicList(ctx.env, ani)).toMatchObject({ success: true, items: [] });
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
		expect(await getMusicList(ctx.env, ani)).toMatchObject({ success: true, items: [{ name: "Lama", url: "https://soundcloud.com/a/b" }] });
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

describe("Cari Judul (API resmi SoundCloud, fetch ditiru)", () => {
	type Call = { url: string; init?: RequestInit };
	const track = (over: Record<string, unknown> = {}) => ({ title: "Lagu Satu", permalink_url: "https://soundcloud.com/artis/lagu-satu", artwork_url: "https://i1.sndcdn.com/artworks-abc-large.jpg", duration: 185000, user: { username: "Artis" }, ...over });
	const mock = (handler: (c: Call) => Response) => {
		const calls: Call[] = [];
		vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => { const c = { url: String(url), init }; calls.push(c); return handler(c); }));
		return calls;
	};
	const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
	const setup = async () => {
		const boss = await tok("Boss", "pw-boss"), ani = await tok("Ani", "pw-ani");
		const r = (await adminSaveIntegrations(ctx.env, boss, { int_sc_client_id: "cid-12345678", int_sc_client_secret: "csecret-12345678" })) as { success: boolean };
		expect(r.success).toBe(true);
		return { boss, ani };
	};

	it("belum diisi admin -> pesan jelas, tanpa memanggil SoundCloud; getMusicList memberi tahu searchReady", async () => {
		const ani = await tok("Ani", "pw-ani");
		const calls = mock(() => json({}));
		expect(await searchMusic(ctx.env, ani, "lofi")).toEqual({ success: false, message: expect.stringMatching(/Admin > Integrasi/) });
		expect(calls).toHaveLength(0);
		expect(await getMusicList(ctx.env, ani)).toMatchObject({ searchReady: false });
	});

	it("token client-credentials diminta sekali (Basic), pencarian memakai OAuth + q di-encode; hasil disaring & dipetakan; query sama memakai cache", async () => {
		const { ani } = await setup();
		expect(await getMusicList(ctx.env, ani)).toMatchObject({ searchReady: true });
		const calls = mock((c) => c.url.startsWith("https://secure.soundcloud.com/oauth/token")
			? json({ access_token: "TOK1", expires_in: 3600 })
			: json({ collection: [track(), track({ title: "Jahat", permalink_url: "https://evil.com/x" }), track({ title: "Tanpa Gambar", permalink_url: "https://soundcloud.com/artis/dua?si=1", artwork_url: "javascript:alert(1)", user: {} })] }));
		const r = (await searchMusic(ctx.env, ani, "  lagu   & cinta ")) as { success: boolean; items: unknown[] };
		expect(r).toEqual({ success: true, items: [
			{ title: "Lagu Satu", artist: "Artis", url: "https://soundcloud.com/artis/lagu-satu", artwork: "https://i1.sndcdn.com/artworks-abc-large.jpg", duration: 185000 },
			{ title: "Tanpa Gambar", artist: "", url: "https://soundcloud.com/artis/dua", artwork: "", duration: 185000 },
		] });
		expect(calls).toHaveLength(2);
		const [t, q] = calls;
		expect(t.init?.method).toBe("POST");
		expect((t.init?.headers as Record<string, string>).Authorization).toBe("Basic " + btoa("cid-12345678:csecret-12345678"));
		expect(String(t.init?.body)).toBe("grant_type=client_credentials");
		expect(q.url).toBe("https://api.soundcloud.com/tracks?q=lagu%20%26%20cinta&limit=20&access=playable&linked_partitioning=true");
		expect((q.init?.headers as Record<string, string>).Authorization).toBe("OAuth TOK1");
		// query sama (beda spasi/huruf) -> dari cache, tanpa panggilan baru
		expect(await searchMusic(ctx.env, ani, "LAGU & CINTA")).toMatchObject({ success: true, cached: true });
		// query lain -> token dipakai ulang (hanya 1 panggilan pencarian)
		await searchMusic(ctx.env, ani, "lofi");
		expect(calls.map((c) => c.url.split("?")[0])).toEqual(["https://secure.soundcloud.com/oauth/token", "https://api.soundcloud.com/tracks", "https://api.soundcloud.com/tracks"]);
	});

	it("token disimpan bersama (isolate baru tidak meminta token lagi); 401 saat mencari -> token baru lalu dicoba sekali lagi", async () => {
		const { ani } = await setup();
		let n = 0;
		const calls = mock((c) => c.url.includes("/oauth/token") ? json({ access_token: "TOK" + ++n, expires_in: 3600 }) : json({ collection: [track()] }));
		await searchMusic(ctx.env, ani, "satu");
		resetSoundcloudToken(); // seolah isolate lain: memori kosong, token dibaca dari settings
		await searchMusic(ctx.env, ani, "dua");
		expect(calls.filter((c) => c.url.includes("/oauth/token"))).toHaveLength(1);
		const calls2 = mock((c) => c.url.includes("/oauth/token") ? json({ access_token: "TOK-BARU", expires_in: 3600 }) : (c.init?.headers as Record<string, string>).Authorization === "OAuth TOK-BARU" ? json({ collection: [track()] }) : json({}, 401));
		expect(await searchMusic(ctx.env, ani, "tiga")).toMatchObject({ success: true, items: [{ title: "Lagu Satu" }] });
		expect(calls2.map((c) => c.url.split("?")[0])).toEqual(["https://api.soundcloud.com/tracks", "https://secure.soundcloud.com/oauth/token", "https://api.soundcloud.com/tracks"]);
	});

	it("galat diterjemahkan jadi pesan jelas; input pendek/panjang ditolak; BOT ditolak", async () => {
		const { ani } = await setup();
		mock(() => json({ error: "invalid_client" }, 401));
		expect(await searchMusic(ctx.env, ani, "lofi")).toEqual({ success: false, message: expect.stringMatching(/menolak Client ID\/Secret/) });
		mock((c) => c.url.includes("/oauth/token") ? json({ access_token: "T", expires_in: 3600 }) : json({}, 429));
		expect(await searchMusic(ctx.env, ani, "lofi dua")).toEqual({ success: false, message: expect.stringMatching(/Batas pencarian/) });
		expect(await searchMusic(ctx.env, ani, "a")).toMatchObject({ success: false, message: expect.stringMatching(/2-80/) });
		expect(await searchMusic(ctx.env, ani, "x".repeat(81))).toMatchObject({ success: false });
		const bot = await tok("Bot", "pw-bot");
		expect(await err(searchMusic(ctx.env, bot, "lofi"))).toMatch(/BOT/);
	});

	it("Client Secret tidak pernah dikirim ke browser lewat getMusicList", async () => {
		const { ani } = await setup();
		expect(JSON.stringify(await getMusicList(ctx.env, ani))).not.toMatch(/csecret|cid-1234/);
	});
});
