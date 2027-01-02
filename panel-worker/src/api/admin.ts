// Port PanelCore.gs: adminListUsersInternal_ / adminSaveUserInternal_ /
// adminDeleteUserInternal_ / adminResetUserLockInternal_ + adminListActiveSessions
// + kontrol Auto Posting & retensi Activity Log (versi Cloudflare).
import { requireSession } from "./auth";
import { hashPassword } from "../lib/crypto";
import { CHAT_AUDIT, logActivity } from "../lib/activity";
import { getUserProfiles, withUserMenusColumn } from "../lib/db";
import { MENU_ITEMS, MENU_KEYS, menuLabel, parseMenus, serializeMenus, type MenuKey } from "../lib/menus";
import { listActiveSessions, migrateKvSessionsOnce, revokeUserSessions } from "../lib/session";
import { lastDevices } from "../lib/sec-guard";
import { tsNow, tsPlusMinutes } from "../lib/time";
import { checkNewPassword, makeTempPassword } from "../lib/password-policy";
import { seedNewUserSettings, seedSummary } from "../lib/account-setup";
import { SYS_SETTINGS, getAllSys, getSys, saveSys } from "../lib/settings";
import { agentAgeSec, listAgents, setAgentStop } from "../lib/agent-key";
import { AGENT_RESTART_HINT } from "./auto-input";

const OFFSET_MS = 7 * 60 * 60 * 1000;
const msToWIB = (ms: number): string =>
	ms ? new Date(ms + OFFSET_MS).toISOString().slice(0, 19).replace("T", " ") : "-";

