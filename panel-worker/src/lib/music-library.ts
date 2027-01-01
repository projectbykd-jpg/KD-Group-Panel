// Perpustakaan Lagu menu Musik (DB 2 / Turso panel): lagu dari playlist sumber, hasil Cari di YouTube, dan lagu yang pernah diputar.
// Tujuannya menghemat kuota YouTube: pencarian lokal & tab "Sudah Diputar" gratis; hanya "Cari di YouTube" yang memakai 100 unit.
// Aturan YouTube API: data video yang disimpan disegarkan paling lambat ±25 hari (refreshStale), cache pencarian maks 30 hari.
import { getTurso, tursoGeneration } from "./turso";
import { sharedOnce } from "./shared-once";
import { getSys } from "./settings";
import { MUSIC_LIST, MUSIC_SOURCES, normQ, ytOembed, ytPlaylistIds, ytVideos, type MusicHit } from "./music";

export type Track = MusicHit & { id: string; plays: number; lastPlayedAt: number; lastPlayedBy: string };

async function ensureOnce(env: Env): Promise<void> {
	const db = getTurso(env);
	await db.batch([
		db.prepare(`CREATE TABLE IF NOT EXISTS music_track (
			id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', artist TEXT NOT NULL DEFAULT '', thumb TEXT NOT NULL DEFAULT '',
			duration INTEGER NOT NULL DEFAULT 0, norm TEXT NOT NULL DEFAULT '', src TEXT NOT NULL DEFAULT '', source_id TEXT NOT NULL DEFAULT '',
			added_at INTEGER NOT NULL DEFAULT 0, refreshed_at INTEGER NOT NULL DEFAULT 0, plays INTEGER NOT NULL DEFAULT 0,
			last_played_at INTEGER NOT NULL DEFAULT 0, last_played_by TEXT NOT NULL DEFAULT '', hidden INTEGER NOT NULL DEFAULT 0
		)`),
		db.prepare(`CREATE INDEX IF NOT EXISTS music_track_played ON music_track (last_played_at)`),
		db.prepare(`CREATE TABLE IF NOT EXISTS music_source (
			id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', last_sync_at INTEGER NOT NULL DEFAULT 0, tracks INTEGER NOT NULL DEFAULT 0, last_error TEXT NOT NULL DEFAULT ''
		)`),
		db.prepare(`CREATE TABLE IF NOT EXISTS music_qcache (k TEXT PRIMARY KEY, items TEXT NOT NULL DEFAULT '[]', at INTEGER NOT NULL DEFAULT 0)`),
		db.prepare(`CREATE TABLE IF NOT EXISTS music_usage (day TEXT NOT NULL, username TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, username))`),
	] as never);
}
const ensure = sharedOnce((env) => ensureOnce(env), 8000, tursoGeneration);
/** Hanya untuk test. */
export function resetMusicLibraryFlag(): void {
	ensure.reset();
}

type Row = Record<string, unknown>;
const toTrack = (r: Row): Track => {
	const id = String(r.id);
	return { id, title: String(r.title || id), artist: String(r.artist ?? ""), url: "https://www.youtube.com/watch?v=" + id, thumb: String(r.thumb || `https://i.ytimg.com/vi/${id}/mqdefault.jpg`), duration: Number(r.duration) || 0, plays: Number(r.plays) || 0, lastPlayedAt: Number(r.last_played_at) || 0, lastPlayedBy: String(r.last_played_by ?? "") };
};
const COLS = `id, title, artist, thumb, duration, plays, last_played_at, last_played_by`;

