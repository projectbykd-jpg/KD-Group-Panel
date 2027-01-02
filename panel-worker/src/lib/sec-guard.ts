// Pengikat sesi ke perangkat -- penangkal "token login dicuri lalu dipakai dari luar lewat proxy".
//
// MASALAH LAMA: token sesi (kd_session) disimpan di cookie yang bisa dibaca JavaScript, berlaku berminggu-minggu, dan
// server menerimanya dari mana saja. Siapa pun yang menyalin token itu (ekstensi browser nakal, malware pencuri cookie,
// orang yang meminjam laptop, tangkapan layar DevTools) bisa masuk dari komputer/proxy lain tanpa password.
//
// SEKARANG setiap sesi diikat ke:
//  1. KUNCI PERANGKAT: cookie `kd_dev` yang dipasang SERVER saat login -- HttpOnly (tidak bisa dibaca JavaScript / ekstensi
//     / skrip sisipan), Secure, SameSite=Strict. Yang tersimpan di database hanya sidik jari SHA-256-nya. Token tanpa kunci
//     perangkat yang cocok = DITOLAK dan sesinya DICABUT (token itu dianggap bocor).
//  2. JENIS BROWSER + SISTEM OPERASI (User-Agent tanpa nomor versi, jadi update Chrome tidak menendang user).
//  3. NEGARA dan JARINGAN (ASN / penyedia internet) saat login -- bisa dimatikan di Admin > Pengaturan Sistem > Sesi Login.
//     Proxy dari luar hampir selalu berbeda jaringan dengan kantor/rumah operator.
//  4. BATAS DIAM: sesi yang tidak dipakai sama sekali sekian jam berakhir sendiri.
// Sesi lama (dibuat sebelum fitur ini) tidak punya ikatan -> ditolak sekali, semua orang login ulang satu kali.
//
// Pelanggaran dicatat di Log Aktivitas (aksi KEAMANAN) dan dikabarkan ke grup Telegram admin (kategori Keamanan).
import { getSys } from "./settings";
import { deleteSession } from "./session";
import { logActivity } from "./activity";
import { enqueueNotify } from "./admin-notify";

export const DEV_COOKIE = "kd_dev";
const DEV_MAX_AGE = 400 * 86400; // batas maksimum cookie di Chrome; hanya identitas perangkat, bukan izin masuk
const TOUCH_MS = 5 * 60_000; // catat "terakhir dipakai" paling sering 5 menit sekali (hemat tulis D1)
const CACHE_MS = 20_000;

export interface BindRow {
	token: string;
	username: string;
	dev_hash: string;
	ua_hash: string;
	ua: string;
	ip: string;
	country: string;
	asn: number;
	as_org: string;
	created_at: number;
	seen_at: number;
}

let ready = new WeakSet<object>();
export function resetSecGuard(): void {
	ready = new WeakSet<object>();
	cache.clear();
}
async function ensure(env: Env): Promise<void> {
	if (ready.has(env.DB)) return;
	await env.DB.batch([
		env.DB.prepare(
			`CREATE TABLE IF NOT EXISTS session_bind (
				token TEXT PRIMARY KEY, username TEXT NOT NULL, dev_hash TEXT NOT NULL, ua_hash TEXT NOT NULL DEFAULT '',
				ua TEXT NOT NULL DEFAULT '', ip TEXT NOT NULL DEFAULT '', country TEXT NOT NULL DEFAULT '', asn INTEGER NOT NULL DEFAULT 0,
				as_org TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, seen_at INTEGER NOT NULL
			)`,
		),
		env.DB.prepare(`CREATE INDEX IF NOT EXISTS ix_session_bind_user ON session_bind (username)`),
		env.DB.prepare(
			`CREATE TABLE IF NOT EXISTS known_device (
				username_lc TEXT NOT NULL, dev_hash TEXT NOT NULL, first_at INTEGER NOT NULL, last_at INTEGER NOT NULL,
				PRIMARY KEY (username_lc, dev_hash)
			)`,
		),
	]);
	ready.add(env.DB);
}

const cache = new Map<string, { row: BindRow | null; at: number }>();

