// Menu Musik: daftar putar SoundCloud yang diatur admin (Admin > Data Master > Musik).
// Hanya link soundcloud.com yang diterima; pemutar selalu dimuat dari w.soundcloud.com oleh browser,
// jadi server tidak pernah mengambil apa pun dari link ini (tidak ada SSRF) dan tidak menyimpan audio.

/** Daftar [nama, link] yang berlaku (diisi dari Data Master lewat replaceArray). Bawaan: kosong -- admin yang mengisi. */
export const MUSIC_LIST: [string, string][] = [];
export const MUSIC_SEED: [string, string][] = [];

const HOSTS = new Set(["soundcloud.com", "www.soundcloud.com", "m.soundcloud.com"]);

/** Link SoundCloud lengkap -> bentuk baku `https://soundcloud.com/<path>` (tanpa query/hash pelacak). null = tidak valid. */
export function normalizeSoundcloud(raw: unknown): string | null {
	const s = String(raw ?? "").trim();
	if (!s || s.length > 300 || /\s/.test(s)) return null;
	let u: URL;
	try {
		u = new URL(s);
	} catch {
		return null;
	}
	if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
	if (!HOSTS.has(u.hostname.toLowerCase())) return null;
	const parts = u.pathname.split("/").filter(Boolean);
	if (parts.length < 1 || parts.length > 5) return null;
	if (!parts.every((p) => /^[A-Za-z0-9_-]{1,120}$/.test(p))) return null;
	return "https://soundcloud.com/" + parts.join("/");
}

// ---- Cari Judul lewat API RESMI SoundCloud (client credentials milik app pemilik panel) ----------------------------------
// Token dipakai bersama semua isolate lewat tabel settings (SoundCloud membatasi jumlah token per app), dan di memori.
// Server hanya memanggil dua host tetap di bawah; input pengguna hanya menjadi parameter q yang di-encode.
const SC_TOKEN_URL = "https://secure.soundcloud.com/oauth/token";
const SC_API = "https://api.soundcloud.com";
const TOKEN_KEY = "sc_token_cache";
let memTok: { id: string; t: string; exp: number } | null = null;

export type MusicHit = { title: string; artist: string; url: string; artwork: string; duration: number };

function b64(s: string): string {
	return btoa(String.fromCharCode(...new TextEncoder().encode(s)));
}

export function resetSoundcloudToken(): void {
	memTok = null;
}

async function scToken(env: Env, clientId: string, clientSecret: string, fresh = false): Promise<string> {
	const now = Date.now();
	if (!fresh && memTok && memTok.id === clientId && memTok.exp - 60_000 > now) return memTok.t;
	if (!fresh) {
		const row = await env.DB.prepare(`SELECT value FROM settings WHERE key = ?`).bind(TOKEN_KEY).first<{ value: string }>();
		try {
			const c = row ? (JSON.parse(row.value) as { id: string; t: string; exp: number }) : null;
			if (c && c.id === clientId && c.exp - 60_000 > now && typeof c.t === "string") return (memTok = c).t;
		} catch { /* cache rusak -> minta token baru */ }
	}
	const r = await fetch(SC_TOKEN_URL, {
		method: "POST",
		headers: { Authorization: "Basic " + b64(clientId + ":" + clientSecret), "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json; charset=utf-8" },
		body: "grant_type=client_credentials",
		signal: AbortSignal.timeout(10_000),
	});
	if (r.status === 400 || r.status === 401) throw new Error("SoundCloud menolak Client ID/Secret. Periksa di Admin > Integrasi.");
	if (r.status === 429) throw new Error("SoundCloud membatasi permintaan token saat ini. Coba lagi beberapa menit lagi.");
	if (!r.ok) throw new Error("SoundCloud sedang tidak bisa dihubungi (HTTP " + r.status + "). Coba lagi nanti.");
	const j = (await r.json()) as { access_token?: string; expires_in?: number };
	if (!j.access_token) throw new Error("Jawaban token SoundCloud tidak valid.");
	memTok = { id: clientId, t: j.access_token, exp: now + Math.max(300, Number(j.expires_in) || 3600) * 1000 };
	await env.DB.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(TOKEN_KEY, JSON.stringify(memTok)).run();
	return memTok.t;
}

type ScTrack = { title?: unknown; permalink_url?: unknown; artwork_url?: unknown; duration?: unknown; user?: { username?: unknown } };

/** Cari lagu di SoundCloud. Hanya hasil yang link-nya lolos normalizeSoundcloud yang dikembalikan. */
export async function soundcloudSearch(env: Env, cfg: { clientId: string; clientSecret: string }, q: string, limit: number): Promise<MusicHit[]> {
	const url = `${SC_API}/tracks?q=${encodeURIComponent(q)}&limit=${limit}&access=playable&linked_partitioning=true`;
	let tok = await scToken(env, cfg.clientId, cfg.clientSecret);
	let r = await fetch(url, { headers: { Authorization: "OAuth " + tok, Accept: "application/json; charset=utf-8" }, signal: AbortSignal.timeout(10_000) });
	if (r.status === 401) {
		tok = await scToken(env, cfg.clientId, cfg.clientSecret, true);
		r = await fetch(url, { headers: { Authorization: "OAuth " + tok, Accept: "application/json; charset=utf-8" }, signal: AbortSignal.timeout(10_000) });
	}
	if (r.status === 429) throw new Error("Batas pencarian SoundCloud tercapai. Coba lagi beberapa menit lagi.");
	if (!r.ok) throw new Error("Pencarian SoundCloud gagal (HTTP " + r.status + "). Coba lagi nanti.");
	const j = (await r.json()) as { collection?: ScTrack[] } | ScTrack[];
	const list = Array.isArray(j) ? j : Array.isArray(j.collection) ? j.collection : [];
	const out: MusicHit[] = [];
	for (const t of list) {
		const u = normalizeSoundcloud(t.permalink_url);
		if (!u) continue;
		const art = String(t.artwork_url ?? "");
		out.push({
			title: String(t.title ?? "").slice(0, 120) || u.replace("https://soundcloud.com/", ""),
			artist: String(t.user?.username ?? "").slice(0, 80),
			url: u,
			artwork: /^https:\/\/i\d*\.sndcdn\.com\/[A-Za-z0-9._/-]{1,200}$/.test(art) ? art : "",
			duration: Math.max(0, Math.round(Number(t.duration) || 0)),
		});
		if (out.length >= limit) break;
	}
	return out;
}
