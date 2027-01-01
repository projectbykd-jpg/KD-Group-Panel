// Broadcast admin -> semua akun (tab Broadcast di gelembung KD). Disimpan di DB 2 (Turso panel); sinyal real-time lewat lib/hub.ts.
import { requireSession } from "./auth";
import { logActivity } from "../lib/activity";
import { pokeAll } from "../lib/hub";
import { getSys } from "../lib/settings";
import { sharedOnce } from "../lib/shared-once";
import { notifyUsers, type Bg } from "../lib/webpush";
import { getTurso, tursoGeneration } from "../lib/turso";

async function ensureOnce(env: Env): Promise<void> {
	const db = getTurso(env);
	await db.batch([
		db.prepare(`CREATE TABLE IF NOT EXISTS broadcast (
			id INTEGER PRIMARY KEY AUTOINCREMENT, text TEXT NOT NULL, important INTEGER NOT NULL DEFAULT 0, by_user TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL
		)`),
		db.prepare(`CREATE TABLE IF NOT EXISTS broadcast_read (id INTEGER NOT NULL, username TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (id, username))`),
	] as never);
}
const ensure = sharedOnce((env) => ensureOnce(env), 8000, tursoGeneration);
/** Hanya untuk test. */
export function resetBroadcastFlag(): void {
	ensure.reset();
}

const SHOW = 50;
type Row = { id: number; text: string; important: number; by_user: string; at: number; mine: number };

export async function getBroadcasts(env: Env, token: string) {
	const s = await requireSession(env, token, { ignoreMaintenance: true, allowBot: true });
	const admin = s.profile.role === "ADMIN";
	await ensure(env);
	const db = getTurso(env);
	const since = Date.now() - (await getSys(env, "sys_broadcast_keep_days")) * 86400e3;
	const rows = (await db
		.prepare(`SELECT b.id, b.text, b.important, b.by_user, b.at, (r.id IS NOT NULL) AS mine FROM broadcast b
			LEFT JOIN broadcast_read r ON r.id = b.id AND r.username = ? WHERE b.at >= ? ORDER BY b.id DESC LIMIT ${SHOW}`)
		.bind(s.username, since).all<Row>()).results ?? [];
	// Hanya ADMIN yang melihat siapa sudah / belum membaca.
	const readers = new Map<number, string[]>();
	let users: string[] = [];
	if (admin && rows.length) {
		const [rd, us] = await Promise.all([
			db.prepare(`SELECT id, username FROM broadcast_read WHERE id >= ? ORDER BY at`).bind(rows[rows.length - 1].id).all<{ id: number; username: string }>(),
			env.DB.prepare(`SELECT username FROM users WHERE status = 'AKTIF' ORDER BY username_lc`).all<{ username: string }>(),
		]);
		for (const r of rd.results ?? []) readers.set(Number(r.id), [...(readers.get(Number(r.id)) ?? []), String(r.username)]);
		users = (us.results ?? []).map((u) => String(u.username));
	}
	return {
		success: true,
		canSend: admin,
		maxLen: await getSys(env, "sys_broadcast_max_len"),
		updateSec: await getSys(env, "sys_update_countdown_sec"),
		items: rows.map((r) => {
			const id = Number(r.id), by = String(r.by_user);
			const base = { id, text: String(r.text), important: !!Number(r.important), by, at: Number(r.at), read: !!Number(r.mine) };
			if (!admin) return base;
			const seen = (readers.get(id) ?? []).filter((u) => u !== by);
			return { ...base, readBy: seen, unreadBy: users.filter((u) => u !== by && !seen.includes(u)) };
		}),
	};
}

export async function markBroadcastsRead(env: Env, token: string, upTo: unknown) {
	const s = await requireSession(env, token, { ignoreMaintenance: true, allowBot: true });
	const id = Math.floor(Number(upTo));
	if (!(id > 0)) return { success: false, message: "Broadcast tidak valid." };
	await ensure(env);
	await getTurso(env).prepare(`INSERT OR IGNORE INTO broadcast_read (id, username, at) SELECT id, ?, ? FROM broadcast WHERE id <= ?`).bind(s.username, Date.now(), id).run();
	return { success: true };
}

export async function adminSendBroadcast(env: Env, token: string, text: unknown, important: unknown, bg: Bg = () => {}) {
	const s = await requireSession(env, token, { admin: true });
	const msg = String(text ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").trim();
	const max = await getSys(env, "sys_broadcast_max_len");
	if (!msg) return { success: false, message: "Isi broadcast masih kosong." };
	if (msg.length > max) return { success: false, message: `Broadcast terlalu panjang (${msg.length} huruf, maksimal ${max}).` };
	await ensure(env);
	const db = getTurso(env);
	const now = Date.now();
	// Klik dua kali / kirim ulang karena jaringan: pesan yang sama dalam 15 detik tidak dikirim dua kali.
	const dup = await db.prepare(`SELECT id FROM broadcast WHERE by_user = ? AND text = ? AND at > ?`).bind(s.username, msg, now - 15000).first();
	if (dup) return { success: false, message: "Broadcast yang sama baru saja terkirim." };
	await db.prepare(`INSERT INTO broadcast (text, important, by_user, at) VALUES (?, ?, ?, ?)`).bind(msg, important === true ? 1 : 0, s.username, now).run();
	const row = await db.prepare(`SELECT MAX(id) AS id FROM broadcast WHERE by_user = ? AND at = ?`).bind(s.username, now).first<{ id: number }>();
	const old = now - (await getSys(env, "sys_broadcast_keep_days")) * 86400e3;
	await db.batch([
		db.prepare(`INSERT OR IGNORE INTO broadcast_read (id, username, at) VALUES (?, ?, ?)`).bind(Number(row?.id), s.username, now),
		db.prepare(`DELETE FROM broadcast_read WHERE id IN (SELECT id FROM broadcast WHERE at < ?)`).bind(old),
		db.prepare(`DELETE FROM broadcast WHERE at < ?`).bind(old),
	] as never);
	const live = await pokeAll(env, "bc");
	bg(notifyUsers(env, null, s.profile.id, { title: `📢 Broadcast${important === true ? " PENTING" : ""}`, body: msg, tag: "bc" + row?.id, open: "bc" }));
	await logActivity(env, s.username, "BROADCAST", `Kirim broadcast${important === true ? " PENTING" : ""} ke semua akun`, "BERHASIL", msg);
	return { success: true, live, message: live ? `Broadcast terkirim, ${live} layar panel menerima sekarang.` : "Broadcast terkirim. Panel yang terbuka menampilkannya dalam ±1 menit." };
}

export async function adminDeleteBroadcast(env: Env, token: string, id: unknown) {
	const s = await requireSession(env, token, { admin: true });
	const n = Math.floor(Number(id));
	await ensure(env);
	const db = getTurso(env);
	const row = await db.prepare(`SELECT text FROM broadcast WHERE id = ?`).bind(n).first<{ text: string }>();
	if (!row) return { success: false, message: "Broadcast sudah tidak ada." };
	await db.batch([db.prepare(`DELETE FROM broadcast_read WHERE id = ?`).bind(n), db.prepare(`DELETE FROM broadcast WHERE id = ?`).bind(n)] as never);
	await pokeAll(env, "bc");
	await logActivity(env, s.username, "BROADCAST", "Hapus broadcast", "BERHASIL", String(row.text));
	return { success: true, message: "Broadcast dihapus dari semua akun." };
}
