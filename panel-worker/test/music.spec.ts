import { beforeEach, describe, expect, it, vi } from "vitest";

const turso = vi.hoisted(() => ({ current: null as null | { d1: unknown; raw: import("node:sqlite").DatabaseSync } }));
vi.mock("../src/lib/turso", () => ({ getTurso: () => turso.current!.d1, tursoGeneration: () => 0 }));

import { adminSaveIntegrations, adminSaveMasterData } from "../src/api/master-data";
import { adminMusicHide, adminMusicSyncNow, getMusicList, musicMaintainTick, musicPlayed, searchMusic, searchMusicLocal } from "../src/api/music";
import { resetMusicLibraryFlag } from "../src/lib/music-library";
import { checkLogin } from "../src/api/auth";
import { setClosedMenus } from "../src/api/settings";
import { hashPassword } from "../src/lib/crypto";
import { resetIntegrationsCache } from "../src/lib/integrations";
import { resetMasterCache } from "../src/lib/master-data";
import { decodeEntities, isoDur, normalizeYoutube } from "../src/lib/music";
import { resetSysCache } from "../src/lib/settings";
import { fakeEnv, fakeTurso } from "./helpers/fake-env";

// Menu Musik (YouTube): Daftar Putar admin (Data Master), Cari Judul lewat YouTube Data API v3 resmi, akses dijaga di server.

let ctx: ReturnType<typeof fakeEnv>;
beforeEach(async () => {
	ctx = fakeEnv();
	turso.current = fakeTurso();
	resetMusicLibraryFlag();
	resetMasterCache();
	resetIntegrationsCache();
	resetSysCache();
	vi.unstubAllGlobals();
	for (const [u, p, r] of [["Boss", "pw-boss", "ADMIN"], ["Ani", "pw-ani", "OPERATOR"], ["Bot", "pw-bot", "BOT"]] as const)
		ctx.db.prepare(`INSERT INTO users (username, username_lc, password_hash, role, status) VALUES (?, ?, ?, ?, 'AKTIF')`).run(u, u.toLowerCase(), await hashPassword(p), r);
});
const tok = async (u: string, p: string) => ((await checkLogin(ctx.env, u, p, "")) as { sessionToken: string }).sessionToken;
const err = async (p: Promise<unknown>) => p.then(() => "", (e: Error) => e.message);
const V = "dQw4w9WgXcQ";

describe("normalizeYoutube", () => {
	it("menerima video, youtu.be, shorts, YouTube Music, playlist; membuang query pelacak", () => {
		const w = "https://www.youtube.com/watch?v=" + V;
		for (const ok of [w, `https://youtube.com/watch?v=${V}&t=42s&si=abc`, `https://m.youtube.com/watch?v=${V}`, `https://music.youtube.com/watch?v=${V}&list=RDAMVM`, `https://youtu.be/${V}?si=zz`, `https://www.youtube.com/shorts/${V}`, `https://www.youtube.com/embed/${V}`])
			expect(normalizeYoutube(ok), ok).toBe(w);
		expect(normalizeYoutube("https://www.youtube.com/playlist?list=PLx0sYbCqOb8TBPRdmBHs5Iftvv9TPboYG&si=1")).toBe("https://www.youtube.com/playlist?list=PLx0sYbCqOb8TBPRdmBHs5Iftvv9TPboYG");
		expect(normalizeYoutube("https://music.youtube.com/playlist?list=OLAK5uy_abcdefghijk")).toBe("https://www.youtube.com/playlist?list=OLAK5uy_abcdefghijk");
	});
	it("menolak host lain, http, kredensial/port, ID salah, halaman bukan video", () => {
		for (const bad of [
			"", V, "http://www.youtube.com/watch?v=" + V, "https://evil.com/watch?v=" + V, "https://youtube.com.evil.com/watch?v=" + V, "https://notyoutube.com/watch?v=" + V,
			"https://u:p@www.youtube.com/watch?v=" + V, "https://www.youtube.com:444/watch?v=" + V, "https://www.youtube.com/watch?v=short", "https://www.youtube.com/watch?v=" + V + "x",
			"https://www.youtube.com/watch?v=<script>aa", "https://www.youtube.com/@artis", "https://www.youtube.com/channel/UCabc", "https://www.youtube.com/results?search_query=a",
			"https://www.youtube.com/playlist?list=<x>", "https://youtu.be/a/b", "javascript:alert(1)", "https://www.youtube.com/watch?v=" + V + " x",
		]) expect(normalizeYoutube(bad), bad).toBeNull();
	});
	it("decodeEntities & isoDur", () => {
		expect(decodeEntities("Tom &amp; Jerry &#39;Live&#39; &quot;HD&quot; &lt;3 &#x2764;")).toBe(`Tom & Jerry 'Live' "HD" <3 ❤`);
		expect(isoDur("PT3M45S")).toBe(225);
		expect(isoDur("PT1H2M3S")).toBe(3723);
		expect(isoDur("P1D")).toBe(0);
	});
});

