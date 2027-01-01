// Menu Musik: YouTube (Cari Judul lewat YouTube Data API v3 resmi + Daftar Putar admin).
// Pemutar selalu embed resmi youtube-nocookie.com yang TETAP TERLIHAT (Layar Musik di menu Musik, >= 200x200 px) sesuai
// kebijakan YouTube API: tidak boleh disembunyikan / diambil suaranya saja. Server hanya memanggil www.googleapis.com;
// input pengguna hanya menjadi parameter q yang di-encode. API key tidak pernah dikirim ke browser.

/** Daftar [nama, link baku] yang berlaku (diisi dari Data Master lewat replaceArray). Bawaan: kosong. */
export const MUSIC_LIST: [string, string][] = [];
export const MUSIC_SEED: [string, string][] = [];
/** Sumber Perpustakaan Lagu: [nama, link playlist baku]. Isinya diambil murah (1 unit/50 lagu) dan disimpan di database. */
export const MUSIC_SOURCES: [string, string][] = [];

const VID = /^[A-Za-z0-9_-]{11}$/;
const LIST = /^[A-Za-z0-9_-]{10,64}$/;
const HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be", "www.youtu.be"]);

/**
 * Link YouTube / YouTube Music -> bentuk baku:
 *   video    -> https://www.youtube.com/watch?v=ID
 *   playlist -> https://www.youtube.com/playlist?list=LIST
 * null = tidak valid. Query lain (si, t, feature, ...) dibuang.
 */
export function normalizeYoutube(raw: unknown): string | null {
	const s = String(raw ?? "").trim();
	if (!s || s.length > 300 || /\s/.test(s)) return null;
	let u: URL;
	try {
		u = new URL(s);
	} catch {
		return null;
	}
	if (u.protocol !== "https:" || u.username || u.password || u.port) return null;
	const host = u.hostname.toLowerCase();
	if (!HOSTS.has(host)) return null;
	const parts = u.pathname.split("/").filter(Boolean);
	let v = "";
	if (host.endsWith("youtu.be")) v = parts.length === 1 ? parts[0] : "";
	else if (parts[0] === "watch" && parts.length === 1) v = u.searchParams.get("v") ?? "";
	else if ((parts[0] === "shorts" || parts[0] === "embed" || parts[0] === "live") && parts.length === 2) v = parts[1];
	else if (parts[0] === "playlist" && parts.length === 1) {
		const l = u.searchParams.get("list") ?? "";
		return LIST.test(l) ? "https://www.youtube.com/playlist?list=" + l : null;
	} else return null;
	return VID.test(v) ? "https://www.youtube.com/watch?v=" + v : null;
}

// ---- Cari Judul (YouTube Data API v3) -------------------------------------------------------------------------------
const API = "https://www.googleapis.com/youtube/v3";

export type MusicHit = { title: string; artist: string; url: string; thumb: string; duration: number };

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", "#39": "'", "#039": "'" };
/** Judul dari API YouTube berisi entitas HTML (&amp; &#39;) -> teks biasa (browser tetap meng-escape saat menampilkan). */
export function decodeEntities(s: string): string {
	return s.replace(/&(#\d{1,6}|#x[0-9a-f]{1,6}|[a-z]{2,6});/gi, (m, e: string) => {
		const k = e.toLowerCase();
		if (ENT[k]) return ENT[k];
		if (k.startsWith("#x")) return String.fromCodePoint(parseInt(k.slice(2), 16) || 32);
		if (k.startsWith("#")) return String.fromCodePoint(parseInt(k.slice(1), 10) || 32);
		return m;
	});
}

/** ISO-8601 PT#H#M#S -> detik. */
export function isoDur(s: unknown): number {
	const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(String(s ?? ""));
	return m ? (Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0)) : 0;
}

type ApiErr = { error?: { code?: number; message?: string; errors?: { reason?: string }[] } };

async function ytErr(r: Response): Promise<Error> {
	let reason = "";
	try {
		reason = String(((await r.json()) as ApiErr).error?.errors?.[0]?.reason ?? "");
	} catch { /* bukan JSON */ }
	if (/quotaExceeded|dailyLimitExceeded|rateLimitExceeded/i.test(reason)) return new Error("Kuota harian pencarian YouTube habis. Kuota pulih otomatis sekitar pukul 14:00-15:00 WIB (tengah malam waktu Pasifik). Sementara itu pakai Daftar Putar.");
	if (/keyInvalid|badRequest|API_KEY/i.test(reason) || r.status === 400) return new Error("YouTube menolak API key. Periksa di Admin > Integrasi (grup YouTube).");
	if (r.status === 403) return new Error("API key YouTube ditolak (YouTube Data API v3 belum diaktifkan di Google Cloud, atau key dibatasi). Periksa di Admin > Integrasi.");
	return new Error("Pencarian YouTube gagal (HTTP " + r.status + "). Coba lagi nanti.");
}