async function getSetting(env: Env, key: string): Promise<string> {
	const r = await env.DB.prepare(`SELECT value FROM settings WHERE key = ?`).bind(key).first<{ value: string }>();
	return String(r?.value ?? "");
}
async function setSetting(env: Env, key: string, value: string): Promise<void> {
	await env.DB.prepare(
		`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
	)
		.bind(key, value)
		.run();
}
export async function isAutoPostEnabled(env: Env): Promise<boolean> {
	return String(await getSetting(env, "autopost_enabled") || "TRUE").toUpperCase().trim() !== "FALSE";
}

const ROLES = ["ADMIN", "OPERATOR", "VIEWER", "BOT"];
const STATUSES = ["AKTIF", "NONAKTIF", "TERKUNCI"];

function toWebsitesJson(input: unknown): string {
	let arr: string[];
	if (Array.isArray(input)) arr = input.map((x) => String(x));
	else arr = String(input ?? "").split(",");
	return JSON.stringify(
		arr.map((s) => s.trim().toUpperCase()).filter(Boolean),
	);
}

export async function adminListUsers(env: Env, token: string) {
	await requireSession(env, token, { admin: true });
	const res = await withUserMenusColumn(env, () =>
		env.DB.prepare(
			`SELECT username, display_name, websites, role, status,
			        perm_telegram, perm_linktree, perm_panelz, last_login_at, failed_login, note, menus
			 FROM users ORDER BY lower(username)`,
		).all<Record<string, unknown>>(),
	);
	return (res.results ?? []).map((r) => {
		let sites = "";
		try {
			sites = (JSON.parse(String(r.websites ?? "[]")) as string[]).join(",");
		} catch {
			sites = String(r.websites ?? "");
		}
		return {
			username: String(r.username ?? ""),
			displayName: String(r.display_name ?? ""),
			websites: sites,
			role: String(r.role ?? "OPERATOR").toUpperCase(),
			status: String(r.status ?? "AKTIF").toUpperCase(),
			telegram: !!r.perm_telegram,
			linktree: !!r.perm_linktree,
			panelz: !!r.perm_panelz,
			lastLogin: String(r.last_login_at ?? ""),
			failed: Number(r.failed_login ?? 0),
			note: String(r.note ?? ""),
			// null = semua menu (default)
			menus: parseMenus(r.menus),
		};
	});
}

/**
 * Atur Akses Menu BANYAK user sekaligus (Admin > Users > Atur Akses Massal).
 * mode: "set" = persis daftar ini | "add" = tambahkan menu ini | "remove" = cabut menu ini | "all" = kembali ke semua menu.
 * ADMIN (selalu semua menu) dan BOT (menu BOT terpisah) dilewati dan dilaporkan. Satu batch tulis; dicatat di Aktivitas.
 */
export async function adminBulkSetMenus(env: Env, token: string, usernames: unknown, menus: unknown, mode: unknown) {
	const admin = await requireSession(env, token, { admin: true });
	const m = String(mode ?? "");
	if (!["set", "add", "remove", "all"].includes(m)) return { success: false, message: "Cara terap tidak dikenal." };
	const names = [...new Set((Array.isArray(usernames) ? usernames : []).map((u) => String(u ?? "").trim().toLowerCase()).filter(Boolean))];
	if (!names.length) return { success: false, message: "Pilih minimal 1 user." };
	if (names.length > 500) return { success: false, message: "Maksimal 500 user sekali terap." };
	const wanted = new Set((Array.isArray(menus) ? menus : []).map((x) => String(x)));
	const picked: MenuKey[] = MENU_KEYS.filter((k) => wanted.has(k));
	if ((m === "add" || m === "remove") && !picked.length) return { success: false, message: "Pilih minimal 1 menu untuk ditambah/dicabut." };

	const rows = await withUserMenusColumn(env, () =>
		env.DB.prepare(`SELECT id, username, username_lc, role, menus FROM users WHERE username_lc IN (${names.map(() => "?").join(",")})`)
			.bind(...names)
			.all<{ id: number; username: string; username_lc: string; role: string; menus: string | null }>(),
	);
	const found = new Map((rows.results ?? []).map((r) => [r.username_lc, r]));
	const skipped: { username: string; reason: string }[] = [];
	const updates: { id: number; username: string; value: string }[] = [];
	let unchanged = 0;
	for (const lc of names) {
		const r = found.get(lc);
		if (!r) { skipped.push({ username: lc, reason: "tidak ditemukan" }); continue; }
		const role = String(r.role ?? "").toUpperCase();
		if (role === "ADMIN") { skipped.push({ username: r.username, reason: "ADMIN selalu semua menu" }); continue; }
		if (role === "BOT") { skipped.push({ username: r.username, reason: "akun BOT punya menu sendiri" }); continue; }
		const current = parseMenus(r.menus) ?? [...MENU_KEYS];
		let next: MenuKey[];
		if (m === "all") next = [...MENU_KEYS];
		else if (m === "set") next = picked;
		else if (m === "add") next = MENU_KEYS.filter((k) => current.includes(k) || picked.includes(k));
		else next = current.filter((k) => !picked.includes(k));
		// '' = semua menu (menu baru nanti ikut terbuka); '[]' = hanya Dashboard.
		const store = serializeMenus(next);
		if (store === String(r.menus ?? "")) { unchanged++; continue; }
		updates.push({ id: r.id, username: r.username, value: store });
	}
	if (updates.length) {
		await withUserMenusColumn(env, () => env.DB.batch(updates.map((u) => env.DB.prepare(`UPDATE users SET menus = ? WHERE id = ?`).bind(u.value, u.id))));
	}
	const modeText = { set: "atur persis", add: "tambah", remove: "cabut", all: "semua menu" }[m as "set"];
	const menuText = m === "all" ? "semua" : picked.length ? menuLabel(picked) : "(hanya Dashboard)";
	await logActivity(
		env,
		admin.username,
		"AKSES MENU MASSAL",
		`${modeText}: ${menuText} | diubah ${updates.length}, sama ${unchanged}, dilewati ${skipped.length}`,
		"BERHASIL",
		updates.map((u) => u.username).join(", ").slice(0, 900),
	);
	return {
		success: true,
		changed: updates.length,
		unchanged,
		skipped,
		message: `Akses menu ${updates.length} user diperbarui` + (unchanged ? `, ${unchanged} sudah sesuai` : "") + (skipped.length ? `, ${skipped.length} dilewati` : "") + ".",
	};
}

/** Daftar menu yang bisa diatur per user (dipakai form Admin -> Users). */
export const ADMIN_MENU_ITEMS = MENU_ITEMS;

export async function adminSaveUser(env: Env, token: string, data: Record<string, unknown>) {
	const admin = await requireSession(env, token, { admin: true });
	data = data ?? {};
	const original = String(data.originalUsername ?? "").trim();
	const username = String(data.username ?? "").trim();
	if (!username) throw new Error("Username wajib diisi.");
	const role = String(data.role ?? "OPERATOR").toUpperCase();
	const status = String(data.status ?? "AKTIF").toUpperCase();
	if (!ROLES.includes(role)) throw new Error("Role tidak valid.");
	if (!STATUSES.includes(status)) throw new Error("Status akun tidak valid.");

	const existing = await env.DB.prepare(`SELECT id, username FROM users WHERE username_lc = ?`)
		.bind(username.toLowerCase())
		.first<{ id: number; username: string }>();
	const originalRow = original
		? await env.DB.prepare(`SELECT id, username, role FROM users WHERE username_lc = ?`)
				.bind(original.toLowerCase())
				.first<{ id: number; username: string; role: string }>()
		: null;

	if (!original && existing) throw new Error("Username sudah digunakan.");
	if (original && !originalRow) throw new Error("User yang diedit tidak ditemukan.");
	if (original && existing && existing.id !== originalRow!.id) {
		throw new Error("Username baru sudah digunakan akun lain.");
	}
	if (
		originalRow &&
		originalRow.username.toLowerCase() === admin.username.toLowerCase() &&
		(role !== "ADMIN" || status !== "AKTIF")
	) {
		throw new Error("Akun admin yang sedang digunakan tidak boleh diturunkan role atau dinonaktifkan.");
	}

	const password = String(data.password ?? "");
	const websitesJson = toWebsitesJson(data.websites);
	const displayName = String(data.displayName ?? username).trim();
	const note = String(data.note ?? "");
	const telegram = data.telegram ? 1 : 0;
	const linktree = data.linktree ? 1 : 0;
	const panelz = data.panelz ? 1 : 0;
	// Hak akses menu: ADMIN selalu semua menu -> simpan default ''.
	const hasMenusField = Object.prototype.hasOwnProperty.call(data, "menus");
	const menus = role === "ADMIN" ? "" : serializeMenus(data.menus);

	if (originalRow) {
		const sets = [
			"username = ?",
			"username_lc = ?",
			"websites = ?",
			"perm_telegram = ?",
			"perm_linktree = ?",
			"perm_panelz = ?",
			"role = ?",
			"status = ?",
			"display_name = ?",
			"note = ?",
		];
		const args: unknown[] = [
			username,
			username.toLowerCase(),
			websitesJson,
			telegram,
			linktree,
			panelz,
			role,
			status,
			displayName,
			note,
		];
		const self = originalRow.username.toLowerCase() === admin.username.toLowerCase();
		if (password) {
			// Admin mengganti password akunnya SENDIRI -> berlaku aturan password biasa, tanpa wajib ganti.
			// Akun orang lain -> password ini SEMENTARA: berlaku sys_pw_temp_hours jam dan user wajib membuat password sendiri.
			const bad = self ? await checkNewPassword(env, password, { username, websites: JSON.parse(websitesJson) as string[] }) : password.length < 8 ? "Password sementara minimal 8 karakter (atau pakai tombol Reset Password agar dibuat otomatis)." : "";
			if (bad) throw new Error(bad);
			sets.push("password_hash = ?", "must_change_pw = ?", "pw_temp_until = ?", "failed_login = 0", "locked_until = NULL");
			args.push(await hashPassword(password), self ? 0 : 1, self ? "" : tsPlusMinutes((await getSys(env, "sys_pw_temp_hours")) * 60));
		}
		// Form lama (cache browser) belum mengirim `menus` -> jangan diubah.
		if (hasMenusField || role === "ADMIN") {
			sets.push("menus = ?");
			args.push(menus);
		}
		args.push(originalRow.id);
		await withUserMenusColumn(env, () => env.DB.prepare(`UPDATE users SET ${sets.join(", ")} WHERE id = ?`).bind(...args).run());
		// Sesi lama tidak boleh bertahan setelah identitas/kredensial berubah:
		// rename -> sesi atas nama lama jadi yatim (dan bisa diwarisi akun baru
		// yang memakai nama itu); password di-reset / akun dinonaktifkan -> token
		// yang mungkin sudah bocor harus mati. Sesi admin yang sedang memproses
		// dipertahankan (kalau dia mengubah akunnya sendiri).
		if (originalRow.username.toLowerCase() !== username.toLowerCase()) {
			await revokeUserSessions(env, originalRow.username);
		} else if (password || status !== "AKTIF") {
			await revokeUserSessions(env, username, admin.token);
		}
		await logActivity(
			env,
			admin.username,
			"EDIT USER",
			`Target: ${username} | Role: ${role} | Status: ${status}`,
			"BERHASIL",
			`Website: ${websitesJson} | Menu: ${menus || "semua"}`,
		);
		const renamed = originalRow.username.toLowerCase() !== username.toLowerCase();
		return {
			success: true,
			message:
				"User berhasil diperbarui." +
				(password && !self ? ` Password sementara berlaku ${await getSys(env, "sys_pw_temp_hours")} jam; saat login ${username} wajib membuat password sendiri.` : "") +
				(renamed ? ` Catatan: pengaturan per akun (Lap, sesi Auto Prediksi, Jalur Kedua, Invest) tetap tercatat atas nama ${originalRow.username} dan tidak ikut pindah.` : ""),
		};
	}

	// Akun baru: password dari admin selalu SEMENTARA. Kosong = dibuat otomatis (acak, ditampilkan sekali ke admin).
	if (password && password.length < 8) throw new Error("Password sementara minimal 8 karakter. Kosongkan agar dibuat otomatis.");
	const tempPassword = password || makeTempPassword();
	const passwordHash = await hashPassword(tempPassword);
	const tempUntil = tsPlusMinutes((await getSys(env, "sys_pw_temp_hours")) * 60);
	await withUserMenusColumn(env, () =>
		env.DB.prepare(
			`INSERT INTO users
			   (username, username_lc, password_hash, websites, perm_telegram, perm_linktree, perm_panelz,
			    role, status, display_name, note, menus, must_change_pw, pw_temp_until)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
		)
			.bind(
				username,
				username.toLowerCase(),
				passwordHash,
				websitesJson,
				telegram,
				linktree,
				panelz,
				role,
				status,
				displayName,
				note,
				menus,
				tempUntil,
			)
			.run(),
	);
	const seed = await seedNewUserSettings(env, username, JSON.parse(websitesJson) as string[], String(data.copyFrom ?? ""));
	const seedText = seedSummary(seed);
	await logActivity(
		env,
		admin.username,
		"TAMBAH USER",
		`Target: ${username} | Role: ${role} | Status: ${status}`,
		"BERHASIL",
		`Website: ${websitesJson}` + (seedText ? " | " + seedText : "") + (seed.errors.length ? " | Gagal salin: " + seed.errors.join("; ").slice(0, 300) : ""),
	);
	return {
		success: true,
		message: "User baru berhasil ditambahkan." + (seedText ? " " + seedText : "") + (seed.errors.length ? " Sebagian pengaturan gagal disalin; user bisa mengisinya sendiri." : ""),
		username,
		// hanya bila dibuat otomatis: ditampilkan SEKALI ke admin, tidak disimpan polos di mana pun
		tempPassword: password ? "" : tempPassword,
		tempHours: await getSys(env, "sys_pw_temp_hours"),
	};
}