/** Simpan/perbarui lagu (tidak mengubah jumlah putar & status sembunyi). */
export async function upsertTracks(env: Env, hits: MusicHit[], src: string, sourceId = ""): Promise<void> {
	const list = hits.filter((h) => /^[A-Za-z0-9_-]{11}$/.test(h.url.slice(-11)));
	if (!list.length) return;
	await ensure(env);
	const db = getTurso(env);
	const now = Date.now();
	for (let i = 0; i < list.length; i += 50) {
		await db.batch(list.slice(i, i + 50).map((h) =>
			db.prepare(`INSERT INTO music_track (id, title, artist, thumb, duration, norm, src, source_id, added_at, refreshed_at)
				VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				ON CONFLICT(id) DO UPDATE SET title = excluded.title, artist = excluded.artist, thumb = excluded.thumb,
				  duration = CASE WHEN excluded.duration > 0 THEN excluded.duration ELSE music_track.duration END, norm = excluded.norm,
				  source_id = CASE WHEN excluded.source_id <> '' THEN excluded.source_id ELSE music_track.source_id END,
				  refreshed_at = excluded.refreshed_at, hidden = CASE WHEN music_track.hidden = 2 THEN 0 ELSE music_track.hidden END`)
				.bind(h.url.slice(-11), h.title, h.artist, h.thumb, h.duration || 0, normQ(h.title + " " + h.artist), src, sourceId, now, now),
		) as never);
	}
}

/** Cari di Perpustakaan (gratis): semua kata harus ada di judul/channel. Yang sering diputar di atas. */
export async function searchLibrary(env: Env, q: string, limit: number): Promise<Track[]> {
	const words = normQ(q).split(" ").filter(Boolean).slice(0, 6);
	if (!words.length) return [];
	await ensure(env);
	const res = await getTurso(env)
		.prepare(`SELECT ${COLS} FROM music_track WHERE hidden = 0 AND ${words.map(() => `norm LIKE ?`).join(" AND ")} ORDER BY plays DESC, last_played_at DESC, added_at DESC LIMIT ?`)
		.bind(...words.map((w) => `%${w}%`), limit)
		.all<Row>();
	return (res.results ?? []).map(toTrack);
}

export async function recentPlayed(env: Env, limit: number): Promise<Track[]> {
	await ensure(env);
	const res = await getTurso(env).prepare(`SELECT ${COLS} FROM music_track WHERE hidden = 0 AND plays > 0 ORDER BY last_played_at DESC LIMIT ?`).bind(limit).all<Row>();
	return (res.results ?? []).map(toTrack);
}

export async function libraryCount(env: Env): Promise<number> {
	await ensure(env);
	const r = await getTurso(env).prepare(`SELECT COUNT(*) AS n FROM music_track WHERE hidden = 0`).first<{ n: number }>();
	return Number(r?.n) || 0;
}

/**
 * Catat satu putaran. Lagu belum dikenal -> judul diambil lewat oEmbed (gratis) dan disimpan, jadi link tempelan & lagu Daftar Putar
 * ikut masuk "Sudah Diputar". Putar ulang lagu yang sama oleh akun yang sama dalam 60 dtk tidak dihitung dua kali.
 */
export async function recordPlay(env: Env, id: string, username: string): Promise<{ ok: true; track: Track } | { ok: false; message: string }> {
	await ensure(env);
	const db = getTurso(env);
	let row = await db.prepare(`SELECT ${COLS}, hidden FROM music_track WHERE id = ?`).bind(id).first<Row>();
	if (!row) {
		const o = await ytOembed(id);
		if (!o) return { ok: false, message: "Video tidak ditemukan atau privat, jadi tidak disimpan ke Sudah Diputar." };
		if ("blocked" in o && o.blocked) return { ok: false, message: "Pemilik video ini melarang diputar di luar YouTube. Pilih video lain." };
		await upsertTracks(env, [o as MusicHit], "play");
		row = await db.prepare(`SELECT ${COLS}, hidden FROM music_track WHERE id = ?`).bind(id).first<Row>();
		if (!row) return { ok: false, message: "Gagal menyimpan lagu." };
	}
	const now = Date.now();
	const u = username.toLowerCase();
	if (!(String(row.last_played_by) === u && now - Number(row.last_played_at) < 60_000)) {
		await db.prepare(`UPDATE music_track SET plays = plays + 1, last_played_at = ?, last_played_by = ?, hidden = CASE WHEN hidden = 2 THEN 0 ELSE hidden END WHERE id = ?`).bind(now, u, id).run();
		row = { ...row, plays: Number(row.plays) + 1, last_played_at: now, last_played_by: u };
	}
	return { ok: true, track: toTrack(row) };
}

