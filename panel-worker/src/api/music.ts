// Menu Musik: Layar Musik (embed YouTube) + Daftar Putar admin + Perpustakaan Lagu (database) + Cari di YouTube (API v3 resmi).
// Hemat kuota: cari di Perpustakaan dulu (gratis), hasil Cari di YouTube disimpan bersama di database, jatah per akun per hari,
// setiap lagu yang diputar masuk "Sudah Diputar" (bisa diputar ulang walau kuota habis).
import { requireSession } from "./auth";
import { loadMasterData } from "../lib/master-data";
import { loadIntegrations, youtubeCfg } from "../lib/integrations";
import { getSys } from "../lib/settings";
import { MUSIC_LIST, normalizeYoutube, normQ, youtubeSearch } from "../lib/music";
import { libraryCount, listSources, maintainLibrary, qcacheGet, qcacheSet, recentPlayed, recordPlay, searchLibrary, setHidden, upsertTracks, usageGet, usageInc } from "../lib/music-library";
import { logActivity } from "../lib/activity";

const QUOTA_KEY = "yt_quota_day";
const SEARCH_UNITS = 101; // search (100) + videos (1)

/** Tanggal kuota YouTube = hari di zona Pasifik (kuota pulih tengah malam PT). Cukup pakai UTC-8 (selisih 1 jam saat DST tidak masalah untuk perkiraan). */
function quotaDay(now = Date.now()): string {
	return new Date(now - 8 * 3600e3).toISOString().slice(0, 10);
}

async function quotaUsed(env: Env): Promise<number> {
	const row = await env.DB.prepare(`SELECT value FROM settings WHERE key = ?`).bind(QUOTA_KEY).first<{ value: string }>();
	try {
		const v = row ? (JSON.parse(row.value) as { day: string; units: number }) : null;
		return v && v.day === quotaDay() ? Number(v.units) || 0 : 0;
	} catch {
		return 0;
	}
}

async function addQuota(env: Env, units: number): Promise<number> {
	const used = (await quotaUsed(env)) + units;
	if (units > 0) await env.DB.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(QUOTA_KEY, JSON.stringify({ day: quotaDay(), units: used })).run();
	return used;
}

const isAdmin = (s: { profile: { role: string } }) => s.profile.role === "ADMIN";

/** Sisa jatah Cari di YouTube akun ini hari ini (null = tanpa batas). */
async function searchLeft(env: Env, s: { profile: { role: string; username: string } }): Promise<number | null> {
	if (isAdmin(s)) return null;
	const lim = await getSys(env, "sys_music_user_daily");
	if (!lim) return null;
	return Math.max(0, lim - (await usageGet(env, s.profile.username)));
}

export async function getMusicList(env: Env, token: string) {
	const s = await requireSession(env, token, { menu: "music" });
	await Promise.all([loadMasterData(env), loadIntegrations(env)]);
	const showPlayed = await getSys(env, "sys_music_played_show");
	const [played, count, left] = await Promise.all([recentPlayed(env, showPlayed), libraryCount(env), searchLeft(env, s)]);
	const res: Record<string, unknown> = { success: true, items: MUSIC_LIST.map(([name, url]) => ({ name, url })), searchReady: !!youtubeCfg().apiKey, played, libraryCount: count, searchLeft: left };
	if (isAdmin(s)) {
		res.quotaUsed = await quotaUsed(env);
		res.sources = await listSources(env);
	}
	return res;
}

const cleanQ = (query: unknown) => String(query ?? "").replace(/\s+/g, " ").trim();

/** Cari di Perpustakaan Lagu (gratis, tanpa kuota). */
export async function searchMusicLocal(env: Env, token: string, query: unknown) {
	await requireSession(env, token, { menu: "music" });
	const q = cleanQ(query);
	if (q.length < 2 || q.length > 80) return { success: false, message: "Ketik judul/artis 2-80 karakter." };
	if (!normQ(q)) return { success: true, items: [] };
	const limit = await getSys(env, "sys_music_search_limit");
	return { success: true, items: await searchLibrary(env, q, Math.max(limit, 30)) };
}