export async function adminDeleteUser(env: Env, token: string, targetUsername: string) {
	const admin = await requireSession(env, token, { admin: true });
	const target = String(targetUsername ?? "").trim();
	if (!target) throw new Error("Username target kosong.");
	if (target.toLowerCase() === admin.username.toLowerCase()) {
		throw new Error("Anda tidak dapat menghapus akun admin yang sedang digunakan.");
	}
	const row = await env.DB.prepare(`SELECT id, role FROM users WHERE username_lc = ?`)
		.bind(target.toLowerCase())
		.first<{ id: number; role: string }>();
	if (!row) throw new Error("User tidak ditemukan.");
	if (String(row.role).toUpperCase() === "ADMIN") {
		const cnt = await env.DB.prepare(`SELECT COUNT(*) n FROM users WHERE upper(role) = 'ADMIN'`).first<{
			n: number;
		}>();
		if (Number(cnt?.n ?? 0) <= 1) throw new Error("Admin terakhir tidak boleh dihapus.");
	}
	await env.DB.prepare(`DELETE FROM users WHERE id = ?`).bind(row.id).run();
	// Cabut sesinya: kalau tidak, token lama ikut berlaku untuk akun baru yang
	// kelak dibuat dengan username yang sama.
	await revokeUserSessions(env, target);
	await logActivity(env, admin.username, "HAPUS USER", "Target: " + target, "BERHASIL", "Akun dihapus");
	return { success: true, message: "User " + target + " berhasil dihapus." };
}