type SearchItem = { id?: { videoId?: unknown }; snippet?: { title?: unknown; channelTitle?: unknown; liveBroadcastContent?: unknown; thumbnails?: Record<string, { url?: unknown }> } };
type VideoItem = { id?: unknown; contentDetails?: { duration?: unknown }; status?: { embeddable?: unknown } };

/**
 * Cari video musik yang BISA DITANAM. Memakai 100 unit kuota (search) + 1 unit (videos: durasi & cek embeddable).
 * Gagal mengambil durasi tidak menggagalkan pencarian.
 */
export async function youtubeSearch(cfg: { apiKey: string; region: string }, q: string, limit: number): Promise<MusicHit[]> {
	const headers = { "X-Goog-Api-Key": cfg.apiKey, Accept: "application/json" };
	const p = new URLSearchParams({ part: "snippet", type: "video", videoCategoryId: "10", videoEmbeddable: "true", videoSyndicated: "true", maxResults: String(limit), q, safeSearch: "moderate" });
	if (cfg.region) p.set("regionCode", cfg.region);
	const r = await fetch(`${API}/search?${p}`, { headers, signal: AbortSignal.timeout(10_000) });
	if (!r.ok) throw await ytErr(r);
	const items = (((await r.json()) as { items?: SearchItem[] }).items ?? []).filter((it) => VID.test(String(it.id?.videoId ?? "")) && it.snippet?.liveBroadcastContent !== "live");
	const out: MusicHit[] = items.map((it) => {
		const id = String(it.id!.videoId);
		const th = it.snippet?.thumbnails ?? {};
		const t = String(th.medium?.url ?? th.default?.url ?? "");
		return {
			title: decodeEntities(String(it.snippet?.title ?? "")).slice(0, 140) || id,
			artist: decodeEntities(String(it.snippet?.channelTitle ?? "")).slice(0, 80),
			url: "https://www.youtube.com/watch?v=" + id,
			thumb: /^https:\/\/i\d?\.ytimg\.com\/vi\/[A-Za-z0-9_-]{11}\/[A-Za-z0-9_.-]{1,40}$/.test(t) ? t : `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
			duration: 0,
		};
	});
	if (out.length) {
		try {
			const ids = out.map((h) => h.url.slice(-11)).join(",");
			const v = await fetch(`${API}/videos?part=contentDetails,status&id=${ids}`, { headers, signal: AbortSignal.timeout(8_000) });
			if (v.ok) {
				const byId = new Map((((await v.json()) as { items?: VideoItem[] }).items ?? []).map((x) => [String(x.id), x]));
				for (const h of out) {
					const x = byId.get(h.url.slice(-11));
					if (x) h.duration = isoDur(x.contentDetails?.duration);
				}
				return out.filter((h) => byId.get(h.url.slice(-11))?.status?.embeddable !== false);
			}
		} catch { /* durasi opsional */ }
	}
	return out;
}

// ---- Perpustakaan Lagu: operasi murah (1 unit) -----------------------------------------------------------------------
/** Teks pencarian baku: huruf kecil, tanpa aksen/tanda baca, spasi tunggal ("TULUS - Hati-Hati" == "tulus hati hati"). */
export function normQ(s: unknown): string {
	return String(s ?? "").normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export type VideoInfo = MusicHit & { ok: boolean };
type VideoFull = {
	id?: unknown;
	snippet?: { title?: unknown; channelTitle?: unknown; liveBroadcastContent?: unknown; thumbnails?: Record<string, { url?: unknown }> };
	contentDetails?: { duration?: unknown; regionRestriction?: { blocked?: unknown; allowed?: unknown } };
	status?: { embeddable?: unknown; privacyStatus?: unknown };
};
const THUMB_RE = /^https:\/\/i\d?\.ytimg\.com\/vi\/[A-Za-z0-9_-]{11}\/[A-Za-z0-9_.-]{1,40}$/;
const safeThumb = (t: unknown, id: string) => (THUMB_RE.test(String(t ?? "")) ? String(t) : `https://i.ytimg.com/vi/${id}/mqdefault.jpg`);

/**
 * Detail sampai 50 video sekaligus = 1 unit kuota. ok=false: tidak bisa ditanam, privat/dihapus, siaran langsung, atau diblokir di
 * negara hasil pencarian. ID yang tidak dikembalikan YouTube (dihapus/privat) tidak ada di peta.
 */
export async function ytVideos(cfg: { apiKey: string; region: string }, ids: string[]): Promise<Map<string, VideoInfo>> {
	const list = ids.filter((x) => VID.test(x)).slice(0, 50);
	const out = new Map<string, VideoInfo>();
	if (!list.length) return out;
	const r = await fetch(`${API}/videos?part=snippet,contentDetails,status&id=${list.join(",")}&maxResults=50`, { headers: { "X-Goog-Api-Key": cfg.apiKey, Accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
	if (!r.ok) throw await ytErr(r);
	for (const x of ((await r.json()) as { items?: VideoFull[] }).items ?? []) {
		const id = String(x.id ?? "");
		if (!VID.test(id)) continue;
		const th = x.snippet?.thumbnails ?? {};
		const rr = x.contentDetails?.regionRestriction;
		const reg = cfg.region;
		const blocked = !!reg && ((Array.isArray(rr?.blocked) && rr!.blocked.includes(reg)) || (Array.isArray(rr?.allowed) && !rr!.allowed.includes(reg)));
		const priv = String(x.status?.privacyStatus ?? "public");
		out.set(id, {
			title: decodeEntities(String(x.snippet?.title ?? "")).slice(0, 140) || id,
			artist: decodeEntities(String(x.snippet?.channelTitle ?? "")).slice(0, 80),
			url: "https://www.youtube.com/watch?v=" + id,
			thumb: safeThumb(th.medium?.url ?? th.default?.url, id),
			duration: isoDur(x.contentDetails?.duration),
			ok: x.status?.embeddable !== false && (priv === "public" || priv === "unlisted") && x.snippet?.liveBroadcastContent !== "live" && x.snippet?.liveBroadcastContent !== "upcoming" && !blocked,
		});
	}
	return out;
}

/** ID video sebuah playlist (urutan asli, tanpa duplikat), maks `max`. 1 unit per 50 lagu. */
export async function ytPlaylistIds(cfg: { apiKey: string }, listId: string, max: number): Promise<{ ids: string[]; units: number }> {
	if (!LIST.test(listId)) throw new Error("ID playlist tidak valid.");
	const ids: string[] = [];
	const seen = new Set<string>();
	let page = "", units = 0;
	while (ids.length < max) {
		const p = new URLSearchParams({ part: "contentDetails", playlistId: listId, maxResults: "50" });
		if (page) p.set("pageToken", page);
		const r = await fetch(`${API}/playlistItems?${p}`, { headers: { "X-Goog-Api-Key": cfg.apiKey, Accept: "application/json" }, signal: AbortSignal.timeout(10_000) });
		units++;
		if (r.status === 404) throw new Error("Playlist tidak ditemukan atau privat.");
		if (!r.ok) throw await ytErr(r);
		const j = (await r.json()) as { items?: { contentDetails?: { videoId?: unknown } }[]; nextPageToken?: unknown };
		for (const it of j.items ?? []) {
			const id = String(it.contentDetails?.videoId ?? "");
			if (VID.test(id) && !seen.has(id)) { seen.add(id); ids.push(id); }
		}
		page = typeof j.nextPageToken === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(j.nextPageToken) ? j.nextPageToken : "";
		if (!page) break;
	}
	return { ids: ids.slice(0, max), units };
}

/**
 * Judul/channel satu video lewat oEmbed resmi YouTube: GRATIS (tanpa API key, tanpa kuota). blocked=true = pemilik melarang
 * diputar di situs lain (401). null = tidak ditemukan/privat atau gagal dihubungi.
 */
export async function ytOembed(id: string): Promise<(MusicHit & { blocked?: false }) | { blocked: true } | null> {
	if (!VID.test(id)) return null;
	const u = "https://www.youtube.com/oembed?format=json&url=" + encodeURIComponent("https://www.youtube.com/watch?v=" + id);
	try {
		const r = await fetch(u, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(8_000) });
		if (r.status === 401 || r.status === 403) return { blocked: true };
		if (!r.ok) return null;
		const j = (await r.json()) as { title?: unknown; author_name?: unknown };
		return { title: String(j.title ?? "").slice(0, 140) || id, artist: String(j.author_name ?? "").slice(0, 80), url: "https://www.youtube.com/watch?v=" + id, thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`, duration: 0 };
	} catch {
		return null;
	}
}