describe("Data Master > Daftar Putar Musik (YouTube)", () => {
	it("admin menyimpan (link dibakukan), operator membaca; bawaan kosong dan bisa dikembalikan", async () => {
		const boss = await tok("Boss", "pw-boss"), ani = await tok("Ani", "pw-ani");
		expect(await getMusicList(ctx.env, ani)).toEqual({ success: true, items: [], searchReady: false, played: [], libraryCount: 0, searchLeft: 15 });
		const r = (await adminSaveMasterData(ctx.env, boss, "md_music_yt", [["Santai", `https://youtu.be/${V}?si=1`], ["Playlist", "https://music.youtube.com/playlist?list=OLAK5uy_abcdefghijk"]])) as { success: boolean };
		expect(r.success).toBe(true);
		expect(await getMusicList(ctx.env, ani)).toMatchObject({ items: [{ name: "Santai", url: "https://www.youtube.com/watch?v=" + V }, { name: "Playlist", url: "https://www.youtube.com/playlist?list=OLAK5uy_abcdefghijk" }] });
		await adminSaveMasterData(ctx.env, boss, "md_music_yt", null);
		expect(await getMusicList(ctx.env, ani)).toMatchObject({ items: [] });
	});
	it("data tidak valid ditolak, daftar lama tetap; hanya ADMIN yang boleh mengubah", async () => {
		const boss = await tok("Boss", "pw-boss"), ani = await tok("Ani", "pw-ani");
		await adminSaveMasterData(ctx.env, boss, "md_music_yt", [["Lama", "https://www.youtube.com/watch?v=" + V]]);
		const bad = async (v: unknown) => (await adminSaveMasterData(ctx.env, boss, "md_music_yt", v)) as { success: boolean; message: string };
		expect(await bad([["X", "https://soundcloud.com/a/b"]])).toMatchObject({ success: false, message: expect.stringMatching(/tidak valid.*YouTube/) });
		expect(await bad([["", "https://youtu.be/" + V]])).toMatchObject({ success: false, message: expect.stringMatching(/Nama lagu/) });
		expect(await bad([["A", "https://youtu.be/" + V], ["B", "https://www.youtube.com/watch?v=" + V + "&t=3"]])).toMatchObject({ success: false, message: expect.stringMatching(/sudah ada/) });
		expect(await bad(Array.from({ length: 61 }, (_, i) => ["L" + i, "https://youtu.be/" + String(i).padStart(11, "a")]))).toMatchObject({ success: false, message: expect.stringMatching(/Maksimal 60/) });
		expect(await getMusicList(ctx.env, ani)).toMatchObject({ items: [{ name: "Lama" }] });
		expect(await err(adminSaveMasterData(ctx.env, ani, "md_music_yt", []))).toMatch(/ADMIN/);
	});
});

describe("Akses menu Musik", () => {
	it("BOT ditolak; Akses Menu tanpa Musik ditolak; Tutup Menu berlaku untuk OPERATOR dan ADMIN", async () => {
		const boss = await tok("Boss", "pw-boss"), ani = await tok("Ani", "pw-ani"), bot = await tok("Bot", "pw-bot");
		expect(await err(getMusicList(ctx.env, bot))).toMatch(/BOT/);
		expect(await err(searchMusic(ctx.env, bot, "lagu"))).toMatch(/BOT/);
		ctx.db.prepare(`UPDATE users SET menus = ? WHERE username_lc = 'ani'`).run(JSON.stringify(["result"]));
		expect(await err(getMusicList(ctx.env, ani))).toMatch(/Menu Musik tidak diizinkan/);
		ctx.db.prepare(`UPDATE users SET menus = '' WHERE username_lc = 'ani'`).run();
		await setClosedMenus(ctx.env, boss, ["music"], "Jam kerja");
		for (const t of [ani, boss]) expect(await err(searchMusic(ctx.env, t, "lagu"))).toMatch(/Menu Musik sedang ditutup oleh admin\. Jam kerja/);
	});
});

