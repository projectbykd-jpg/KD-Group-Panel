// Kunci AGEN LAPTOP (Jalur Kedua lewat laptop kantor).
//
// KENAPA ADA: admin website tertentu mengikat sesi (PHPSESSID) ke IP tempat login. Worker keluar dari IP Cloudflare dan runner
// GitHub dari IP GitHub -> sesi ditendang (admin logout). Agen kecil di laptop kantor (IP sudah di-whitelist admin) mengambil
// job dari panel, menembak admin LANGSUNG dari laptop, lalu melaporkan hasil. Laptop hanya membuat koneksi KELUAR (tanpa buka
// port router, tanpa proxy berbayar).
//
// KEAMANAN: job agen menyerahkan PHPSESSID, jadi aksesnya setara runner GitHub ber-OIDC (lib/gh-oidc.ts) -- jalur OIDC itu
// TIDAK dilonggarkan. Sebagai gantinya tiap user punya kunci agen sendiri:
//  - 256 bit acak, ditampilkan SEKALI saat dibuat; database hanya menyimpan HASH SHA-256-nya.
//  - Satu kunci = satu akun: agen hanya bisa mengambil/melaporkan job milik akun itu (username diambil dari kunci, bukan
//    dari permintaan).
//  - Membuat kunci baru otomatis membatalkan kunci lama; "Cabut" menghapusnya. Akun nonaktif/terkunci/tanpa menu Auto Prediksi
//    ditolak walau kuncinya benar.
import { ensureAutoInputTables } from "./auto-input";
import { sha256Hex } from "./crypto";
import { tsNow, tsPlusMinutes } from "./time";
import { getTurso } from "./turso";

export const AGENT_KEY_PREFIX = "kda_";
/** kda_ + 32 byte base64url (43 karakter). Format dicek dulu supaya sampah tidak sampai ke database. */
const KEY_RE = /^kda_[A-Za-z0-9_-]{43}$/;
/** Detak agen paling sering ditulis sekali per N detik (agen poll tiap beberapa detik; tiap poll menulis = boros). */
const TOUCH_EVERY_SEC = 45;

export interface AgentInfo {
	username: string;
	createdAt: string;
	seenAt: string;
	seenIp: string;
	ver: string;
	/** Diisi = agen dimatikan dari panel (waktu WIB) oleh stopBy. Kosong = boleh jalan. */
	stopAt: string;
	stopBy: string;
}

function randomKey(): string {
	const b = crypto.getRandomValues(new Uint8Array(32));
	let bin = "";
	for (const x of b) bin += String.fromCharCode(x);
	return AGENT_KEY_PREFIX + btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export const isAgentKeyFormat = (key: string): boolean => KEY_RE.test(String(key ?? "").trim());

const rowToInfo = (r: Record<string, unknown>): AgentInfo => ({
	username: String(r.username ?? ""),
	createdAt: String(r.created_at ?? ""),
	seenAt: String(r.seen_at ?? ""),
	seenIp: String(r.seen_ip ?? ""),
	ver: String(r.agent_ver ?? ""),
	stopAt: String(r.stop_at ?? ""),
	stopBy: String(r.stop_by ?? ""),
});

/** Buat kunci baru untuk akun ini (kunci lama langsung tidak berlaku). Kunci asli HANYA dikembalikan di sini. */
export async function createAgentKey(env: Env, username: string): Promise<string> {
	await ensureAutoInputTables(env);
	const key = randomKey();
	const hash = await sha256Hex(key);
	await getTurso(env)
		.prepare(
			`INSERT INTO auto_input_agent (username, key_hash, created_at, seen_at, seen_ip, agent_ver) VALUES (?, ?, ?, '', '', '')
			 ON CONFLICT(username) DO UPDATE SET key_hash = excluded.key_hash, created_at = excluded.created_at, seen_at = '', seen_ip = '', agent_ver = ''`,
		)
		.bind(username, hash, tsNow())
		.run();
	return key;
}

export async function revokeAgentKey(env: Env, username: string): Promise<void> {
	await ensureAutoInputTables(env);
	await getTurso(env).prepare(`DELETE FROM auto_input_agent WHERE username = ?`).bind(username).run();
}

export async function getAgentInfo(env: Env, username: string): Promise<AgentInfo | null> {
	await ensureAutoInputTables(env);
	const r = await getTurso(env).prepare(`SELECT * FROM auto_input_agent WHERE username = ?`).bind(username).first<Record<string, unknown>>();
	return r ? rowToInfo(r) : null;
}

/** Kunci -> pemiliknya. null = format salah / tidak dikenal / sudah dicabut. */
export async function agentByKey(env: Env, key: string): Promise<AgentInfo | null> {
	const k = String(key ?? "").trim();
	if (!isAgentKeyFormat(k)) return null;
	await ensureAutoInputTables(env);
	const r = await getTurso(env).prepare(`SELECT * FROM auto_input_agent WHERE key_hash = ?`).bind(await sha256Hex(k)).first<Record<string, unknown>>();
	return r ? rowToInfo(r) : null;
}

/** Catat detak agen (throttle TOUCH_EVERY_SEC; IP/versi berubah = langsung ditulis). Gagal = diam (tidak boleh menggagalkan job). */
export async function touchAgent(env: Env, info: AgentInfo, ip: string, ver: string): Promise<void> {
	const ipc = String(ip ?? "").trim().slice(0, 64);
	const vc = String(ver ?? "").trim().slice(0, 40);
	const fresh = info.seenAt && info.seenAt >= tsPlusMinutes(-TOUCH_EVERY_SEC / 60);
	if (fresh && info.seenIp === ipc && info.ver === vc) return;
	try {
		await getTurso(env)
			.prepare(`UPDATE auto_input_agent SET seen_at = ?, seen_ip = ?, agent_ver = ? WHERE username = ?`)
			.bind(tsNow(), ipc, vc, info.username)
			.run();
	} catch {
		/* detak hanya informasi */
	}
}

/** Detik sejak detak terakhir ("yyyy-MM-dd HH:mm:ss" WIB). -1 = belum pernah. */
export function agentAgeSec(seenAt: string, nowMs = Date.now()): number {
	if (!seenAt) return -1;
	const t = Date.parse(seenAt.replace(" ", "T") + "+07:00");
	return Number.isFinite(t) ? Math.max(0, Math.round((nowMs - t) / 1000)) : -1;
}

/**
 * Matikan (by = nama yang mematikan) / izinkan nyala lagi (by = "") agen akun ini. Membuat ulang kunci TIDAK menghapus tanda ini:
 * agen yang dimatikan admin tidak bisa dihidupkan diam-diam dengan kunci baru. false = akun belum punya kunci agen.
 */
export async function setAgentStop(env: Env, username: string, by: string): Promise<boolean> {
	await ensureAutoInputTables(env);
	const r = await getTurso(env)
		.prepare(`UPDATE auto_input_agent SET stop_at = ?, stop_by = ? WHERE username = ?`)
		.bind(by ? tsNow() : "", String(by).slice(0, 64), username)
		.run();
	return (r.meta?.changes ?? 0) > 0;
}

/** Semua agen (untuk Admin): tanpa kunci/hash. */
export async function listAgents(env: Env): Promise<AgentInfo[]> {
	await ensureAutoInputTables(env);
	const r = await getTurso(env).prepare(`SELECT * FROM auto_input_agent ORDER BY username`).all<Record<string, unknown>>();
	return (r.results ?? []).map(rowToInfo);
}
