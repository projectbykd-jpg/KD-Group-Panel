// KD Chat: pesan pribadi & grup antar akun (tab Chat di gelembung KD). Teks di DB 2 (Turso panel), byte foto/video di Durable Object
// MediaVault, kiriman real-time lewat lib/hub.ts. Identitas memakai users.id (bukan username): aman saat akun di-rename atau dibuat ulang.
// Aturan pemilik: semua akun boleh chat & membuat grup; HANYA ADMIN yang bisa menghapus pesan/percakapan; ADMIN bisa melihat semuanya
// (pengguna diberi tahu di layar chat). ADMIN yang bukan anggota hanya membaca.
import { requireSession, type Session } from "./auth";
import { photoIcon } from "./photo";
import { logActivity } from "../lib/activity";
import { onlineUsers, pushUsers } from "../lib/hub";
import { MEDIA_CHUNK, MEDIA_TYPES } from "../lib/media-vault";
import { getSys } from "../lib/settings";
import { sharedOnce } from "../lib/shared-once";
import { getTurso, tursoGeneration } from "../lib/turso";
import { notifyUsers, type Bg } from "../lib/webpush";

async function ensureOnce(env: Env): Promise<void> {
	const db = getTurso(env);
	await db.batch([
		db.prepare(`CREATE TABLE IF NOT EXISTS chat_conv (
			id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', ukey TEXT NOT NULL UNIQUE, created_by INTEGER NOT NULL,
			created_at INTEGER NOT NULL, last_id INTEGER NOT NULL DEFAULT 0, last_at INTEGER NOT NULL DEFAULT 0, last_by INTEGER NOT NULL DEFAULT 0, last_text TEXT NOT NULL DEFAULT ''
		)`),
		db.prepare(`CREATE TABLE IF NOT EXISTS chat_member (
			conv_id INTEGER NOT NULL, uid INTEGER NOT NULL, owner INTEGER NOT NULL DEFAULT 0, joined_at INTEGER NOT NULL, last_read INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (conv_id, uid)
		)`),
		db.prepare(`CREATE INDEX IF NOT EXISTS chat_member_uid ON chat_member (uid)`),
		db.prepare(`CREATE TABLE IF NOT EXISTS chat_msg (
			id INTEGER PRIMARY KEY AUTOINCREMENT, conv_id INTEGER NOT NULL, by_id INTEGER NOT NULL, by_name TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'msg',
			text TEXT NOT NULL DEFAULT '', media TEXT NOT NULL DEFAULT '', reply_to INTEGER NOT NULL DEFAULT 0, deleted INTEGER NOT NULL DEFAULT 0, cid TEXT NOT NULL
		)`),
		db.prepare(`CREATE INDEX IF NOT EXISTS chat_msg_conv ON chat_msg (conv_id, id)`),
		db.prepare(`CREATE INDEX IF NOT EXISTS chat_msg_by ON chat_msg (by_id, at)`),
		db.prepare(`CREATE UNIQUE INDEX IF NOT EXISTS chat_msg_cid ON chat_msg (by_id, cid)`),
		db.prepare(`CREATE TABLE IF NOT EXISTS chat_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)`),
	] as never);
}
const ensure = sharedOnce((env) => ensureOnce(env), 8000, tursoGeneration);
/** Hanya untuk test. */
export function resetChatFlag(): void {
	ensure.reset();
	signKey = null;
}

const PAGE = 40;
const num = (v: unknown) => Math.max(0, Math.floor(Number(v)) || 0);
const fail = (message: string) => ({ success: false as const, message });
type Conv = { id: number; kind: string; name: string; last_id: number; last_at: number; last_by: number; last_text: string; created_by: number };
type Member = { conv_id: number; uid: number; owner: number; last_read: number };
type Media = { id: string; mime: string; size: number; w: number; h: number; dur: number; thumb: boolean };
type MsgRow = { id: number; conv_id: number; by_id: number; by_name: string; at: number; kind: string; text: string; media: string; deleted: number; cid: string; reply_to: number; r_name?: string; r_text?: string; r_media?: string; r_del?: number };