describe("Cari Judul (YouTube Data API v3, fetch ditiru)", () => {
	type Call = { url: string; init?: RequestInit };
	const KEY = "AIzaSyTESTKEY_abcdefghijklmnopqrstuvw";
	const mock = (handler: (c: Call) => Response) => {
		const calls: Call[] = [];
		vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => { const c = { url: String(url), init }; calls.push(c); return handler(c); }));
		return calls;
	};
	const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "Content-Type": "application/json" } });
	const item = (id: string, title: string, extra: Record<string, unknown> = {}) => ({ id: { kind: "youtube#video", videoId: id }, snippet: { title, channelTitle: "Artis &amp; Band", liveBroadcastContent: "none", thumbnails: { medium: { url: `https://i.ytimg.com/vi/${id}/mqdefault.jpg` } }, ...extra } });
	const happy = (c: Call) => c.url.includes("/search?")
		? json({ items: [item("AAAAAAAAAAA", "Lagu &#39;Satu&#39;"), item("BBBBBBBBBBB", "Live Now", { liveBroadcastContent: "live" }), { id: { videoId: "bad" }, snippet: {} }, item("CCCCCCCCCCC", "Tidak Boleh Tanam", { thumbnails: { medium: { url: "javascript:x" } } }), item("DDDDDDDDDDD", "Tanpa Detail")] })
		: json({ items: [{ id: "AAAAAAAAAAA", contentDetails: { duration: "PT3M5S" }, status: { embeddable: true } }, { id: "CCCCCCCCCCC", contentDetails: { duration: "PT4M" }, status: { embeddable: false } }] });
	const setup = async () => {
		const boss = await tok("Boss", "pw-boss"), ani = await tok("Ani", "pw-ani");
		expect(((await adminSaveIntegrations(ctx.env, boss, { int_yt_api_key: KEY })) as { success: boolean }).success).toBe(true);
		return { boss, ani };
	};

	it("tanpa API key: pesan jelas, tidak memanggil Google", async () => {
		const ani = await tok("Ani", "pw-ani");
		const calls = mock(() => json({}));
		expect(await searchMusic(ctx.env, ani, "lofi")).toEqual({ success: false, message: expect.stringMatching(/YouTube API key di Admin > Integrasi/) });
		expect(calls).toHaveLength(0);
	});

	it("API key salah format ditolak di Integrasi; kode negara divalidasi", async () => {
		const boss = await tok("Boss", "pw-boss");
		expect(await adminSaveIntegrations(ctx.env, boss, { int_yt_api_key: "pendek" })).toMatchObject({ success: false });
		expect(await adminSaveIntegrations(ctx.env, boss, { int_yt_region: "indonesia" })).toMatchObject({ success: false });
	});

	it("pencarian: key di header (bukan URL), kategori Musik + embeddable + region; hasil disaring, judul di-decode, durasi diisi; cache; kuota dihitung untuk admin", async () => {
		const { boss, ani } = await setup();
		expect(await getMusicList(ctx.env, ani)).toMatchObject({ searchReady: true });
		expect(await getMusicList(ctx.env, ani)).not.toHaveProperty("quotaUsed");
		const calls = mock(happy);
		const r = await searchMusic(ctx.env, ani, "  lagu   & cinta ");
		expect(r).toEqual({ success: true, items: [
			{ title: "Lagu 'Satu'", artist: "Artis & Band", url: "https://www.youtube.com/watch?v=AAAAAAAAAAA", thumb: "https://i.ytimg.com/vi/AAAAAAAAAAA/mqdefault.jpg", duration: 185 },
			{ title: "Tanpa Detail", artist: "Artis & Band", url: "https://www.youtube.com/watch?v=DDDDDDDDDDD", thumb: "https://i.ytimg.com/vi/DDDDDDDDDDD/mqdefault.jpg", duration: 0 },
		], searchLeft: 14 });
		const [s, v] = calls;
		const u = new URL(s.url);
		expect(u.origin + u.pathname).toBe("https://www.googleapis.com/youtube/v3/search");
		expect(Object.fromEntries(u.searchParams)).toEqual({ part: "snippet", type: "video", videoCategoryId: "10", videoEmbeddable: "true", videoSyndicated: "true", maxResults: "20", q: "lagu & cinta", safeSearch: "moderate", regionCode: "ID" });
		expect(s.url).not.toContain(KEY);
		expect((s.init?.headers as Record<string, string>)["X-Goog-Api-Key"]).toBe(KEY);
		expect(v.url).toBe("https://www.googleapis.com/youtube/v3/videos?part=contentDetails,status&id=AAAAAAAAAAA,CCCCCCCCCCC,DDDDDDDDDDD");
		expect(await searchMusic(ctx.env, ani, "LAGU & CINTA")).toMatchObject({ success: true, cached: true });
		expect(calls).toHaveLength(2);
		const a = (await searchMusic(ctx.env, boss, "lagu lain")) as { quotaUsed: number };
		expect(a.quotaUsed).toBe(202);
		expect(await getMusicList(ctx.env, boss)).toMatchObject({ quotaUsed: 202 });
	});

	it("galat Google diterjemahkan (kuota habis, key ditolak, API belum aktif); gagal ambil durasi tidak menggagalkan", async () => {
		const { ani } = await setup();
		mock(() => json({ error: { code: 403, errors: [{ reason: "quotaExceeded" }] } }, 403));
		expect(await searchMusic(ctx.env, ani, "satu")).toEqual({ success: false, message: expect.stringMatching(/Kuota harian.*14:00-15:00 WIB/) });
		mock(() => json({ error: { code: 400, errors: [{ reason: "badRequest" }], message: "API key not valid" } }, 400));
		expect(await searchMusic(ctx.env, ani, "dua")).toMatchObject({ message: expect.stringMatching(/menolak API key/) });
		mock(() => json({ error: { code: 403, errors: [{ reason: "accessNotConfigured" }] } }, 403));
		expect(await searchMusic(ctx.env, ani, "tiga")).toMatchObject({ message: expect.stringMatching(/belum diaktifkan/) });
		mock((c) => c.url.includes("/search?") ? json({ items: [item("AAAAAAAAAAA", "X")] }) : json({}, 500));
		expect(await searchMusic(ctx.env, ani, "empat")).toMatchObject({ success: true, items: [{ url: "https://www.youtube.com/watch?v=AAAAAAAAAAA", duration: 0 }] });
		expect(await searchMusic(ctx.env, ani, "a")).toMatchObject({ success: false, message: expect.stringMatching(/2-80/) });
	});

	it("API key tidak pernah dikirim ke browser", async () => {
		const { boss, ani } = await setup();
		mock(happy);
		for (const r of [await getMusicList(ctx.env, ani), await getMusicList(ctx.env, boss), await searchMusic(ctx.env, boss, "x y")]) expect(JSON.stringify(r)).not.toContain("AIzaSy");
	});

	it("Perpustakaan: hasil YouTube tersimpan di database & dipakai bersama (kata beda ejaan = sama), cari lokal gratis, jatah per akun", async () => {
		const { boss, ani } = await setup();
		const calls = mock(happy);
		await searchMusic(ctx.env, ani, "Lagu Cinta!");
		expect(calls).toHaveLength(2);
		// akun lain, ejaan lain -> dari database, tanpa memanggil Google dan tanpa memotong jatah
		ctx.db.prepare(`INSERT INTO users (username, username_lc, password_hash, role, status) VALUES ('Cici', 'cici', ?, 'OPERATOR', 'AKTIF')`).run(await hashPassword("pw-cici"));
		const cici = await tok("Cici", "pw-cici");
		expect(await searchMusic(ctx.env, cici, "  lagu   CINTA ")).toMatchObject({ success: true, cached: true, searchLeft: 15 });
		expect(calls).toHaveLength(2);
		// pencarian lokal: semua kata harus cocok, tanpa fetch
		expect(await searchMusicLocal(ctx.env, cici, "satu artis")).toMatchObject({ success: true, items: [{ title: "Lagu 'Satu'", artist: "Artis & Band", plays: 0 }] });
		expect(await searchMusicLocal(ctx.env, cici, "satu tidakada")).toMatchObject({ success: true, items: [] });
		expect(calls).toHaveLength(2);
		expect(await getMusicList(ctx.env, cici)).toMatchObject({ libraryCount: 2, searchLeft: 15 });
		// jatah habis -> ditolak jelas, admin tidak dibatasi
		ctx.db.prepare(`INSERT INTO settings (key, value) VALUES ('sys_music_user_daily', '1') ON CONFLICT(key) DO UPDATE SET value = excluded.value`).run();
		resetSysCache();
		expect(await searchMusic(ctx.env, ani, "lagu baru")).toMatchObject({ success: false, limited: true, searchLeft: 0, message: expect.stringMatching(/Jatah Cari di YouTube Anda hari ini sudah habis/) });
		expect(await searchMusic(ctx.env, boss, "lagu baru")).toMatchObject({ success: true });
		expect(await getMusicList(ctx.env, boss)).toMatchObject({ searchLeft: null });
	});

	it("Sudah Diputar: tiap putaran tercatat (link tempelan lewat oEmbed gratis), putar ulang <60 dtk tidak dobel, admin bisa menyembunyikan", async () => {
		const { boss, ani } = await setup();
		mock(happy);
		await searchMusic(ctx.env, ani, "lagu cinta");
		const oembed: string[] = [];
		mock((c) => {
			if (c.url.startsWith("https://www.youtube.com/oembed")) {
				oembed.push(c.url);
				if (c.url.includes("BLOCKEDVIDX")) return json({}, 401);
				return json({ title: "Judul Tempelan", author_name: "Channel X" });
			}
			return json({}, 500);
		});
		expect(await musicPlayed(ctx.env, ani, "https://youtu.be/AAAAAAAAAAA?si=1")).toMatchObject({ success: true, track: { title: "Lagu 'Satu'", plays: 1 } });
		expect(await musicPlayed(ctx.env, ani, "https://www.youtube.com/watch?v=AAAAAAAAAAA")).toMatchObject({ track: { plays: 1 } });
		expect(await musicPlayed(ctx.env, boss, "https://www.youtube.com/watch?v=AAAAAAAAAAA")).toMatchObject({ track: { plays: 2 } });
		expect(oembed).toHaveLength(0);
		expect(await musicPlayed(ctx.env, ani, "https://www.youtube.com/watch?v=ZZZZZZZZZZZ")).toMatchObject({ success: true, track: { title: "Judul Tempelan", artist: "Channel X", plays: 1, thumb: "https://i.ytimg.com/vi/ZZZZZZZZZZZ/mqdefault.jpg" } });
		expect(await musicPlayed(ctx.env, ani, "https://www.youtube.com/watch?v=BLOCKEDVIDX")).toMatchObject({ success: false, message: expect.stringMatching(/melarang diputar di luar YouTube/) });
		expect(await musicPlayed(ctx.env, ani, "https://www.youtube.com/playlist?list=PLx0sYbCqOb8TBPRdmBHs5Iftvv9TPboYG")).toEqual({ success: true, skipped: true });
		expect(await musicPlayed(ctx.env, ani, "https://evil.com/watch?v=AAAAAAAAAAA")).toMatchObject({ success: false });
		const list = (await getMusicList(ctx.env, ani)) as { played: { title: string; plays: number }[] };
		expect(list.played.map((t) => [t.title, t.plays])).toEqual([["Judul Tempelan", 1], ["Lagu 'Satu'", 2]]);
		// admin menyembunyikan -> hilang dari Sudah Diputar & cari lokal; operator tidak boleh
		await expect(adminMusicHide(ctx.env, ani, "AAAAAAAAAAA", true)).rejects.toThrow(/ADMIN/);
		expect(await adminMusicHide(ctx.env, boss, "AAAAAAAAAAA", true)).toMatchObject({ success: true });
		expect(((await getMusicList(ctx.env, ani)) as { played: unknown[] }).played).toHaveLength(1);
		expect(await searchMusicLocal(ctx.env, ani, "satu")).toMatchObject({ items: [] });
	});

	it("Sumber Perpustakaan: playlist diambil murah (playlistItems + videos), video tak bisa ditanam/privat/diblokir dibuang, kuota dicatat; cron tanpa key tidak memanggil apa pun", async () => {
		const boss = await tok("Boss", "pw-boss"), ani = await tok("Ani", "pw-ani");
		const calls0 = mock(() => json({}));
		await musicMaintainTick(ctx.env);
		expect(calls0).toHaveLength(0);
		expect(((await adminSaveIntegrations(ctx.env, boss, { int_yt_api_key: KEY })) as { success: boolean }).success).toBe(true);
		expect(await adminSaveMasterData(ctx.env, boss, "md_music_src", [["Bukan playlist", "https://youtu.be/AAAAAAAAAAA"]])).toMatchObject({ success: false, message: expect.stringMatching(/harus link PLAYLIST/) });
		expect(await adminSaveMasterData(ctx.env, boss, "md_music_src", [["Top Indo", "https://music.youtube.com/playlist?list=PLtopindo_0001"]])).toMatchObject({ success: true });
		const vid = (id: string, extra: Record<string, unknown> = {}) => ({ id, snippet: { title: "Lagu " + id.slice(0, 3), channelTitle: "Ch", liveBroadcastContent: "none", thumbnails: { medium: { url: `https://i.ytimg.com/vi/${id}/mqdefault.jpg` } } }, contentDetails: { duration: "PT3M" }, status: { embeddable: true, privacyStatus: "public" }, ...extra });
		const calls = mock((c) => {
			const u = new URL(c.url);
			if (u.pathname.endsWith("/playlistItems")) {
				expect(u.searchParams.get("playlistId")).toBe("PLtopindo_0001");
				return u.searchParams.get("pageToken") ? json({ items: [{ contentDetails: { videoId: "EEEEEEEEEEE" } }, { contentDetails: { videoId: "AAAAAAAAAAA" } }] })
					: json({ items: ["AAAAAAAAAAA", "BBBBBBBBBBB", "CCCCCCCCCCC", "DDDDDDDDDDD"].map((v) => ({ contentDetails: { videoId: v } })), nextPageToken: "NEXT1" });
			}
			if (u.pathname.endsWith("/videos")) return json({ items: [vid("AAAAAAAAAAA"), vid("BBBBBBBBBBB", { status: { embeddable: false, privacyStatus: "public" } }), vid("CCCCCCCCCCC", { contentDetails: { duration: "PT1M", regionRestriction: { blocked: ["ID"] } } }), vid("EEEEEEEEEEE", { status: { embeddable: true, privacyStatus: "private" } })] });
			return json({}, 404);
		});
		const r = (await adminMusicSyncNow(ctx.env, boss)) as { success: boolean; message: string; units: number; libraryCount: number; sources: { tracks: number }[] };
		expect(r).toMatchObject({ success: true, message: "Top Indo: 1 lagu", units: 3, libraryCount: 1, sources: [{ tracks: 1 }] });
		expect(calls.every((c) => !c.url.includes(KEY))).toBe(true);
		expect(await searchMusicLocal(ctx.env, ani, "lagu aaa")).toMatchObject({ items: [{ url: "https://www.youtube.com/watch?v=AAAAAAAAAAA", duration: 180 }] });
		expect(await getMusicList(ctx.env, boss)).toMatchObject({ quotaUsed: 3, sources: [{ name: "Top Indo", tracks: 1, error: "" }] });
		// cron: belum jatuh tempo -> tidak memanggil playlistItems lagi
		const n = calls.length;
		await musicMaintainTick(ctx.env);
		expect(calls.slice(n).filter((c) => c.url.includes("/playlistItems"))).toHaveLength(0);
		// playlist privat -> galat tersimpan, lagu lama tetap
		mock(() => json({ error: { code: 404 } }, 404));
		expect(await adminMusicSyncNow(ctx.env, boss)).toMatchObject({ message: expect.stringMatching(/Top Indo: gagal \(Playlist tidak ditemukan/) });
		expect(await getMusicList(ctx.env, boss)).toMatchObject({ libraryCount: 1, sources: [{ tracks: 1, error: expect.stringMatching(/tidak ditemukan/) }] });
	});
});