/** Admin: sembunyikan lagu dari Perpustakaan & Sudah Diputar (1). 0 = tampilkan lagi. */
export async function setHidden(env: Env, id: string, hidden: boolean): Promise<boolean> {
	await ensure(env);
	const r = await getTurso(env).prepare(`UPDATE music_track SET hidden = ? WHERE id = ?`).bind(hidden ? 1 : 0, id).run();
	return Number((r as { meta?: { changes?: number } }).meta?.changes ?? 1) > 0;
}

// ---- cache pencarian YouTube bersama (database) & jatah per akun --------------------------------------------------------
export async function qcacheGet(env: Env, k: string, maxAgeMs: number): Promise<MusicHit[] | null> {
	await ensure(env);
	const r = await getTurso(env).prepare(`SELECT items, at FROM music_qcache WHERE k = ?`).bind(k).first<{ items: string; at: number }>();
	if (!r || Date.now() - Number(r.at) > maxAgeMs) return null;
	try {
		const v = JSON.parse(r.items) as MusicHit[];
		return Array.isArray(v) ? v : null;
	} catch {
		return null;
	}
}
export async function qcacheSet(env: Env, k: string, items: MusicHit[]): Promise<void> {
	await ensure(env);
	await getTurso(env).prepare(`INSERT INTO music_qcache (k, items, at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET items = excluded.items, at = excluded.at`).bind(k, JSON.stringify(items), Date.now()).run();
}
/** Hari WIB (jatah per akun direset tengah malam WIB). */
export const wibDay = (now = Date.now()) => new Date(now + 7 * 3600e3).toISOString().slice(0, 10);
export async function usageGet(env: Env, username: string): Promise<number> {
	await ensure(env);
	const r = await getTurso(env).prepare(`SELECT n FROM music_usage WHERE day = ? AND username = ?`).bind(wibDay(), username.toLowerCase()).first<{ n: number }>();
	return Number(r?.n) || 0;
}
export async function usageInc(env: Env, username: string): Promise<void> {
	await ensure(env);
	await getTurso(env).prepare(`INSERT INTO music_usage (day, username, n) VALUES (?, ?, 1) ON CONFLICT(day, username) DO UPDATE SET n = n + 1`).bind(wibDay(), username.toLowerCase()).run();
}

// ---- sinkron playlist sumber & penyegaran data (cron 5 menit / tombol admin) --------------------------------------------
export type SourceInfo = { id: string; name: string; tracks: number; lastSyncAt: number; error: string };

/** Sumber = Data Master "Sumber Perpustakaan Musik" + playlist yang ada di Daftar Putar. */
export function wantedSources(): { id: string; name: string }[] {
	const out = new Map<string, string>();
	for (const [name, url] of [...MUSIC_SOURCES, ...MUSIC_LIST]) {
		const m = /\/playlist\?list=([A-Za-z0-9_-]{10,64})$/.exec(url);
		if (m && !out.has(m[1])) out.set(m[1], name);
	}
	return [...out].map(([id, name]) => ({ id, name }));
}

export async function listSources(env: Env): Promise<SourceInfo[]> {
	await ensure(env);
	const wanted = wantedSources();
	if (!wanted.length) return [];
	const res = await getTurso(env).prepare(`SELECT id, tracks, last_sync_at, last_error FROM music_source`).all<Row>();
	const by = new Map((res.results ?? []).map((r) => [String(r.id), r]));
	return wanted.map((w) => { const r = by.get(w.id); return { id: w.id, name: w.name, tracks: Number(r?.tracks) || 0, lastSyncAt: Number(r?.last_sync_at) || 0, error: String(r?.last_error ?? "") }; });
}

type Cfg = { apiKey: string; region: string };

/**
 * Satu putaran pemeliharaan: sinkron maks `maxSources` playlist yang jatuh tempo (force = paling lama dulu walau belum jatuh tempo),
 * segarkan maks 50 lagu yang datanya > 25 hari (1 unit), bersihkan cache/jatah lama, dan jaga batas ukuran perpustakaan.
 * Mengembalikan unit kuota yang terpakai.
 */