// ---- URL foto/video: <img>/<video> tidak bisa mengirim token sesi, jadi URL-nya ditandatangani dan kedaluwarsa (24-48 jam). ----
let signKey: { gen: number; key: CryptoKey } | null = null;
async function hmac(env: Env, text: string): Promise<string> {
	if (signKey?.gen !== tursoGeneration()) {
		const db = getTurso(env);
		const fresh = [...crypto.getRandomValues(new Uint8Array(32))].map((x) => x.toString(16).padStart(2, "0")).join("");
		await db.prepare(`INSERT OR IGNORE INTO chat_kv (k, v) VALUES ('media_key', ?)`).bind(fresh).run();
		const row = await db.prepare(`SELECT v FROM chat_kv WHERE k = 'media_key'`).first<{ v: string }>();
		signKey = { gen: tursoGeneration(), key: await crypto.subtle.importKey("raw", new TextEncoder().encode(String(row!.v)), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]) };
	}
	const d = new Uint8Array(await crypto.subtle.sign("HMAC", signKey!.key, new TextEncoder().encode(text)));
	return [...d.subarray(0, 16)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function mediaUrl(env: Env, id: string): Promise<string> {
	const exp = (Math.floor(Date.now() / 86400e3) + 2) * 86400; // tetap sama sepanjang hari supaya cache browser terpakai
	return `/chat/m?id=${id}&e=${exp}&s=${await hmac(env, `get:${id}:${exp}`)}`;
}
function safeEq(a: string, b: string): boolean {
	let d = a.length ^ b.length;
	for (let i = 0; i < b.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
	return d === 0;
}
const vault = (env: Env, path: string, init?: RequestInit) => env.MEDIA.get(env.MEDIA.idFromName("main")).fetch("https://vault" + path, init);
const dropMedia = (env: Env, b: object) => vault(env, "/drop", { method: "POST", body: JSON.stringify(b), signal: AbortSignal.timeout(15000) });

/** /chat/m (lihat/unduh) dan /chat/up (unggah potongan). */
export async function chatMediaRequest(request: Request, env: Env): Promise<Response> {
	const u = new URL(request.url), q = u.searchParams;
	const id = q.get("id") ?? "", e = q.get("e") ?? "", sig = q.get("s") ?? "";
	if (!env.MEDIA || !/^[0-9a-f]{32}$/.test(id) || !/^\d{10}$/.test(e)) return new Response("Tidak ditemukan.", { status: 404 });
	const up = u.pathname === "/chat/up" && request.method === "PUT";
	if (!up && !(u.pathname === "/chat/m" && request.method === "GET")) return new Response("Tidak ditemukan.", { status: 404 });
	if (Number(e) * 1000 < Date.now() || !safeEq(sig, await hmac(env, `${up ? "up" : "get"}:${id}:${e}`))) return new Response("Tautan kedaluwarsa. Muat ulang panel.", { status: 403 });
	if (up) {
		const len = Number(request.headers.get("content-length"));
		if (!(len > 0 && len <= MEDIA_CHUNK)) return new Response("Ukuran potongan tidak valid.", { status: 413 });
		return vault(env, `/chunk?id=${id}&i=${encodeURIComponent(q.get("i") ?? "")}`, { method: "PUT", body: request.body, headers: { "content-length": String(len) } });
	}
	const range = request.headers.get("range");
	return vault(env, `/get?id=${id}&t=${q.get("t") === "1" ? 1 : 0}&dl=${q.get("dl") === "1" ? 1 : 0}`, range ? { headers: { range } } : undefined);
}

// ---- Sesi & izin ----
async function open(env: Env, token: string): Promise<Session & { uid: number; admin: boolean }> {
	const s = await requireSession(env, token, { ignoreMaintenance: true, allowBot: true });
	if ((await getSys(env, "sys_chat_enabled")) !== 1) throw new Error("KD Chat sedang dimatikan admin.");
	await ensure(env);
	return Object.assign(s, { uid: s.profile.id, admin: s.profile.role === "ADMIN" });
}
const membersOf = async (env: Env, ids: number[]) =>
	((await getTurso(env).prepare(`SELECT conv_id, uid, owner, last_read FROM chat_member WHERE conv_id IN (SELECT value FROM json_each(?)) ORDER BY joined_at, uid`).bind(JSON.stringify(ids)).all<Member>()).results ?? [])
		.map((m) => ({ conv_id: Number(m.conv_id), uid: Number(m.uid), owner: Number(m.owner), last_read: Number(m.last_read) }));
/** Percakapan + anggotanya bila akun ini boleh melihatnya (anggota, atau ADMIN). Selain itu galat yang sama dengan "tidak ada". */
async function access(env: Env, s: { uid: number; admin: boolean }, convId: unknown) {
	const c = await getTurso(env).prepare(`SELECT * FROM chat_conv WHERE id = ?`).bind(num(convId)).first<Conv>();
	const members = c ? await membersOf(env, [Number(c.id)]) : [];
	const me = members.find((m) => m.uid === s.uid);
	if (!c || (!me && !s.admin)) throw new Error("Percakapan tidak ditemukan.");
	return { c: { ...c, id: Number(c.id), last_id: Number(c.last_id) }, members, me, uids: members.map((m) => m.uid) };
}
type Person = { id: number; name: string; role: string; active: boolean };
async function people(env: Env): Promise<Person[]> {
	const r = await env.DB.prepare(`SELECT id, username, role, status FROM users ORDER BY username_lc`).all<{ id: number; username: string; role: string; status: string }>();
	return (r.results ?? []).map((u) => ({ id: Number(u.id), name: String(u.username), role: String(u.role), active: u.status === "AKTIF" }));
}

async function toMsg(env: Env, r: MsgRow) {
	const del = !!Number(r.deleted);
	const m = !del && r.media ? (JSON.parse(String(r.media)) as Media) : null;
	return {
		id: Number(r.id), conv: Number(r.conv_id), by: Number(r.by_id), name: String(r.by_name), at: Number(r.at), sys: r.kind === "sys", del, cid: String(r.cid), text: del ? "" : String(r.text),
		media: m ? { ...m, url: await mediaUrl(env, m.id) } : null,
		reply: Number(r.reply_to) ? { id: Number(r.reply_to), name: String(r.r_name ?? ""), text: r.r_name == null || Number(r.r_del) ? "Pesan dihapus" : String(r.r_text || (r.r_media ? "📎 Foto/Video" : "")).slice(0, 120) } : null,
	};
}
const MSG_SQL = `SELECT m.*, r.by_name AS r_name, r.text AS r_text, r.media AS r_media, r.deleted AS r_del FROM chat_msg m LEFT JOIN chat_msg r ON r.id = m.reply_to AND r.conv_id = m.conv_id`;

/** Simpan pesan + perbarui ringkasan percakapan, lalu kirim real-time ke anggota. */
async function post(env: Env, by: { uid: number; username: string }, conv: number, uids: number[], p: { text: string; media?: Media; reply?: number; cid?: string; sys?: boolean }) {
	const db = getTurso(env), now = Date.now(), cid = p.cid ?? crypto.randomUUID();
	await db.prepare(`INSERT OR IGNORE INTO chat_msg (conv_id, by_id, by_name, at, kind, text, media, reply_to, cid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
		.bind(conv, by.uid, by.username, now, p.sys ? "sys" : "msg", p.text, p.media ? JSON.stringify(p.media) : "", p.reply ?? 0, cid).run();
	const row = (await db.prepare(`${MSG_SQL} WHERE m.by_id = ? AND m.cid = ?`).bind(by.uid, cid).first<MsgRow>())!;
	const label = p.text || (p.media ? (p.media.mime.startsWith("video/") ? "🎬 Video" : "📷 Foto") : "");
	await db.batch([
		db.prepare(`UPDATE chat_conv SET last_id = ?, last_at = ?, last_by = ?, last_text = ? WHERE id = ? AND last_id < ?`).bind(Number(row.id), now, p.sys ? 0 : by.uid, label.slice(0, 120), conv, Number(row.id)),
		db.prepare(`UPDATE chat_member SET last_read = MAX(last_read, ?) WHERE conv_id = ? AND uid = ?`).bind(Number(row.id), conv, by.uid),
	] as never);
	const m = await toMsg(env, row);
	await pushUsers(env, uids, { t: "msg", m });
	return m;
}

// ---- Daftar & isi ----
export async function chatList(env: Env, token: string, all: unknown) {
	const s0 = await requireSession(env, token, { ignoreMaintenance: true, allowBot: true });
	if ((await getSys(env, "sys_chat_enabled")) !== 1) return { success: true, enabled: false };
	await ensure(env);
	const uid = s0.profile.id, admin = s0.profile.role === "ADMIN", db = getTurso(env);
	const every = admin && all === true;
	const q = every
		? db.prepare(`SELECT c.*, (SELECT COUNT(*) FROM chat_member x WHERE x.conv_id = c.id AND x.uid = ?) AS mine, 0 AS unread FROM chat_conv c WHERE c.last_id > 0 ORDER BY c.last_at DESC LIMIT 300`)
		: db.prepare(`SELECT c.*, 1 AS mine, (SELECT COUNT(*) FROM chat_msg x WHERE x.conv_id = c.id AND x.id > m.last_read AND x.by_id <> m.uid AND x.deleted = 0 AND x.kind = 'msg') AS unread
				FROM chat_member m JOIN chat_conv c ON c.id = m.conv_id WHERE m.uid = ? ORDER BY c.last_at DESC, c.id DESC LIMIT 300`);
	const [convs, users, online] = await Promise.all([q.bind(uid).all<Conv & { unread: number; mine: number }>(), people(env), onlineUsers(env)]);
	const rows = convs.results ?? [];
	const mem = rows.length ? await membersOf(env, rows.map((c) => Number(c.id))) : [];
	const by = new Map<number, Member[]>();
	for (const m of mem) by.set(m.conv_id, [...(by.get(m.conv_id) ?? []), m]);
	const lim = await Promise.all((["sys_chat_max_len", "sys_chat_image_mb", "sys_chat_video_mb", "sys_chat_group_max"] as const).map((k) => getSys(env, k)));
	return {
		success: true, enabled: true, me: uid, admin, users, online,
		limits: { len: lim[0], imageMb: lim[1], videoMb: lim[2], group: lim[3] },
		convs: rows.map((c) => ({
			id: Number(c.id), group: c.kind === "group", name: String(c.name), mine: !!Number(c.mine), unread: Number(c.unread) || 0,
			last: { id: Number(c.last_id), at: Number(c.last_at), by: Number(c.last_by), text: String(c.last_text) },
			members: (by.get(Number(c.id)) ?? []).map((m) => ({ id: m.uid, owner: !!m.owner, read: m.last_read })),
		})),
	};
}

export async function chatMessages(env: Env, token: string, conv: unknown, before: unknown) {
	const s = await open(env, token);
	const { c } = await access(env, s, conv);
	const top = num(before) || Number.MAX_SAFE_INTEGER;
	const rows = (await getTurso(env).prepare(`${MSG_SQL} WHERE m.conv_id = ? AND m.id < ? ORDER BY m.id DESC LIMIT ${PAGE + 1}`).bind(c.id, top).all<MsgRow>()).results ?? [];
	return { success: true, conv: c.id, more: rows.length > PAGE, items: await Promise.all(rows.slice(0, PAGE).reverse().map((r) => toMsg(env, r))) };
}

export async function chatRead(env: Env, token: string, conv: unknown, upTo: unknown) {
	const s = await open(env, token);
	const { c, me, uids } = await access(env, s, conv);
	const id = Math.min(num(upTo), c.last_id);
	if (!me || id <= me.last_read) return { success: true };
	await getTurso(env).prepare(`UPDATE chat_member SET last_read = MAX(last_read, ?) WHERE conv_id = ? AND uid = ?`).bind(id, c.id, s.uid).run();
	await pushUsers(env, uids, { t: "read", c: c.id, u: s.uid, id });
	return { success: true };
}

// ---- Kirim ----
export async function chatSend(env: Env, token: string, conv: unknown, body: unknown, bg: Bg = () => {}) {
	const s = await open(env, token);
	const b = (body ?? {}) as { text?: unknown; cid?: unknown; reply?: unknown; media?: { id?: unknown; w?: unknown; h?: unknown; dur?: unknown } };
	const { c, me, uids } = await access(env, s, conv);
	if (!me) return fail("Anda bukan anggota percakapan ini (admin hanya bisa melihat & menghapus).");
	const db = getTurso(env), cid = String(b.cid ?? "");
	if (!/^[\w-]{8,40}$/.test(cid)) return fail("Pesan tidak valid. Muat ulang panel.");
	// Kirim ulang setelah jaringan putus: pesan yang sama tidak tersimpan dua kali.
	const dup = await db.prepare(`${MSG_SQL} WHERE m.by_id = ? AND m.cid = ?`).bind(s.uid, cid).first<MsgRow>();
	if (dup) return { success: true, m: await toMsg(env, dup) };
	const text = String(b.text ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").trim();
	const max = await getSys(env, "sys_chat_max_len");
	if (text.length > max) return fail(`Pesan terlalu panjang (${text.length} huruf, maksimal ${max}).`);
	if (!text && !b.media) return fail("Pesan masih kosong.");
	if (c.kind === "dm") {
		const other = (await people(env)).find((u) => u.id === uids.find((x) => x !== s.uid));
		if (!other?.active) return fail("Akun ini sudah tidak aktif, pesan tidak bisa dikirim.");
	}
	const n = await db.prepare(`SELECT COUNT(*) AS n FROM chat_msg WHERE by_id = ? AND at > ?`).bind(s.uid, Date.now() - 60000).first<{ n: number }>();
	if (Number(n?.n) >= (await getSys(env, "sys_chat_per_min"))) return fail("Terlalu banyak pesan dalam satu menit. Tunggu sebentar lalu coba lagi.");
	let media: Media | undefined;
	if (b.media) {
		const id = String(b.media.id ?? "");
		if (!/^[0-9a-f]{32}$/.test(id)) return fail("Foto/video tidak valid.");
		const f = (await (await vault(env, `/finish?id=${id}&conv=${c.id}`, { method: "POST" })).json()) as { ok: boolean; mime: string; size: number; thumb: boolean };
		if (!f.ok) return fail("Unggahan foto/video belum lengkap. Kirim ulang.");
		media = { id, mime: f.mime, size: f.size, thumb: f.thumb, w: Math.min(20000, num(b.media.w)), h: Math.min(20000, num(b.media.h)), dur: Math.min(86400, num(b.media.dur)) };
	}
	const m = await post(env, s, c.id, uids, { text, media, reply: num(b.reply), cid });
	bg(photoIcon(env, s.uid).then((icon) => notifyUsers(env, uids, s.uid, { icon, title: c.kind === "group" ? `${s.username} · ${c.name}` : s.username, body: text || (media?.mime.startsWith("video/") ? "🎬 Video" : "📷 Foto"), tag: "c" + c.id, open: "c" + c.id })));
	return { success: true, m };
}

export async function chatUploadStart(env: Env, token: string, conv: unknown, mime: unknown, size: unknown) {
	const s = await open(env, token);
	const { c, me } = await access(env, s, conv);
	if (!me) return fail("Anda bukan anggota percakapan ini.");
	if (!env.MEDIA) return fail("Penyimpanan foto/video belum aktif.");
	const type = String(mime ?? ""), bytes = num(size);
	if (!MEDIA_TYPES[type]) return fail("Jenis file tidak didukung. Kirim foto (JPG, PNG, WEBP, GIF) atau video (MP4, MOV, WEBM).");
	const video = type.startsWith("video/"), mb = await getSys(env, video ? "sys_chat_video_mb" : "sys_chat_image_mb");
	if (!bytes || bytes > mb * 1048576) return fail(`${video ? "Video" : "Foto"} terlalu besar (maksimal ${mb} MB).`);
	const id = crypto.randomUUID().replace(/-/g, "");
	await vault(env, "/start", { method: "POST", body: JSON.stringify({ id, conv: c.id, mime: type, size: bytes, cap: (await getSys(env, "sys_chat_storage_mb")) * 1048576 }) });
	const exp = Math.floor(Date.now() / 1000) + 3 * 3600;
	return { success: true, id, chunk: MEDIA_CHUNK, url: `/chat/up?id=${id}&e=${exp}&s=${await hmac(env, `up:${id}:${exp}`)}` };
}

// ---- Percakapan baru & grup ----
export async function chatOpenDm(env: Env, token: string, user: unknown) {
	const s = await open(env, token);
	const other = (await people(env)).find((u) => u.id === num(user));
	if (!other || other.id === s.uid || !other.active) return fail("Akun tidak ditemukan atau tidak aktif.");
	const db = getTurso(env), key = `dm:${Math.min(s.uid, other.id)}:${Math.max(s.uid, other.id)}`, now = Date.now();
	await db.prepare(`INSERT OR IGNORE INTO chat_conv (kind, ukey, created_by, created_at) VALUES ('dm', ?, ?, ?)`).bind(key, s.uid, now).run();
	const id = Number((await db.prepare(`SELECT id FROM chat_conv WHERE ukey = ?`).bind(key).first<{ id: number }>())!.id);
	await db.batch([s.uid, other.id].map((u) => db.prepare(`INSERT OR IGNORE INTO chat_member (conv_id, uid, joined_at) VALUES (?, ?, ?)`).bind(id, u, now)) as never);
	return { success: true, id };
}

const groupName = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
async function pick(env: Env, ids: unknown, skip: number[]): Promise<Person[]> {
	const want = new Set((Array.isArray(ids) ? ids : []).slice(0, 500).map(num));
	return (await people(env)).filter((u) => u.active && want.has(u.id) && !skip.includes(u.id));
}

export async function chatCreateGroup(env: Env, token: string, name: unknown, users: unknown) {
	const s = await open(env, token);
	const nm = groupName(name), add = await pick(env, users, [s.uid]), max = await getSys(env, "sys_chat_group_max");
	if (!nm) return fail("Nama grup wajib diisi.");
	if (!add.length) return fail("Pilih minimal satu anggota.");
	if (add.length + 1 > max) return fail(`Anggota grup maksimal ${max} orang.`);
	const db = getTurso(env), key = "g:" + crypto.randomUUID(), now = Date.now();
	await db.prepare(`INSERT INTO chat_conv (kind, name, ukey, created_by, created_at) VALUES ('group', ?, ?, ?, ?)`).bind(nm, key, s.uid, now).run();
	const id = Number((await db.prepare(`SELECT id FROM chat_conv WHERE ukey = ?`).bind(key).first<{ id: number }>())!.id);
	const uids = [s.uid, ...add.map((u) => u.id)];
	await db.batch(uids.map((u) => db.prepare(`INSERT INTO chat_member (conv_id, uid, owner, joined_at) VALUES (?, ?, ?, ?)`).bind(id, u, u === s.uid ? 1 : 0, now)) as never);
	await post(env, s, id, uids, { text: `${s.username} membuat grup "${nm}"`, sys: true });
	await pushUsers(env, uids, { t: "conv" });
	await logActivity(env, s.username, "CHAT", `Buat grup "${nm}" (${uids.length} anggota)`, "BERHASIL");
	return { success: true, id };
}

/** op: rename | add | remove | leave. Ganti nama/anggota: pembuat grup atau ADMIN. Keluar: diri sendiri. */
export async function chatGroupUpdate(env: Env, token: string, conv: unknown, op: unknown, value: unknown) {
	const s = await open(env, token);
	const { c, members, me, uids } = await access(env, s, conv);
	if (c.kind !== "group") return fail("Ini bukan grup.");
	const db = getTurso(env);
	let note = "", after = uids;
	if (op === "leave") {
		if (!me) return fail("Anda bukan anggota grup ini.");
		after = uids.filter((u) => u !== s.uid);
		const heir = me.owner ? members.find((m) => m.uid !== s.uid) : undefined;
		await db.batch([
			db.prepare(`DELETE FROM chat_member WHERE conv_id = ? AND uid = ?`).bind(c.id, s.uid),
			...(heir ? [db.prepare(`UPDATE chat_member SET owner = 1 WHERE conv_id = ? AND uid = ?`).bind(c.id, heir.uid)] : []),
		] as never);
		note = `${s.username} keluar dari grup`;
	} else {
		if (!me?.owner && !s.admin) return fail("Hanya pembuat grup atau admin yang bisa mengubah grup.");
		if (op === "rename") {
			const nm = groupName(value);
			if (!nm) return fail("Nama grup wajib diisi.");
			await db.prepare(`UPDATE chat_conv SET name = ? WHERE id = ?`).bind(nm, c.id).run();
			note = `${s.username} mengganti nama grup menjadi "${nm}"`;
		} else if (op === "add") {
			const add = await pick(env, value, uids), max = await getSys(env, "sys_chat_group_max");
			if (!add.length) return fail("Pilih anggota yang akan ditambahkan.");
			if (uids.length + add.length > max) return fail(`Anggota grup maksimal ${max} orang.`);
			// Pesan lama bisa dibaca anggota baru, tapi tidak dihitung sebagai "belum dibaca".
			await db.batch(add.map((u) => db.prepare(`INSERT OR IGNORE INTO chat_member (conv_id, uid, joined_at, last_read) VALUES (?, ?, ?, ?)`).bind(c.id, u.id, Date.now(), c.last_id)) as never);
			after = [...uids, ...add.map((u) => u.id)];
			note = `${s.username} menambahkan ${add.map((u) => u.name).join(", ")}`;
		} else if (op === "remove") {
			const t = members.find((m) => m.uid === num(value));
			if (!t || t.uid === s.uid) return fail("Anggota tidak ditemukan.");
			if (t.owner) return fail("Pembuat grup tidak bisa dikeluarkan.");
			await db.prepare(`DELETE FROM chat_member WHERE conv_id = ? AND uid = ?`).bind(c.id, t.uid).run();
			after = uids.filter((u) => u !== t.uid);
			note = `${s.username} mengeluarkan ${(await people(env)).find((u) => u.id === t.uid)?.name ?? "anggota"}`;
		} else return fail("Aksi tidak dikenal.");
	}
	await post(env, s, c.id, after, { text: note, sys: true });
	await pushUsers(env, [...new Set([...uids, ...after])], { t: "conv" });
	return { success: true };
}

// ---- Hapus: hanya ADMIN ----
export async function chatDeleteMessage(env: Env, token: string, id: unknown) {
	const s = await requireSession(env, token, { admin: true });
	await ensure(env);
	const db = getTurso(env);
	const m = await db.prepare(`SELECT id, conv_id, by_name, media, deleted, kind FROM chat_msg WHERE id = ?`).bind(num(id)).first<MsgRow>();
	if (!m || Number(m.deleted) || m.kind === "sys") return fail("Pesan sudah tidak ada.");
	const conv = Number(m.conv_id);
	if (m.media) await dropMedia(env, { id: (JSON.parse(String(m.media)) as Media).id });
	await db.batch([
		db.prepare(`UPDATE chat_msg SET deleted = 1, text = '', media = '' WHERE id = ?`).bind(Number(m.id)),
		db.prepare(`UPDATE chat_conv SET last_text = 'Pesan dihapus admin' WHERE id = ? AND last_id = ?`).bind(conv, Number(m.id)),
	] as never);
	await pushUsers(env, [...new Set([s.profile.id, ...(await membersOf(env, [conv])).map((x) => x.uid)])], { t: "del", c: conv, id: Number(m.id) });
	await logActivity(env, s.username, "CHAT", `Hapus pesan chat dari ${m.by_name}`, "BERHASIL");
	return { success: true, message: "Pesan dihapus untuk semua orang." };
}

export async function chatDeleteConv(env: Env, token: string, convId: unknown) {
	const s = await open(env, token);
	if (!s.admin) throw new Error("Akses ditolak. Hanya ADMIN yang diizinkan.");
	const { c, uids } = await access(env, s, convId);
	if (env.MEDIA) await dropMedia(env, { conv: c.id });
	const db = getTurso(env);
	await db.batch([`DELETE FROM chat_msg WHERE conv_id = ?`, `DELETE FROM chat_member WHERE conv_id = ?`, `DELETE FROM chat_conv WHERE id = ?`].map((q) => db.prepare(q).bind(c.id)) as never);
	await pushUsers(env, [...new Set([s.uid, ...uids])], { t: "gone", c: c.id });
	await logActivity(env, s.username, "CHAT", c.kind === "group" ? `Hapus grup "${c.name}"` : "Hapus percakapan pribadi", "BERHASIL");
	return { success: true, message: "Percakapan dihapus untuk semua orang." };
}

/** Harian: buang pesan & foto/video yang melewati masa simpan. */
export async function chatPrune(env: Env): Promise<void> {
	await ensure(env);
	const days = await getSys(env, "sys_chat_keep_days");
	await getTurso(env).prepare(`DELETE FROM chat_msg WHERE at < ?`).bind(Date.now() - days * 86400e3).run();
	if (env.MEDIA) await dropMedia(env, { before: Date.now() - Math.min(days, await getSys(env, "sys_chat_media_days")) * 86400e3 });
}