export async function adminResetUserLock(env: Env, token: string, targetUsername: string) {
	const admin = await requireSession(env, token, { admin: true });
	const target = String(targetUsername ?? "").trim();
	const row = await env.DB.prepare(`SELECT id, username, status FROM users WHERE username_lc = ?`)
		.bind(target.toLowerCase())
		.first<{ id: number; username: string; status: string }>();
	if (!row) throw new Error("User tidak ditemukan.");
	const newStatus = String(row.status).toUpperCase() === "TERKUNCI" ? "AKTIF" : row.status;
	await env.DB.prepare(
		`UPDATE users SET failed_login = 0, locked_until = NULL, status = ? WHERE id = ?`,
	)
		.bind(newStatus, row.id)
		.run();
	await logActivity(
		env,
		admin.username,
		"RESET KUNCI USER",
		"Target: " + row.username,
		"BERHASIL",
		"Login gagal direset menjadi 0",
	);
	return { success: true, message: "Kunci dan login gagal " + row.username + " berhasil direset." };
}

export async function adminListActiveSessions(env: Env, token: string) {
	await requireSession(env, token, { admin: true });
	await migrateKvSessionsOnce(env); // no-op setelah sekali jalan
	// Dibaca dari D1 (bukan SESS.list) — kuota KV list Free cuma 1000/hari.
	const groups = await listActiveSessions(env);

	// Profil semua user diambil dalam SATU query (dulu: 1 query per user aktif).
	const [profiles, devs] = await Promise.all([getUserProfiles(env, groups.map((g) => g.username)), lastDevices(env).catch(() => new Map())]);

	const sessions = [];
	for (const g of groups) {
		const p = profiles.get(g.username.toLowerCase()) ?? null;
		const websites = p ? p.websites : [];
		const telegramOn = !!(p && p.permissions.telegram);
		sessions.push({
			username: g.username,
			displayName: p ? p.displayName : g.username,
			role: p ? p.role : "-",
			websites: websites.join(", "),
			telegram: telegramOn,
			sessions: g.count,
			loginAt: msToWIB(g.firstLoginMs),
			expiresAt: msToWIB(g.lastExpiresMs),
			autoPostEligible: telegramOn && websites.length > 0,
			// Perangkat & jaringan terakhir yang memakai sesi akun ini (pengikat sesi, lib/sec-guard.ts).
			device: devs.get(g.username.toLowerCase()) ?? null,
		});
	}

	return {
		success: true,
		generatedAt: tsNow(),
		autoPostEnabled: await isAutoPostEnabled(env),
		totalUsers: sessions.length,
		totalSessions: sessions.reduce((n, s) => n + s.sessions, 0),
		sessions,
	};
}

