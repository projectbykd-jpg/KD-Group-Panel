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