async function sha(v: string): Promise<string> {
	const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)));
	return [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
}

export function readCookie(req: Request, name: string): string {
	for (const part of (req.headers.get("cookie") ?? "").split(";")) {
		const i = part.indexOf("=");
		if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
	}
	return "";
}

/** User-Agent tanpa angka versi: "mozilla/ (windows nt ; win; x) ... chrome/ safari/" -> update browser tidak dianggap perangkat lain. */
export function uaFamily(ua: string): string {
	return String(ua || "").toLowerCase().replace(/[\d._]+/g, "").replace(/\s+/g, " ").trim().slice(0, 300);
}

/** Ringkasan User-Agent yang mudah dibaca admin: "Chrome · Windows". */
export function uaLabel(ua: string): string {
	const u = String(ua || "");
	const b = /edg\//i.test(u) ? "Edge" : /opr\/|opera/i.test(u) ? "Opera" : /samsungbrowser/i.test(u) ? "Samsung Internet" : /firefox\//i.test(u) ? "Firefox"
		: /chrome\/|crios\//i.test(u) ? "Chrome" : /safari\//i.test(u) ? "Safari" : u ? "Browser lain" : "-";
	const o = /android/i.test(u) ? "Android" : /iphone|ipad|ios/i.test(u) ? "iOS" : /windows/i.test(u) ? "Windows" : /mac os|macintosh/i.test(u) ? "macOS"
		: /linux/i.test(u) ? "Linux" : "";
	return o ? `${b} · ${o}` : b;
}

export interface ClientInfo { ip: string; country: string; asn: number; asOrg: string; ua: string; uaHash: string; dev: string }
export async function clientInfo(req: Request): Promise<ClientInfo> {
	const cf = ((req as unknown as { cf?: Record<string, unknown> }).cf ?? {}) as Record<string, unknown>;
	const ua = (req.headers.get("user-agent") ?? "").slice(0, 400);
	return {
		ip: (req.headers.get("cf-connecting-ip") ?? "").slice(0, 64),
		country: String(cf.country ?? "").slice(0, 8),
		asn: Number(cf.asn) || 0,
		asOrg: String(cf.asOrganization ?? "").slice(0, 120),
		ua,
		uaHash: (await sha(uaFamily(ua))).slice(0, 32),
		dev: readCookie(req, DEV_COOKIE),
	};
}

