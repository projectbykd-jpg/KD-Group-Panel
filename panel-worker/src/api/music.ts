// Menu Musik: daftar putar SoundCloud (diatur admin di Data Master) + Cari Judul lewat API resmi SoundCloud.
import { requireSession } from "./auth";
import { loadMasterData } from "../lib/master-data";
import { loadIntegrations, soundcloudCfg } from "../lib/integrations";
import { getSys } from "../lib/settings";
import { MUSIC_LIST, soundcloudSearch, type MusicHit } from "../lib/music";

export async function getMusicList(env: Env, token: string) {
	await requireSession(env, token, { menu: "music" });
	await Promise.all([loadMasterData(env), loadIntegrations(env)]);
	const c = soundcloudCfg();
	return { success: true, items: MUSIC_LIST.map(([name, url]) => ({ name, url })), searchReady: !!(c.clientId && c.clientSecret) };
}

// Hasil pencarian yang sama dipakai ulang 10 menit (hemat kuota API SoundCloud).
const cache = new Map<string, { at: number; items: MusicHit[] }>();
const CACHE_MS = 10 * 60_000;

export async function searchMusic(env: Env, token: string, query: unknown) {
	await requireSession(env, token, { menu: "music" });
	const q = String(query ?? "").replace(/\s+/g, " ").trim();
	if (q.length < 2 || q.length > 80) return { success: false, message: "Ketik judul/artis 2-80 karakter." };
	await loadIntegrations(env);
	const c = soundcloudCfg();
	if (!c.clientId || !c.clientSecret) return { success: false, message: "Cari Judul belum aktif: admin perlu mengisi SoundCloud Client ID & Client Secret di Admin > Integrasi." };
	const limit = await getSys(env, "sys_music_search_limit");
	const key = c.clientId + "|" + limit + "|" + q.toLowerCase();
	const hit = cache.get(key);
	if (hit && Date.now() - hit.at < CACHE_MS) return { success: true, items: hit.items, cached: true };
	try {
		const items = await soundcloudSearch(env, c, q, limit);
		if (cache.size > 300) cache.delete(cache.keys().next().value as string);
		cache.set(key, { at: Date.now(), items });
		return { success: true, items };
	} catch (e) {
		return { success: false, message: e instanceof Error ? e.message : String(e) };
	}
}

export function resetMusicSearchCache(): void {
	cache.clear();
}