/**
 * Keluarkan paksa: cabut semua sesi satu user (target diisi) atau SEMUA user kecuali admin yang menekan (target kosong).
 * Dipakai saat ada tanda pembobolan: semua token yang mungkin dicuri mati seketika, pemiliknya tinggal login ulang.
 */
export async function adminRevokeSessions(env: Env, token: string, target: string) {
	const admin = await requireSession(env, token, { admin: true });
	const t = String(target ?? "").trim();
	let n = 0;
	if (t) {
		n = await revokeUserSessions(env, t, t.toLowerCase() === admin.username.toLowerCase() ? admin.token : "");
	} else {
		const rows = (await env.DB.prepare(`SELECT DISTINCT username FROM sessions`).all<{ username: string }>()).results ?? [];
		for (const r of rows) n += await revokeUserSessions(env, r.username, admin.token);
	}
	await logActivity(env, admin.username, "KEAMANAN", t ? "Keluarkan paksa user " + t : "Keluarkan paksa SEMUA user", "BERHASIL", n + " sesi dicabut");
	return { success: true, revoked: n, message: n ? `${n} sesi dicabut. Pemiliknya harus login ulang.` : "Tidak ada sesi yang perlu dicabut." };
}

// --- Kontrol Auto Posting Prediksi (settings.autopost_enabled) ------------
export async function adminSetAutoPost(env: Env, token: string, enabled: boolean) {
	const s = await requireSession(env, token, { admin: true });
	await setSetting(env, "autopost_enabled", enabled ? "TRUE" : "FALSE");
	await setSetting(env, "updated_by", s.username);
	await setSetting(env, "updated_at", tsNow());
	await logActivity(
		env,
		s.username,
		"AUTO POSTING",
		enabled ? "Auto posting prediksi diaktifkan" : "Auto posting prediksi dinonaktifkan",
		"BERHASIL",
		"",
	);
	return {
		success: true,
		enabled,
		message: enabled
			? "Auto Posting Prediksi AKTIF. Pastikan cron eksternal memanggil /__cron?job=autopost tiap menit."
			: "Auto Posting Prediksi DINONAKTIFKAN. Router akan melewati semua sesi jam.",
	};
}

