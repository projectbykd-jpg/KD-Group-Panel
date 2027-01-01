// Menu Musik: Daftar Putar admin (Data Master) + Cari Judul lewat YouTube Data API v3 resmi.
import { requireSession } from "./auth";
import { loadMasterData } from "../lib/master-data";
import { loadIntegrations, youtubeCfg } from "../lib/integrations";
import { getSys } from "../lib/settings";
import { MUSIC_LIST, youtubeSearch, type MusicHit } from "../lib/music";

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
	await env.DB.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(QUOTA_KEY, JSON.stringify({ day: quotaDay(), units: used })).run();
	return used;
}

export async function getMusicList(env: Env, token: string) {
	const s = await requireSession(env, token, { menu: "music" });
	await Promise.all([loadMasterData(env), loadIntegrations(env)]);
	const res: Record<string, unknown> = { success: true, items: MUSIC_LIST.map(([name, url]) => ({ name, url })), searchReady: !!youtubeCfg().apiKey };
	if (s.profile.role === "ADMIN") res.quotaUsed = await quotaUsed(env);
	return res;
}

// Hasil kata kunci yang sama dipakai ulang (hemat kuota 10.000 unit/hari; satu pencarian ±101 unit).
const cache = new Map<string, { at: number; items: MusicHit[] }>();

export async function searchMusic(env: Env, token: string, query: unknown) {
	const s = await requireSession(env, token, { menu: "music" });
	const q = String(query ?? "").replace(/\s+/g, " ").trim();
	if (q.length < 2 || q.length > 80) return { success: false, message: "Ketik judul/artis 2-80 karakter." };
	await loadIntegrations(env);
	const c = youtubeCfg();
	if (!c.apiKey) return { success: false, message: "Cari Judul belum aktif: admin perlu mengisi YouTube API key di Admin > Integrasi." };
	const [limit, ttlMin] = await Promise.all([getSys(env, "sys_music_search_limit"), getSys(env, "sys_music_cache_minutes")]);
	const key = c.apiKey.slice(-6) + "|" + c.region + "|" + limit + "|" + q.toLowerCase();
	const hit = cache.get(key);
	if (hit && Date.now() - hit.at < ttlMin * 60_000) return { success: true, items: hit.items, cached: true };
	try {
		const items = await youtubeSearch(c, q, limit);
		const used = await addQuota(env, SEARCH_UNITS);
		if (cache.size > 500) cache.delete(cache.keys().next().value as string);
		cache.set(key, { at: Date.now(), items });
		return s.profile.role === "ADMIN" ? { success: true, items, quotaUsed: used } : { success: true, items };
	} catch (e) {
		return { success: false, message: e instanceof Error ? e.message : String(e) };
	}
}

export function resetMusicSearchCache(): void {
	cache.clear();
}
