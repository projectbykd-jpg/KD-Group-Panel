// GIF untuk KD Chat lewat GIPHY (api.giphy.com). API key diisi ADMIN di Admin > Integrasi > "GIF (KD Chat)" -- tanpa key,
// tab GIF menampilkan petunjuk dan fitur lain tetap jalan. Key TIDAK pernah dikirim ke browser: pencarian lewat server
// (hasil di-cache KV supaya kata kunci yang sama dari banyak user hanya memakai 1 jatah API). GIF-nya sendiri TIDAK disimpan
// di panel: pesan hanya menyimpan alamat gambar di CDN GIPHY (media*.giphy.com) yang DIVALIDASI ketat di server.

export type GifItem = { id: string; title: string; url: string; prev: string; w: number; h: number };

/** Alamat gambar GIPHY yang boleh disimpan di pesan. Hanya https + host CDN GIPHY + path /media/... tanpa '..'. */
const GIF_URL_RE = /^https:\/\/(media\d?|i)\.giphy\.com\/media\/[A-Za-z0-9._\/-]{3,300}\.(gif|webp)(\?[A-Za-z0-9=&._-]{0,300})?$/;
export function validGifUrl(u: unknown): string {
	const s = String(u ?? "");
	return s.length <= 700 && GIF_URL_RE.test(s) && !s.includes("..") ? s : "";
}
export const validGifId = (v: unknown): string => (/^[A-Za-z0-9]{3,60}$/.test(String(v ?? "")) ? String(v) : "");

type GiphyImg = { url?: string; webp?: string; width?: string; height?: string };
type GiphyRow = { id?: string; title?: string; images?: Record<string, GiphyImg | undefined> };

/** Ubah satu baris jawaban GIPHY menjadi item aman (atau null bila alamatnya tidak lolos validasi). */
export function normalizeGiphy(r: GiphyRow): GifItem | null {
	const im = r.images ?? {};
	const full = im.downsized_medium ?? im.downsized ?? im.original ?? im.fixed_width;
	const small = im.fixed_width ?? im.fixed_width_downsampled ?? full;
	const id = validGifId(r.id);
	const url = validGifUrl(full?.url), prev = validGifUrl(small?.webp || small?.url) || url;
	const w = Math.max(1, Math.min(4000, Number(full?.width) || 0)), h = Math.max(1, Math.min(4000, Number(full?.height) || 0));
	if (!id || !url || !prev) return null;
	return { id, title: String(r.title ?? "").slice(0, 100), url, prev, w, h };
}

export type GifSearch = { key: string; rating: string; q: string; offset: number; limit: number; kind: "gifs" | "stickers" };

/** Panggil GIPHY (trending bila q kosong). Galat jaringan/kuota dilempar dengan pesan yang bisa dibaca user. */
export async function giphySearch(o: GifSearch, f: typeof fetch = fetch): Promise<{ items: GifItem[]; next: number }> {
	const p = new URLSearchParams({ api_key: o.key, limit: String(o.limit), offset: String(o.offset), rating: o.rating, bundle: "messaging_non_clips" });
	if (o.q) { p.set("q", o.q); p.set("lang", "id"); }
	const r = await f(`https://api.giphy.com/v1/${o.kind}/${o.q ? "search" : "trending"}?${p}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
	if (r.status === 401 || r.status === 403) throw new Error("API key GIPHY ditolak. Periksa key di Admin > Integrasi > GIF (KD Chat).");
	if (r.status === 429) throw new Error("Jatah pencarian GIF (GIPHY) habis untuk sementara. Coba lagi nanti, atau pakai key produksi GIPHY.");
	if (!r.ok) throw new Error(`GIPHY sedang bermasalah (HTTP ${r.status}). Coba lagi sebentar lagi.`);
	const j = (await r.json()) as { data?: GiphyRow[]; pagination?: { offset?: number; count?: number; total_count?: number } };
	const items = (Array.isArray(j.data) ? j.data : []).map(normalizeGiphy).filter((x): x is GifItem => !!x);
	const pg = j.pagination ?? {};
	const next = Number(pg.offset ?? o.offset) + Number(pg.count ?? items.length);
	return { items, next: Number(pg.total_count ?? 0) > next && items.length ? next : 0 };
}
