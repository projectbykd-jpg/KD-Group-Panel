// Akun per orang: Ganti Password (login pertama & menu profil), Lupa Password (permintaan ke admin), Reset Password oleh admin.
// Lupa Password sengaja TIDAK otomatis: panel tidak menyimpan email/HP terverifikasi, jadi reset mandiri hanya dengan
// username = siapa pun bisa membajak akun orang lain. Admin memastikan orangnya dulu, lalu memberi password sementara.
import { MUST_CHANGE_MSG, requireSession } from "./auth";
import { getSys } from "../lib/settings";
import { getUserProfile } from "../lib/db";
import { hashPassword, verifyPassword } from "../lib/crypto";
import { logActivity } from "../lib/activity";
import { revokeUserSessions } from "../lib/session";
import { tsNow, tsPlusMinutes } from "../lib/time";
import { checkNewPassword, makeTempPassword } from "../lib/password-policy";
import { enqueueNotify } from "../lib/admin-notify";

export { MUST_CHANGE_MSG };

const ready = new WeakSet<object>();
async function ensureTable(env: Env): Promise<void> {
	if (ready.has(env.DB)) return;
	await env.DB.prepare(
		`CREATE TABLE IF NOT EXISTS pw_reset_request (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			username TEXT NOT NULL,
			note TEXT NOT NULL DEFAULT '',
			ip TEXT NOT NULL DEFAULT '',
			created_at TEXT NOT NULL,
			status TEXT NOT NULL DEFAULT 'OPEN',
			handled_by TEXT NOT NULL DEFAULT '',
			handled_at TEXT NOT NULL DEFAULT ''
		)`,
	).run();
	await env.DB.prepare(`CREATE INDEX IF NOT EXISTS ix_pw_reset_status ON pw_reset_request (status, id)`).run();
	await env.DB.prepare(`CREATE INDEX IF NOT EXISTS ix_pw_reset_ip ON pw_reset_request (ip, created_at)`).run();
	ready.add(env.DB);
}

/** Ganti password milik sendiri. Dipakai juga di layar wajib ganti (login pertama / sesudah Reset Password). */
export async function changeMyPassword(env: Env, token: string, oldPassword: string, newPassword: string) {
	const sess = await requireSession(env, token, { ignoreMaintenance: true, allowBot: true, allowPwChange: true });
	const p = sess.profile;
	const oldPw = String(oldPassword ?? "");
	const newPw = String(newPassword ?? "");
	if (!oldPw) return { success: false, message: p.mustChangePw ? "Isi password sementara dari admin." : "Isi password lama." };
	if (!(await verifyPassword(p.passwordHash, oldPw))) {
		// salah berkali-kali = akun dikunci sementara, sama seperti login (supaya sesi curian tidak bisa dipakai menebak)
		const n = (p.lockedUntil && p.lockedUntil <= tsNow() ? 0 : p.failedLogin) + 1;
		const lock = n >= (await getSys(env, "sys_login_max_fails")) ? tsPlusMinutes(await getSys(env, "sys_login_lock_minutes")) : null;
		await env.DB.prepare(`UPDATE users SET failed_login = ?, locked_until = ? WHERE id = ?`).bind(n, lock, p.id).run();
		await logActivity(env, p.username, "GANTI PASSWORD", "Password lama salah", "GAGAL");
		return { success: false, message: (p.mustChangePw ? "Password sementara salah." : "Password lama salah.") + (lock ? " Akun dikunci sementara." : "") };
	}
	const bad = await checkNewPassword(env, newPw, { username: p.username, websites: p.websites });
	if (bad) return { success: false, message: bad };
	if (await verifyPassword(p.passwordHash, newPw)) return { success: false, message: "Password baru harus berbeda dari password lama/sementara." };
	await env.DB.prepare(`UPDATE users SET password_hash = ?, must_change_pw = 0, pw_temp_until = '', failed_login = 0, locked_until = NULL WHERE id = ?`)
		.bind(await hashPassword(newPw), p.id)
		.run();
	// perangkat lain (mungkin orang lain yang tahu password lama) keluar; perangkat ini tetap masuk
	await revokeUserSessions(env, p.username, sess.token);
	await logActivity(env, p.username, "GANTI PASSWORD", p.mustChangePw ? "Password baru dibuat (login pertama / sesudah reset)" : "Password diganti sendiri", "BERHASIL");
	return { success: true, message: "Password baru tersimpan. Perangkat lain yang memakai akun ini sudah dikeluarkan." };
}

const NEUTRAL = "Permintaan terkirim ke admin. Hubungi admin agar mereka memastikan ini benar kamu, lalu admin memberi password sementara.";