// --- Retensi Activity Log (pengganti "backup" sheet Apps Script) ----------

/** Catatan "admin membaca chat orang lain" punya masa simpan sendiri (lebih lama), tidak ikut terpangkas retensi biasa. */
async function deleteOldLog(env: Env, cutoff: string) {
	const audit = new Date(Date.now() + OFFSET_MS - (await getSys(env, "sys_chat_audit_days")) * 864e5).toISOString().slice(0, 10);
	return env.DB.prepare(`DELETE FROM activity_log WHERE ts < ? AND (action <> ? OR ts < ?)`).bind(cutoff, CHAT_AUDIT, audit).run();
}

export async function adminPruneActivityLog(env: Env, token: string) {
	const s = await requireSession(env, token, { admin: true });
	const cutoff = new Date(Date.now() + OFFSET_MS - (await getSys(env, "sys_log_retention_days")) * 864e5).toISOString().slice(0, 10);
	const before = await env.DB.prepare(`SELECT COUNT(*) n FROM activity_log`).first<{ n: number }>();
	// `ts < cutoff` (bukan substr(ts,1,10) < cutoff) supaya index ix_activity_ts
	// kepakai -- hasilnya sama persis karena ts selalu "yyyy-MM-dd HH:mm:ss".
	await deleteOldLog(env, cutoff);
	const after = await env.DB.prepare(`SELECT COUNT(*) n FROM activity_log`).first<{ n: number }>();
	const removed = Number(before?.n ?? 0) - Number(after?.n ?? 0);
	await setSetting(env, "log_pruned_at", tsNow());
	await logActivity(
		env,
		s.username,
		"RETENSI LOG",
		`Pangkas log < ${cutoff}: ${removed} baris dihapus, tersisa ${after?.n ?? 0}.`,
		"BERHASIL",
		"",
	);
	return {
		success: true,
		removed,
		remaining: Number(after?.n ?? 0),
		message: `${removed} baris log lama (> ${await getSys(env, "sys_log_retention_days")} hari) dihapus. Tersisa ${after?.n ?? 0} baris.`,
	};
}