export async function maintainLibrary(env: Env, cfg: Cfg, opts: { maxSources: number; force?: boolean }): Promise<{ units: number; synced: { name: string; tracks: number; error: string }[] }> {
	await ensure(env);
	const db = getTurso(env);
	const now = Date.now();
	let units = 0;
	const synced: { name: string; tracks: number; error: string }[] = [];
	const [syncDays, perList, libMax, cacheDays] = await Promise.all([getSys(env, "sys_music_sync_days"), getSys(env, "sys_music_playlist_max"), getSys(env, "sys_music_library_max"), getSys(env, "sys_music_cache_days")]);
	const src = await listSources(env);
	// sumber yang sudah dihapus dari Data Master: catatannya dibuang (lagunya tetap di perpustakaan)
	const keep = new Set(src.map((s) => s.id));
	const stale = ((await db.prepare(`SELECT id FROM music_source`).all<Row>()).results ?? []).map((r) => String(r.id)).filter((id) => !keep.has(id));
	if (stale.length) await db.batch(stale.map((id) => db.prepare(`DELETE FROM music_source WHERE id = ?`).bind(id)) as never);
	const due = src.filter((s) => opts.force || now - s.lastSyncAt > syncDays * 86400e3).sort((a, b) => a.lastSyncAt - b.lastSyncAt).slice(0, opts.maxSources);
	for (const s of due) {
		let tracks = 0, error = "";
		try {
			const { ids, units: u } = await ytPlaylistIds(cfg, s.id, perList);
			units += u;
			const hits: MusicHit[] = [];
			const gone: string[] = [];
			for (let i = 0; i < ids.length; i += 50) {
				const part = ids.slice(i, i + 50);
				const info = await ytVideos(cfg, part);
				units++;
				for (const id of part) { const v = info.get(id); if (v && v.ok) hits.push(v); else gone.push(id); }
			}
			await upsertTracks(env, hits, "playlist", s.id);
			if (gone.length) for (let i = 0; i < gone.length; i += 50) await db.batch(gone.slice(i, i + 50).map((id) => db.prepare(`DELETE FROM music_track WHERE id = ?`).bind(id)) as never);
			tracks = hits.length;
		} catch (e) {
			error = (e instanceof Error ? e.message : String(e)).slice(0, 200);
		}
		await db.prepare(`INSERT INTO music_source (id, name, last_sync_at, tracks, last_error) VALUES (?, ?, ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET name = excluded.name, last_sync_at = excluded.last_sync_at, last_error = excluded.last_error,
			  tracks = CASE WHEN excluded.last_error = '' THEN excluded.tracks ELSE music_source.tracks END`).bind(s.id, s.name, now, tracks, error).run();
		synced.push({ name: s.name, tracks, error });
		if (/Kuota harian/.test(error)) break;
	}
	// segarkan data lagu lama (aturan YouTube: maks 30 hari) -- 1 unit untuk 50 lagu
	const old = ((await db.prepare(`SELECT id FROM music_track WHERE refreshed_at < ? ORDER BY refreshed_at LIMIT 50`).bind(now - 25 * 86400e3).all<Row>()).results ?? []).map((r) => String(r.id));
	if (old.length && !synced.some((x) => /Kuota harian/.test(x.error))) {
		try {
			const info = await ytVideos(cfg, old);
			units++;
			await upsertTracks(env, old.map((id) => info.get(id)).filter((v): v is NonNullable<typeof v> => !!v && v.ok), "refresh");
			const bad = old.filter((id) => !info.get(id)?.ok);
			if (bad.length) await db.batch(bad.map((id) => db.prepare(`DELETE FROM music_track WHERE id = ?`).bind(id)) as never);
		} catch { /* dicoba lagi putaran berikutnya */ }
	}
	await db.batch([
		db.prepare(`DELETE FROM music_qcache WHERE at < ?`).bind(now - Math.min(30, cacheDays) * 86400e3),
		db.prepare(`DELETE FROM music_usage WHERE day < ?`).bind(wibDay(now - 7 * 86400e3)),
		db.prepare(`DELETE FROM music_track WHERE id IN (SELECT id FROM music_track WHERE plays = 0 AND source_id = '' ORDER BY added_at LIMIT MAX(0, (SELECT COUNT(*) FROM music_track) - ?))`).bind(libMax),
	] as never);
	return { units, synced };
}
