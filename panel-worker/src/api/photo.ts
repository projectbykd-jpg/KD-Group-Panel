// Foto profil akun (header, KD Chat, Manajemen User, ikon notifikasi). Browser sudah memotong & mengecilkan ke 256x256, server hanya menerima
// JPEG/WebP kecil. Alamat foto memakai id acak 128-bit yang berganti tiap kali foto diganti: aman di-cache selamanya, dan foto lama langsung mati.
import { requireSession } from "./auth";
import { logActivity } from "../lib/activity";
import { pokeAll } from "../lib/hub";
import { getSys } from "../lib/settings";
import { sharedOnce } from "../lib/shared-once";
import { getTurso, tursoGeneration } from "../lib/turso";

const ensure = sharedOnce(
	async (env) => void (await getTurso(env).prepare(`CREATE TABLE IF NOT EXISTS user_photo (uid INTEGER PRIMARY KEY, v TEXT NOT NULL UNIQUE, mime TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL)`).run()),
	8000,
	tursoGeneration,
);
/** Hanya untuk test. */
export const resetPhotoFlag = (): void => ensure.reset();

const MAX_BYTES = 120_000;
const fail = (message: string) => ({ success: false as const, message });
const urlOf = (v: unknown) => `/chat/av?v=${String(v)}`;
const open = (env: Env, token: string) => requireSession(env, token, { ignoreMaintenance: true, allowBot: true });

/** Jenis gambar dari isinya (bukan dari pengakuan pengirim). */
function sniff(b: Uint8Array): string {
	if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
	const tag = (i: number) => String.fromCharCode(...b.subarray(i, i + 4));
	return tag(0) === "RIFF" && tag(8) === "WEBP" ? "image/webp" : "";
}

export async function getPhotos(env: Env, token: string) {
	const s = await open(env, token);
	await ensure(env);
	const [users, rows, allow] = await Promise.all([
		env.DB.prepare(`SELECT id, username FROM users`).all<{ id: number; username: string }>(),
		getTurso(env).prepare(`SELECT uid, v FROM user_photo`).all<{ uid: number; v: string }>(),
		getSys(env, "sys_photo_enabled"),
	]);
	const names = new Map((users.results ?? []).map((u) => [Number(u.id), String(u.username)]));
	return {
		success: true,
		me: s.profile.id,
		can: allow === 1 || s.profile.role === "ADMIN",
		photos: (rows.results ?? []).filter((r) => names.has(Number(r.uid))).map((r) => ({ id: Number(r.uid), name: names.get(Number(r.uid))!, url: urlOf(r.v) })),
	};
}

export async function setMyPhoto(env: Env, token: string, image: unknown) {
	const s = await open(env, token);
	if ((await getSys(env, "sys_photo_enabled")) !== 1 && s.profile.role !== "ADMIN") return fail("Ganti foto profil sedang dimatikan admin.");
	const m = typeof image === "string" && image.length < MAX_BYTES * 1.4 ? /^data:image\/(?:jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(image) : null;
	let bytes = new Uint8Array(0);
	try { if (m) bytes = Uint8Array.from(atob(m[1]), (c) => c.charCodeAt(0)); } catch { /* bukan base64 */ }
	const mime = sniff(bytes);
	if (!m || !mime || bytes.length > MAX_BYTES) return fail("Foto tidak valid. Pilih gambar JPG, PNG, atau WebP lain.");
	await ensure(env);
	const v = crypto.randomUUID().replace(/-/g, "");
	await getTurso(env).prepare(`INSERT INTO user_photo (uid, v, mime, data, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(uid) DO UPDATE SET v = excluded.v, mime = excluded.mime, data = excluded.data, at = excluded.at`)
		.bind(s.profile.id, v, mime, m[1], Date.now()).run();
	await pokeAll(env, "av");
	return { success: true, url: urlOf(v), message: "Foto profil diperbarui." };
}

/** Hapus foto sendiri; ADMIN boleh menghapus foto akun lain (mis. foto tidak pantas). */
export async function removePhoto(env: Env, token: string, uid: unknown) {
	const s = await open(env, token);
	const id = Math.floor(Number(uid)) || s.profile.id;
	if (id !== s.profile.id && s.profile.role !== "ADMIN") return fail("Hanya admin yang bisa menghapus foto akun lain.");
	await ensure(env);
	await getTurso(env).prepare(`DELETE FROM user_photo WHERE uid = ?`).bind(id).run();
	if (id !== s.profile.id) {
		const u = await env.DB.prepare(`SELECT username FROM users WHERE id = ?`).bind(id).first<{ username: string }>();
		await logActivity(env, s.username, "FOTO PROFIL", `Menghapus foto profil ${u?.username ?? "#" + id}`, "BERHASIL");
	}
	await pokeAll(env, "av");
	return { success: true, message: "Foto profil dihapus." };
}

/** Alamat foto akun untuk ikon notifikasi. Gagal/tidak ada = ikon KD. */
export async function photoIcon(env: Env, uid: number): Promise<string> {
	try {
		await ensure(env);
		const r = await getTurso(env).prepare(`SELECT v FROM user_photo WHERE uid = ?`).bind(uid).first<{ v: string }>();
		return r ? urlOf(r.v) : "";
	} catch {
		return "";
	}
}

/** GET /chat/av?v=<id acak> */
export async function photoRequest(request: Request, env: Env): Promise<Response> {
	const v = new URL(request.url).searchParams.get("v") ?? "";
	const none = () => new Response("Tidak ditemukan.", { status: 404, headers: { "cache-control": "no-store" } });
	if (request.method !== "GET" || !/^[0-9a-f]{32}$/.test(v)) return none();
	await ensure(env);
	const r = await getTurso(env).prepare(`SELECT mime, data FROM user_photo WHERE v = ?`).bind(v).first<{ mime: string; data: string }>();
	if (!r) return none();
	return new Response(Uint8Array.from(atob(String(r.data)), (c) => c.charCodeAt(0)), {
		headers: { "content-type": String(r.mime), "cache-control": "private, max-age=31536000, immutable", "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'" },
	});
}

/** Harian: buang foto milik akun yang sudah dihapus. */
export async function photoPrune(env: Env): Promise<void> {
	await ensure(env);
	const ids = ((await env.DB.prepare(`SELECT id FROM users`).all<{ id: number }>()).results ?? []).map((u) => Number(u.id));
	if (ids.length) await getTurso(env).prepare(`DELETE FROM user_photo WHERE uid NOT IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(ids)).run();
}