/** Dipanggil dari cron harian (index.ts) — hening, tanpa sesi. */
export async function pruneActivityLogCron(env: Env): Promise<number> {
	if (String(await getSetting(env, "log_retention_enabled") || "TRUE").toUpperCase() === "FALSE") return 0;
	const cutoff = new Date(Date.now() + OFFSET_MS - (await getSys(env, "sys_log_retention_days")) * 864e5).toISOString().slice(0, 10);
	const res = await deleteOldLog(env, cutoff);
	await setSetting(env, "log_pruned_at", tsNow());
	return res.meta?.changes ?? 0;
}

// --- Pengaturan Sistem (nilai angka dengan batas aman; lihat lib/settings.ts) ---
export async function adminGetSystemSettings(env: Env, token: string) {
	await requireSession(env, token, { admin: true });
	const items = await getAllSys(env);
	return {
		success: true,
		settings: items.map(({ def, value }) => ({
			key: def.key, group: def.group, label: def.label, hint: def.hint, unit: def.unit ?? "",
			value, def: def.def, min: def.min, max: def.max,
		})),
	};
}

export async function adminSaveSystemSettings(env: Env, token: string, values: unknown) {
	const s = await requireSession(env, token, { admin: true });
	const v = (values && typeof values === "object" ? values : {}) as Record<string, unknown>;
	const changed = await saveSys(env, v);
	await logActivity(env, s.username, "PENGATURAN SISTEM", changed.length ? changed.join(", ") : "Tidak ada perubahan", "BERHASIL", "");
	return { ...(await adminGetSystemSettings(env, token)), message: "Pengaturan sistem tersimpan." };
}
export const SYSTEM_SETTING_KEYS = SYS_SETTINGS.map((d) => d.key);

// --- Agen laptop (kd-agent.cmd di laptop kantor): daftar + matikan total dari panel -----------------------------------------
/** Semua agen laptop: pemilik, detak terakhir, IP, versi, status (ONLINE/OFFLINE/DIMATIKAN). Tanpa kunci. */
export async function adminListAgents(env: Env, token: string) {
	await requireSession(env, token, { admin: true });
	const [agents, offlineSec] = await Promise.all([listAgents(env), getSys(env, "sys_agent_offline_sec")]);
	return {
		success: true,
		agents: agents.map((a) => {
			const ageSec = agentAgeSec(a.seenAt);
			return {
				username: a.username,
				seenAt: a.seenAt,
				ageSec,
				ip: a.seenIp,
				ver: a.ver,
				stopAt: a.stopAt,
				stopBy: a.stopBy,
				state: a.stopAt ? "DIMATIKAN" : ageSec >= 0 && ageSec <= offlineSec ? "ONLINE" : a.seenAt ? "OFFLINE" : "BELUM TERSAMBUNG",
			};
		}),
	};
}

/**
 * stop=true: matikan agen (target = username; "" = SEMUA agen). Agen di laptop menutup diri total dalam ±10 dtk dan tidak menyala
 * ulang. stop=false: izinkan nyala lagi (agen harus dijalankan ulang di laptop -- proses yang sudah tertutup tidak bisa dihidupkan
 * dari jarak jauh).
 */
export async function adminAgentStop(env: Env, token: string, target: string, stop: boolean) {
	const admin = await requireSession(env, token, { admin: true });
	const t = String(target ?? "").trim();
	const names = t ? [t] : (await listAgents(env)).filter((a) => (stop ? !a.stopAt : !!a.stopAt)).map((a) => a.username);
	let n = 0;
	for (const u of names) if (await setAgentStop(env, u, stop ? admin.username : "")) n++;
	await logActivity(env, admin.username, "AGEN LAPTOP", (stop ? "Matikan agen laptop " : "Izinkan nyala agen laptop ") + (t || "SEMUA"), "BERHASIL", n + " agen");
	if (!n) return { success: t ? false : true, changed: 0, message: t ? "Akun itu belum punya kunci agen." : stop ? "Tidak ada agen yang perlu dimatikan." : "Tidak ada agen yang sedang dimatikan." };
	return {
		success: true,
		changed: n,
		message: stop
			? `${n} agen dimatikan. Agen yang sedang tersambung menutup diri total dalam ±10 detik dan tidak menyala ulang.`
			: `${n} agen diizinkan nyala lagi. ${AGENT_RESTART_HINT}`,
	};
}