function newDevKey(): string {
	const b = new Uint8Array(32);
	crypto.getRandomValues(b);
	return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

const place = (c: { ip: string; country: string; asOrg?: string; as_org?: string; asn: number }) =>
	[c.ip || "-", c.country || "?", (c.asOrg ?? c.as_org) || (c.asn ? "AS" + c.asn : "")].filter(Boolean).join(" · ");

/**
 * Dipanggil sesudah login berhasil: ikat token baru ke perangkat ini. Mengembalikan header Set-Cookie untuk kunci perangkat.
 * Browser yang sudah punya kunci perangkat memakai kunci yang sama (dikenali sebagai perangkat lama).
 */
export async function bindLogin(env: Env, req: Request, token: string, username: string): Promise<string> {
	await ensure(env);
	const c = await clientInfo(req);
	const dev = /^[0-9a-f]{64}$/.test(c.dev) ? c.dev : newDevKey();
	const devHash = await sha(dev);
	const now = Date.now();
	const lc = username.toLowerCase();
	const known = await env.DB.prepare(
		`SELECT (SELECT COUNT(*) FROM known_device WHERE username_lc = ?) AS n, (SELECT COUNT(*) FROM known_device WHERE username_lc = ? AND dev_hash = ?) AS me`,
	).bind(lc, lc, devHash).first<{ n: number; me: number }>();
	await env.DB.batch([
		env.DB.prepare(
			`INSERT OR REPLACE INTO session_bind (token, username, dev_hash, ua_hash, ua, ip, country, asn, as_org, created_at, seen_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
		).bind(token, username, devHash, c.uaHash, c.ua, c.ip, c.country, c.asn, c.asOrg, now, now),
		env.DB.prepare(
			`INSERT INTO known_device (username_lc, dev_hash, first_at, last_at) VALUES (?,?,?,?) ON CONFLICT(username_lc, dev_hash) DO UPDATE SET last_at = excluded.last_at`,
		).bind(lc, devHash, now, now),
	]);
	// Perangkat baru untuk akun yang SUDAH punya perangkat terdaftar -> kabari admin. Login pertama sesudah fitur ini
	// dipasang (semua akun belum punya perangkat) tidak dikabarkan supaya grup tidak banjir.
	if (Number(known?.n ?? 0) > 0 && !Number(known?.me ?? 0)) {
		const where = place(c);
		await logActivity(env, username, "KEAMANAN", "Login dari perangkat baru: " + uaLabel(c.ua) + " — " + where, "INFO");
		await enqueueNotify(env, "security", `newdev:${lc}:${devHash.slice(0, 16)}`, { r: "Login dari perangkat/browser BARU (password benar)", s: username, t: `${uaLabel(c.ua)} — ${where}` });
	}
	return `${DEV_COOKIE}=${dev}; Path=/; Max-Age=${DEV_MAX_AGE}; HttpOnly; Secure; SameSite=Strict`;
}

async function loadBind(env: Env, token: string): Promise<BindRow | null> {
	const hit = cache.get(token);
	if (hit && Date.now() - hit.at < CACHE_MS) return hit.row;
	await ensure(env);
	const row = await env.DB.prepare(`SELECT * FROM session_bind WHERE token = ?`).bind(token).first<BindRow>();
	cache.set(token, { row: row ?? null, at: Date.now() });
	if (cache.size > 2000) cache.delete(cache.keys().next().value as string);
	return row ?? null;
}

async function reject(env: Env, token: string, row: BindRow | null, c: ClientInfo, why: string, alert: boolean): Promise<string> {
	cache.delete(token);
	await deleteSession(env, token);
	try {
		await env.DB.prepare(`DELETE FROM session_bind WHERE token = ?`).bind(token).run();
	} catch {
		/* abaikan */
	}
	if (row && alert) {
		const detail = `${why}. Pemilik sesi: ${uaLabel(row.ua)} — ${place(row)}. Percobaan: ${uaLabel(c.ua)} — ${place(c)}`;
		await logActivity(env, row.username, "KEAMANAN", "Sesi dicabut: " + detail, "DIBLOKIR");
		await enqueueNotify(env, "security", `hijack:${token.slice(-12)}`, { r: "Sesi DICABUT — token dipakai dari tempat lain (kemungkinan dicuri)", s: row.username, t: detail });
	}
	return `Sesi telah berakhir demi keamanan: ${why}. Silakan login kembali.`;
}

/**
 * Pemeriksaan di pintu masuk SETIAP permintaan yang membawa token sesi (/api dan /ws). "" = lolos; selain itu pesan
 * penolakan (memuat "telah berakhir" -> panel otomatis kembali ke layar login). `bg` = pekerjaan sesudah jawaban dikirim.
 */
export async function guardSession(env: Env, req: Request, token: string, bg?: (p: Promise<unknown>) => void): Promise<string> {
	token = String(token ?? "").trim();
	if (!token.startsWith("dg_")) return ""; // bukan token sesi -> requireSession yang menolak
	const c = await clientInfo(req);
	const row = await loadBind(env, token);
	if (!row) return reject(env, token, null, c, "sesi dibuat sebelum pengaman perangkat aktif atau sudah dicabut", false);
	if (!c.dev || (await sha(c.dev)) !== row.dev_hash) return reject(env, token, row, c, "token dipakai dari browser/perangkat lain (kunci perangkat tidak cocok)", true);
	if (row.ua_hash && c.uaHash !== row.ua_hash) return reject(env, token, row, c, "jenis browser/perangkat berubah", true);
	const [lockCountry, lockNet, lockIp, idleH] = await Promise.all([
		getSys(env, "sys_sec_lock_country"),
		getSys(env, "sys_sec_lock_network"),
		getSys(env, "sys_sec_lock_ip"),
		getSys(env, "sys_session_idle_hours"),
	]);
	if (lockCountry === 1 && row.country && c.country && row.country !== c.country) return reject(env, token, row, c, `negara berubah (${row.country} → ${c.country})`, true);
	if (lockNet === 1 && row.asn && c.asn && row.asn !== c.asn) return reject(env, token, row, c, "jaringan internet berubah", true);
	if (lockIp === 1 && row.ip && c.ip && row.ip !== c.ip) return reject(env, token, row, c, "alamat IP berubah", true);
	const now = Date.now();
	if (idleH > 0 && row.seen_at && now - row.seen_at > idleH * 3600_000) return reject(env, token, row, c, `tidak dipakai lebih dari ${idleH} jam`, false);
	if (now - row.seen_at > TOUCH_MS || (c.ip && c.ip !== row.ip)) {
		row.seen_at = now;
		if (c.ip) row.ip = c.ip;
		const p = env.DB.prepare(`UPDATE session_bind SET seen_at = ?, ip = ? WHERE token = ?`).bind(now, row.ip, token).run().catch(() => undefined);
		if (bg) bg(p);
		else await p;
	}
	return "";
}

/** Perangkat terakhir tiap username (untuk Admin > Sesi Aktif). */
export async function lastDevices(env: Env): Promise<Map<string, { device: string; place: string; seenAt: string; devices: number }>> {
	await ensure(env);
	const rows = (await env.DB.prepare(
		`SELECT b.* , (SELECT COUNT(DISTINCT dev_hash) FROM session_bind x WHERE x.username = b.username) AS devices
		 FROM session_bind b WHERE b.seen_at = (SELECT MAX(seen_at) FROM session_bind y WHERE y.username = b.username)`,
	).all<BindRow & { devices: number }>()).results ?? [];
	const out = new Map<string, { device: string; place: string; seenAt: string; devices: number }>();
	for (const r of rows) {
		const d = new Date(Number(r.seen_at) + 7 * 3600_000);
		const p2 = (n: number) => String(n).padStart(2, "0");
		out.set(r.username.toLowerCase(), {
			device: uaLabel(r.ua),
			place: place(r),
			seenAt: `${d.getUTCFullYear()}-${p2(d.getUTCMonth() + 1)}-${p2(d.getUTCDate())} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}`,
			devices: Number(r.devices || 1),
		});
	}
	return out;
}

/** Harian: buang ikatan yang sesinya sudah tidak ada, dan perangkat yang setahun tidak dipakai. */
export async function pruneSessionBinds(env: Env): Promise<void> {
	try {
		await ensure(env);
		await env.DB.prepare(`DELETE FROM session_bind WHERE token NOT IN (SELECT token FROM sessions)`).run();
		await env.DB.prepare(`DELETE FROM known_device WHERE last_at < ?`).bind(Date.now() - 365 * 86400_000).run();
	} catch {
		/* dicoba lagi besok */
	}
}

/** Angka versi mayor Chrome dari string User-Agent ("...Chrome/159.0.0.0..." -> 159). 0 bila bukan Chrome / tak masuk akal. */
export function chromeMajorFromUa(ua: string): number {
	const m = String(ua || "").match(/Chrome\/(\d{2,4})\b/i);
	const v = m ? Number(m[1]) : 0;
	return v >= 100 && v <= 399 ? v : 0; // batas wajar: tolak versi lampau/janggal dari header yang dipalsukan
}

/** Versi mayor Chrome dari sesi login PANEL terakhir milik user (session_bind.ua). 0 bila tak ada / bukan Chrome.
 *  Dipakai "Ikuti versi Chrome browser otomatis": request panel ke admin memakai versi Chrome yang SAMA dengan
 *  browser yang user pakai login -> admin yang mengikat sesi ke User-Agent tidak menendang sesi. */
export async function latestPanelChromeVer(env: Env, username: string): Promise<number> {
	try {
		await ensure(env);
		const row = await env.DB.prepare(`SELECT ua FROM session_bind WHERE username = ? ORDER BY seen_at DESC LIMIT 1`)
			.bind(username)
			.first<{ ua: string }>();
		return row ? chromeMajorFromUa(String(row.ua || "")) : 0;
	} catch {
		return 0;
	}
}