/** Tombol Lupa password di halaman login (tanpa login). Jawaban SELALU sama, supaya tidak bisa dipakai menebak username. */
export async function requestPasswordReset(env: Env, username: string, note: string, ip: string) {
	const clean = String(username ?? "").trim().slice(0, 60);
	if (!clean) return { success: false, message: "Isi username dulu." };
	try {
		await ensureTable(env);
		const since = tsPlusMinutes(-60);
		const perIp = await env.DB.prepare(`SELECT COUNT(*) n FROM pw_reset_request WHERE ip = ? AND created_at >= ?`).bind(ip, since).first<{ n: number }>();
		if (Number(perIp?.n ?? 0) >= (await getSys(env, "sys_pw_reset_per_hour"))) return { success: true, message: NEUTRAL };
		const p = await getUserProfile(env, clean);
		if (!p || p.status === "NONAKTIF") return { success: true, message: NEUTRAL };
		const open = await env.DB.prepare(`SELECT id FROM pw_reset_request WHERE lower(username) = ? AND status = 'OPEN'`).bind(p.username.toLowerCase()).first<{ id: number }>();
		const text = String(note ?? "").replace(/\s+/g, " ").trim().slice(0, 200);
		if (open) {
			await env.DB.prepare(`UPDATE pw_reset_request SET note = CASE WHEN ? != '' THEN ? ELSE note END, ip = ? WHERE id = ?`).bind(text, text, ip, open.id).run();
			return { success: true, message: NEUTRAL };
		}
		const r = await env.DB.prepare(`INSERT INTO pw_reset_request (username, note, ip, created_at) VALUES (?, ?, ?, ?)`).bind(p.username, text, ip, tsNow()).run();
		await logActivity(env, p.username, "LUPA PASSWORD", "Minta reset password dari halaman login", "INFO", (text ? "Pesan: " + text + " | " : "") + "IP " + ip);
		await enqueueNotify(env, "pwreset", "pwreset:" + String(r.meta?.last_row_id ?? p.username + tsNow()), {
			t: `${p.username}${p.displayName && p.displayName !== p.username ? " (" + p.displayName + ")" : ""} minta reset password${text ? ": " + text : ""}. Pastikan orangnya dulu, lalu Admin > Users > Reset Password.`,
		});
	} catch (e) {
		console.error("requestPasswordReset", e);
	}
	return { success: true, message: NEUTRAL };
}

/** Admin > Users: permintaan Lupa Password yang belum ditangani. */
export async function adminListResetRequests(env: Env, token: string) {
	await requireSession(env, token, { admin: true });
	await ensureTable(env);
	const rows = await env.DB.prepare(`SELECT id, username, note, ip, created_at FROM pw_reset_request WHERE status = 'OPEN' ORDER BY id DESC LIMIT 50`).all<{ id: number; username: string; note: string; ip: string; created_at: string }>();
	return { success: true, requests: (rows.results ?? []).map((r) => ({ id: r.id, username: r.username, note: r.note, ip: r.ip, at: r.created_at })) };
}

/** Abaikan permintaan (mis. bukan orangnya). */
export async function adminDismissResetRequest(env: Env, token: string, id: unknown) {
	const admin = await requireSession(env, token, { admin: true });
	await ensureTable(env);
	const row = await env.DB.prepare(`SELECT id, username FROM pw_reset_request WHERE id = ? AND status = 'OPEN'`).bind(Number(id) || 0).first<{ id: number; username: string }>();
	if (!row) return { success: false, message: "Permintaan tidak ditemukan atau sudah ditangani." };
	await env.DB.prepare(`UPDATE pw_reset_request SET status = 'DIABAIKAN', handled_by = ?, handled_at = ? WHERE id = ?`).bind(admin.username, tsNow(), row.id).run();
	await logActivity(env, admin.username, "LUPA PASSWORD", "Permintaan diabaikan | Target: " + row.username, "INFO");
	return { success: true, message: "Permintaan diabaikan." };
}

/** Admin membuat password sementara baru (acak) untuk user. Ditampilkan SEKALI; user wajib menggantinya saat login. */
export async function adminResetPassword(env: Env, token: string, targetUsername: string) {
	const admin = await requireSession(env, token, { admin: true });
	const target = String(targetUsername ?? "").trim();
	if (!target) return { success: false, message: "Username target kosong." };
	if (target.toLowerCase() === admin.username.toLowerCase()) return { success: false, message: "Untuk akunmu sendiri pakai menu Ganti Password (ikon profil)." };
	const row = await env.DB.prepare(`SELECT id, username, status FROM users WHERE username_lc = ?`).bind(target.toLowerCase()).first<{ id: number; username: string; status: string }>();
	if (!row) return { success: false, message: "User tidak ditemukan." };
	const temp = makeTempPassword();
	const hours = await getSys(env, "sys_pw_temp_hours");
	const status = String(row.status).toUpperCase() === "TERKUNCI" ? "AKTIF" : row.status;
	await getUserProfile(env, row.username); // memastikan kolom must_change_pw / pw_temp_until sudah ada
	await env.DB.prepare(`UPDATE users SET password_hash = ?, must_change_pw = 1, pw_temp_until = ?, failed_login = 0, locked_until = NULL, status = ? WHERE id = ?`)
		.bind(await hashPassword(temp), tsPlusMinutes(hours * 60), status, row.id)
		.run();
	await revokeUserSessions(env, row.username);
	await ensureTable(env);
	await env.DB.prepare(`UPDATE pw_reset_request SET status = 'SELESAI', handled_by = ?, handled_at = ? WHERE lower(username) = ? AND status = 'OPEN'`)
		.bind(admin.username, tsNow(), row.username.toLowerCase())
		.run();
	await logActivity(env, admin.username, "RESET PASSWORD", "Target: " + row.username, "BERHASIL", `Password sementara berlaku ${hours} jam; semua sesi user dikeluarkan.`);
	return { success: true, username: row.username, tempPassword: temp, tempHours: hours, message: `Password sementara ${row.username} dibuat. Berikan langsung ke orangnya; berlaku ${hours} jam.` };
}