/** Cari di YouTube (memakai kuota kecuali hasilnya sudah tersimpan). Hasil ikut masuk Perpustakaan. */
export async function searchMusic(env: Env, token: string, query: unknown) {
	const s = await requireSession(env, token, { menu: "music" });
	const q = cleanQ(query);
	if (q.length < 2 || q.length > 80) return { success: false, message: "Ketik judul/artis 2-80 karakter." };
	await loadIntegrations(env);
	const c = youtubeCfg();
	if (!c.apiKey) return { success: false, message: "Cari di YouTube belum aktif: admin perlu mengisi YouTube API key di Admin > Integrasi. Sementara itu cari di Perpustakaan, tab Sudah Diputar, atau tempel link YouTube." };
	const [limit, cacheDays] = await Promise.all([getSys(env, "sys_music_search_limit"), getSys(env, "sys_music_cache_days")]);
	const key = c.region + "|" + limit + "|" + (normQ(q) || q.toLowerCase());
	const hit = await qcacheGet(env, key, Math.min(30, cacheDays) * 86400e3);
	if (hit) return { success: true, items: hit, cached: true, searchLeft: await searchLeft(env, s) };
	const left = await searchLeft(env, s);
	if (left !== null && left <= 0) return { success: false, limited: true, searchLeft: 0, message: "Jatah Cari di YouTube Anda hari ini sudah habis (direset tengah malam WIB). Cari di Perpustakaan, putar dari tab Sudah Diputar / Daftar Putar, atau tempel link YouTube (tidak memakai jatah)." };
	try {
		const items = await youtubeSearch(c, q, limit);
		const used = await addQuota(env, SEARCH_UNITS);
		await Promise.all([qcacheSet(env, key, items), upsertTracks(env, items, "search"), isAdmin(s) ? Promise.resolve() : usageInc(env, s.profile.username)]);
		const out: Record<string, unknown> = { success: true, items, searchLeft: left === null ? null : left - 1 };
		if (isAdmin(s)) out.quotaUsed = used;
		return out;
	} catch (e) {
		return { success: false, message: e instanceof Error ? e.message : String(e) };
	}
}

/** Dipanggil saat sebuah video mulai diputar: masuk "Sudah Diputar" (playlist tidak dicatat). */
export async function musicPlayed(env: Env, token: string, url: unknown) {
	const s = await requireSession(env, token, { menu: "music" });
	const u = normalizeYoutube(url);
	if (!u) return { success: false, message: "Link YouTube tidak valid." };
	if (u.includes("/playlist?")) return { success: true, skipped: true };
	const r = await recordPlay(env, u.slice(-11), s.profile.username);
	return r.ok ? { success: true, track: r.track } : { success: false, message: r.message };
}

/** Admin: sembunyikan / tampilkan lagi sebuah lagu (mis. lagu tidak pantas). */
export async function adminMusicHide(env: Env, token: string, id: unknown, hidden: unknown) {
	const s = await requireSession(env, token, { admin: true });
	const vid = String(id ?? "");
	if (!/^[A-Za-z0-9_-]{11}$/.test(vid)) return { success: false, message: "ID video tidak valid." };
	const on = hidden !== false;
	await setHidden(env, vid, on);
	await logActivity(env, s.profile.username, "MUSIK", `${on ? "Sembunyikan" : "Tampilkan"} lagu ${vid}`, "BERHASIL", "");
	return { success: true, message: on ? "Lagu disembunyikan dari Perpustakaan & Sudah Diputar." : "Lagu ditampilkan lagi." };
}

/** Admin: sinkron playlist sumber sekarang (maks 2 per klik, paling lama dulu). */
export async function adminMusicSyncNow(env: Env, token: string) {
	await requireSession(env, token, { admin: true });
	await Promise.all([loadMasterData(env), loadIntegrations(env)]);
	const c = youtubeCfg();
	if (!c.apiKey) return { success: false, message: "Isi YouTube API key di Admin > Integrasi dulu." };
	const r = await maintainLibrary(env, c, { maxSources: 2, force: true });
	const used = await addQuota(env, r.units);
	const msg = r.synced.length ? r.synced.map((x) => x.name + ": " + (x.error ? "gagal (" + x.error + ")" : x.tracks + " lagu")).join(" | ") : "Belum ada playlist sumber. Tambahkan di Admin > Data Master > Sumber Perpustakaan Musik.";
	return { success: true, message: msg, units: r.units, quotaUsed: used, sources: await listSources(env), libraryCount: await libraryCount(env) };
}

/** Cron 5 menit: sinkron playlist yang jatuh tempo & penyegaran data. Tanpa API key / tanpa pekerjaan = tidak memanggil YouTube. */
export async function musicMaintainTick(env: Env): Promise<void> {
	await loadIntegrations(env);
	const c = youtubeCfg();
	if (!c.apiKey) return;
	if ((await quotaUsed(env)) > 9000) return; // sisakan kuota untuk pencarian user
	const r = await maintainLibrary(env, c, { maxSources: 2 });
	if (r.units) await addQuota(env, r.units);
}
