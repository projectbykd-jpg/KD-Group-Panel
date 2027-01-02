// KD Chat: pesan pribadi & grup antar akun (tab Chat di gelembung KD). Teks di DB 2 (Turso panel), byte foto/video di Durable Object
// MediaVault, kiriman real-time lewat lib/hub.ts. Identitas memakai users.id (bukan username): aman saat akun di-rename atau dibuat ulang.
// Aturan pemilik: semua akun boleh chat & membuat grup; HANYA ADMIN yang bisa menghapus pesan/percakapan; ADMIN bisa melihat semuanya
// (pengguna diberi tahu di layar chat). ADMIN yang bukan anggota hanya membaca.
import { requireSession, type Session } from "./auth";
import { photoIcon } from "./photo";
import { CHAT_AUDIT, logActivity } from "../lib/activity";
import { onlineUsers, pushUsers, pushUsersMany } from "../lib/hub";
import { isDoc, MEDIA_CHUNK, MEDIA_TYPES, safeName } from "../lib/media-vault";
import { getSys } from "../lib/settings";
import { giphySearch, validGifId, validGifUrl, type GifItem } from "../lib/chat-gif";
import { giphyCfg, loadIntegrations } from "../lib/integrations";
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
		db.prepare(`CREATE TABLE IF NOT EXISTS chat_react (msg_id INTEGER NOT NULL, uid INTEGER NOT NULL, e TEXT NOT NULL, PRIMARY KEY (msg_id, uid))`),
		db.prepare(`CREATE TABLE IF NOT EXISTS chat_audit (uid INTEGER NOT NULL, conv_id INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (uid, conv_id))`),
		db.prepare(`CREATE TABLE IF NOT EXISTS chat_fwd (msg_id INTEGER PRIMARY KEY, name TEXT NOT NULL)`),
		db.prepare(`CREATE TABLE IF NOT EXISTS chat_pin (conv_id INTEGER PRIMARY KEY, msg_id INTEGER NOT NULL)`),
		db.prepare(`CREATE TABLE IF NOT EXISTS chat_edit (msg_id INTEGER PRIMARY KEY, at INTEGER NOT NULL)`),
		db.prepare(`CREATE TABLE IF NOT EXISTS chat_pref (conv_id INTEGER NOT NULL, uid INTEGER NOT NULL, mute INTEGER NOT NULL DEFAULT 0, top INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (conv_id, uid))`),
		// Koleksi "Stiker saya": file-nya di MediaVault (conv = 0, tidak kedaluwarsa), barisnya di sini (pemilik = uid).
		db.prepare(`CREATE TABLE IF NOT EXISTS chat_sticker (id INTEGER PRIMARY KEY AUTOINCREMENT, uid INTEGER NOT NULL, media_id TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL, w INTEGER NOT NULL, h INTEGER NOT NULL, at INTEGER NOT NULL)`),
		db.prepare(`CREATE INDEX IF NOT EXISTS chat_sticker_uid ON chat_sticker (uid, id)`),
	] as never);
}
const ensure = sharedOnce((env) => ensureOnce(env), 8000, tursoGeneration);
/** Hanya untuk test. */
export function resetChatFlag(): void {
	ensure.reset();
	signKey = null;
}

const PAGE = 40, JUMP = 400;
/** Reaksi yang boleh dipakai (sama dengan REACT di ui-src/Chat.html). */
export const REACTIONS = ["👍", "❤️", "😂", "🔥", "🎉", "👏", "😮", "😢", "🙏", "👎", "😡", "✅", "👀", "💯"];
const num = (v: unknown) => Math.max(0, Math.floor(Number(v)) || 0);
const fail = (message: string) => ({ success: false as const, message });
type Conv = { id: number; kind: string; name: string; last_id: number; last_at: number; last_by: number; last_text: string; created_by: number };
type Member = { conv_id: number; uid: number; owner: number; last_read: number };
/** gif = GIF GIPHY (id = '' karena file tidak disimpan di panel; src/prev = alamat CDN GIPHY tervalidasi). sticker = stiker (file di vault). */
type Media = { id: string; mime: string; size: number; w: number; h: number; dur: number; thumb: boolean; wave?: string; name?: string; gif?: 1; sticker?: 1; src?: string; prev?: string };
type MsgRow = { id: number; conv_id: number; by_id: number; by_name: string; at: number; kind: string; text: string; media: string; deleted: number; cid: string; reply_to: number; r_name?: string; r_text?: string; r_media?: string; r_del?: number; fwd?: string | null; re?: string | null; ed?: number | null };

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
	return vault(env, `/get?id=${id}&t=${q.get("t") === "1" ? 1 : 0}&dl=${q.get("dl") === "1" ? 1 : 0}&n=${encodeURIComponent((q.get("n") ?? "").slice(0, 200))}`, range ? { headers: { range } } : undefined);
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

/** Admin membuka percakapan yang BUKAN miliknya -> tercatat di Aktivitas (sekali per jeda). conv null = daftar "Semua percakapan". */
async function audit(env: Env, s: { uid: number; username: string }, conv: { id: number; kind: string; name: string } | null, uids: number[] = []): Promise<void> {
	const now = Date.now(), gap = (await getSys(env, "sys_chat_audit_min")) * 60_000;
	const r = await getTurso(env).prepare(`INSERT INTO chat_audit (uid, conv_id, at) VALUES (?, ?, ?) ON CONFLICT(uid, conv_id) DO UPDATE SET at = excluded.at WHERE chat_audit.at <= ?`).bind(s.uid, conv?.id ?? 0, now, now - gap).run();
	if (!r.meta.changes) return;
	const names = conv ? (await people(env)).filter((p) => uids.includes(p.id)).map((p) => p.name) : [];
	await logActivity(env, s.username, CHAT_AUDIT, !conv ? "Membuka daftar Semua percakapan" : conv.kind === "group" ? `Membaca grup "${conv.name}"` : `Membaca chat pribadi ${names.join(" ↔ ")}`, "INFO");
}

const mediaLabel = (mime = "", name = "", m?: { gif?: unknown; sticker?: unknown }) => (m?.gif ? "🎞️ GIF" : m?.sticker ? "🧩 Stiker" : mime.startsWith("video/") ? "🎬 Video" : mime.startsWith("audio/") ? "🎤 Pesan suara" : mime.startsWith("image/") ? "📷 Foto" : "📄 " + (name || "Dokumen"));
const labelOf = (json: unknown): string => { try { const m = JSON.parse(String(json)) as Media; return mediaLabel(String(m.mime), String(m.name ?? ""), m); } catch { return ""; } };
const msgLabel = (p: { text: string; media?: Media | null }) => p.text || (p.media ? mediaLabel(p.media.mime, p.media.name, p.media) : "");
const escRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Akun yang disebut "@Nama" di teks (nama persis, huruf besar/kecil bebas; nama terpanjang dicocokkan dulu). */
export function mentioned(text: string, people: { id: number; name: string }[]): number[] {
	if (!text.includes("@")) return [];
	let t = text;
	const out: number[] = [];
	for (const p of [...people].sort((a, b) => b.name.length - a.name.length)) {
		const re = new RegExp(`(^|[^\\p{L}\\p{N}_])@${escRe(p.name)}(?![\\p{L}\\p{N}_])`, "giu");
		if (re.test(t)) { out.push(p.id); t = t.replace(re, "$1"); }
	}
	return out;
}
const reacts = (v: unknown): [number, string][] => String(v ?? "").split(",").filter(Boolean).map((x) => { const i = x.indexOf(":"); return [Number(x.slice(0, i)), x.slice(i + 1)]; });

async function toMsg(env: Env, r: MsgRow) {
	const del = !!Number(r.deleted);
	const m = !del && r.media ? (JSON.parse(String(r.media)) as Media) : null;
	return {
		id: Number(r.id), conv: Number(r.conv_id), by: Number(r.by_id), name: String(r.by_name), at: Number(r.at), sys: r.kind === "sys", del, cid: String(r.cid), text: del ? "" : String(r.text),
		media: m ? (m.gif ? { ...m, url: validGifUrl(m.src), prev: validGifUrl(m.prev) || validGifUrl(m.src) } : { ...m, url: (await mediaUrl(env, m.id)) + (m.name ? "&n=" + encodeURIComponent(m.name) : "") }) : null,
		ed: del ? 0 : Number(r.ed) || 0,
		fwd: del ? "" : String(r.fwd ?? ""),
		re: del ? [] : reacts(r.re),
		reply: Number(r.reply_to) ? { id: Number(r.reply_to), name: String(r.r_name ?? ""), text: r.r_name == null || Number(r.r_del) ? "Pesan dihapus" : String(r.r_text || (r.r_media ? labelOf(r.r_media) : "")).slice(0, 120) } : null,
	};
}
const MSG_SQL = `SELECT m.*, r.by_name AS r_name, r.text AS r_text, r.media AS r_media, r.deleted AS r_del,
	(SELECT f.name FROM chat_fwd f WHERE f.msg_id = m.id) AS fwd, (SELECT group_concat(x.uid || ':' || x.e) FROM chat_react x WHERE x.msg_id = m.id) AS re,
	(SELECT e.at FROM chat_edit e WHERE e.msg_id = m.id) AS ed
	FROM chat_msg m LEFT JOIN chat_msg r ON r.id = m.reply_to AND r.conv_id = m.conv_id`;

type NewMsg = { text: string; media?: Media; reply?: number; cid?: string; sys?: boolean; fwd?: string };
/** Simpan beberapa pesan (urut) + perbarui ringkasan percakapan dalam SATU perjalanan ke database (satu transaksi),
 *  lalu kirim real-time ke anggota (daftar sesi dibaca sekali untuk semua pesan). */
async function postMany(env: Env, by: { uid: number; username: string }, conv: number, uids: number[], list: NewMsg[]) {
	const db = getTurso(env), now = Date.now();
	const items = list.map((p) => ({ ...p, cid: p.cid ?? crypto.randomUUID() }));
	const last = items[items.length - 1];
	const label = msgLabel(last);
	const lastId = `(SELECT id FROM chat_msg WHERE by_id = ? AND cid = ?)`;
	const stmts = [];
	for (const p of items) {
		stmts.push(db.prepare(`INSERT OR IGNORE INTO chat_msg (conv_id, by_id, by_name, at, kind, text, media, reply_to, cid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
			.bind(conv, by.uid, by.username, now, p.sys ? "sys" : "msg", p.text, p.media ? JSON.stringify(p.media) : "", p.reply ?? 0, p.cid));
		if (p.fwd) stmts.push(db.prepare(`INSERT OR IGNORE INTO chat_fwd (msg_id, name) SELECT id, ? FROM chat_msg WHERE by_id = ? AND cid = ?`).bind(p.fwd, by.uid, p.cid));
	}
	stmts.push(
		db.prepare(`UPDATE chat_conv SET last_id = ${lastId}, last_at = ?, last_by = ?, last_text = ? WHERE id = ? AND last_id < ${lastId}`)
			.bind(by.uid, last.cid, now, last.sys ? 0 : by.uid, label.slice(0, 120), conv, by.uid, last.cid),
		db.prepare(`UPDATE chat_member SET last_read = MAX(last_read, ${lastId}) WHERE conv_id = ? AND uid = ?`).bind(by.uid, last.cid, conv, by.uid),
		db.prepare(`${MSG_SQL} WHERE m.by_id = ? AND m.cid IN (SELECT value FROM json_each(?)) ORDER BY m.id`).bind(by.uid, JSON.stringify(items.map((p) => p.cid))),
	);
	const res = await db.batch<MsgRow>(stmts as never);
	const rows = res[res.length - 1].results ?? [];
	const ms = await Promise.all(rows.map((r) => toMsg(env, r)));
	await pushUsersMany(env, uids, ms.map((m) => ({ t: "msg", m })));
	return ms;
}
async function post(env: Env, by: { uid: number; username: string }, conv: number, uids: number[], p: NewMsg) {
	return (await postMany(env, by, conv, uids, [p]))[0];
}

type PinRow = { conv_id: number; id: number; by_name: string; text: string; media: string };
const toPin = (p: PinRow) => ({ id: Number(p.id), name: String(p.by_name), text: String(p.text || labelOf(p.media)).slice(0, 120) });

// ---- Daftar & isi ----
export async function chatList(env: Env, token: string, all: unknown) {
	const s0 = await requireSession(env, token, { ignoreMaintenance: true, allowBot: true });
	if ((await getSys(env, "sys_chat_enabled")) !== 1) return { success: true, enabled: false };
	await ensure(env);
	const uid = s0.profile.id, admin = s0.profile.role === "ADMIN", db = getTurso(env);
	const every = admin && all === true;
	if (every) await audit(env, { uid, username: s0.username }, null);
	const q = every
		? db.prepare(`SELECT c.*, (SELECT COUNT(*) FROM chat_member x WHERE x.conv_id = c.id AND x.uid = ?) AS mine, 0 AS unread FROM chat_conv c WHERE c.last_id > 0 ORDER BY c.last_at DESC LIMIT 300`)
		: db.prepare(`SELECT c.*, 1 AS mine, (SELECT COUNT(*) FROM chat_msg x WHERE x.conv_id = c.id AND x.id > m.last_read AND x.by_id <> m.uid AND x.deleted = 0 AND x.kind = 'msg') AS unread,
				(SELECT COUNT(*) FROM chat_msg x WHERE x.conv_id = c.id AND x.id > m.last_read AND x.by_id <> m.uid AND x.deleted = 0 AND x.kind = 'msg' AND instr(lower(x.text), ?) > 0) AS ment
				FROM chat_member m JOIN chat_conv c ON c.id = m.conv_id WHERE m.uid = ? ORDER BY c.last_at DESC, c.id DESC LIMIT 300`);
	const [convs, users, online] = await Promise.all([(every ? q.bind(uid) : q.bind("@" + s0.username.toLowerCase(), uid)).all<Conv & { unread: number; mine: number; ment?: number }>(), people(env), onlineUsers(env)]);
	const rows = convs.results ?? [];
	const mem = rows.length ? await membersOf(env, rows.map((c) => Number(c.id))) : [];
	const ids = JSON.stringify(rows.map((c) => Number(c.id)));
	const [pins, prefs] = rows.length ? await Promise.all([
		db.prepare(`SELECT p.conv_id, m.id, m.by_name, m.text, m.media FROM chat_pin p JOIN chat_msg m ON m.id = p.msg_id AND m.deleted = 0 WHERE p.conv_id IN (SELECT value FROM json_each(?))`).bind(ids).all<PinRow>(),
		db.prepare(`SELECT conv_id, mute, top FROM chat_pref WHERE uid = ?`).bind(uid).all<{ conv_id: number; mute: number; top: number }>(),
	]) : [{ results: [] }, { results: [] }];
	const pinOf = new Map((pins.results ?? []).map((p) => [Number(p.conv_id), toPin(p)])), prefOf = new Map((prefs.results ?? []).map((p) => [Number(p.conv_id), p]));
	const by = new Map<number, Member[]>();
	for (const m of mem) by.set(m.conv_id, [...(by.get(m.conv_id) ?? []), m]);
	const lim = await Promise.all((["sys_chat_max_len", "sys_chat_image_mb", "sys_chat_video_mb", "sys_chat_group_max", "sys_chat_voice_sec", "sys_chat_file_mb", "sys_chat_edit_hours", "sys_chat_sticker_max", "sys_chat_sticker_kb"] as const).map((k) => getSys(env, k)));
	return {
		success: true, enabled: true, me: uid, admin, users, online,
		limits: { len: lim[0], imageMb: lim[1], videoMb: lim[2], group: lim[3], voice: lim[4], fileMb: lim[5], editHours: lim[6], stickerMax: lim[7], stickerKb: lim[8], gif: await gifReady(env) },
		convs: rows.map((c) => ({
			id: Number(c.id), group: c.kind === "group", name: String(c.name), mine: !!Number(c.mine), unread: Number(c.unread) || 0, ment: Number(c.ment) || 0,
			pin: pinOf.get(Number(c.id)) ?? null, mute: !!Number(prefOf.get(Number(c.id))?.mute), top: !!Number(prefOf.get(Number(c.id))?.top),
			last: { id: Number(c.last_id), at: Number(c.last_at), by: Number(c.last_by), text: String(c.last_text) },
			members: (by.get(Number(c.id)) ?? []).map((m) => ({ id: m.uid, owner: !!m.owner, read: m.last_read })),
		})),
	};
}

/** Satu halaman sebelum `before`. Dengan `from` (lompat ke pesan lama): semua pesan dari sana sampai `before`, maksimal JUMP sekali ambil. */
export async function chatMessages(env: Env, token: string, conv: unknown, before: unknown, from?: unknown) {
	const s = await open(env, token);
	const { c, me, uids } = await access(env, s, conv);
	if (!me) await audit(env, s, c, uids);
	const db = getTurso(env), top = num(before) || Number.MAX_SAFE_INTEGER;
	let low = 0, size = PAGE;
	if (num(from)) {
		size = JUMP;
		low = Number((await db.prepare(`SELECT MIN(id) AS n FROM (SELECT id FROM chat_msg WHERE conv_id = ? AND id <= ? ORDER BY id DESC LIMIT 15)`).bind(c.id, num(from)).first<{ n: number | null }>())?.n) || 0;
	}
	const rows = (await db.prepare(`${MSG_SQL} WHERE m.conv_id = ? AND m.id < ? AND m.id >= ? ORDER BY m.id DESC LIMIT ${size + 1}`).bind(c.id, top, low).all<MsgRow>()).results ?? [];
	const more = rows.length > size || (low > 0 && !!(await db.prepare(`SELECT 1 AS x FROM chat_msg WHERE conv_id = ? AND id < ? LIMIT 1`).bind(c.id, low).first()));
	return { success: true, conv: c.id, more, items: await Promise.all(rows.slice(0, size).reverse().map((r) => toMsg(env, r))) };
}

/** Cari teks di satu percakapan, atau (kind = "media") foto & video terbarunya. */
export async function chatSearch(env: Env, token: string, conv: unknown, q: unknown, kind: unknown) {
	const s = await open(env, token);
	const { c, me, uids } = await access(env, s, conv);
	if (!me) await audit(env, s, c, uids);
	const media = kind === "media", text = String(q ?? "").trim().slice(0, 100);
	if (!media && text.length < 2) return fail("Ketik minimal 2 huruf.");
	const where = media ? `(m.media LIKE '%"mime":"image/%' OR m.media LIKE '%"mime":"video/%') AND m.media NOT LIKE '%"gif":1%' AND m.media NOT LIKE '%"sticker":1%'` : `m.kind = 'msg' AND m.text LIKE ? ESCAPE '\\'`;
	const st = getTurso(env).prepare(`${MSG_SQL} WHERE m.conv_id = ? AND m.deleted = 0 AND ${where} ORDER BY m.id DESC LIMIT 60`);
	const rows = (await (media ? st.bind(c.id) : st.bind(c.id, `%${text.replace(/[\\%_]/g, "\\$&")}%`)).all<MsgRow>()).results ?? [];
	return { success: true, items: await Promise.all(rows.map((r) => toMsg(env, r))) };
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
/** Alasan akun ini tidak bisa mengirim sekarang (akun lawan nonaktif / terlalu cepat). "" = boleh. */
async function blocked(env: Env, uid: number, c: { kind: string }, uids: number[]): Promise<string> {
	if (c.kind === "dm") {
		const other = (await people(env)).find((u) => u.id === uids.find((x) => x !== uid));
		if (!other?.active) return "Akun ini sudah tidak aktif, pesan tidak bisa dikirim.";
	}
	const n = await getTurso(env).prepare(`SELECT COUNT(*) AS n FROM chat_msg WHERE by_id = ? AND at > ?`).bind(uid, Date.now() - 60000).first<{ n: number }>();
	return Number(n?.n) >= (await getSys(env, "sys_chat_per_min")) ? "Terlalu banyak pesan dalam satu menit. Tunggu sebentar lalu coba lagi." : "";
}
/** Notifikasi Windows/HP ke anggota lain yang tidak membisukan percakapan ini. Tidak pernah melempar. */
async function announce(env: Env, s: { uid: number; username: string }, c: { id: number; kind: string; name: string }, uids: number[], body: string, texts: string[] = []): Promise<void> {
	try {
		const mute = new Set(((await getTurso(env).prepare(`SELECT uid FROM chat_pref WHERE conv_id = ? AND mute = 1`).bind(c.id).all<{ uid: number }>()).results ?? []).map((r) => Number(r.uid)));
		// Yang disebut "@Nama": tetap diberi tahu walau percakapannya dibisukan.
		const all = texts.some((t) => t.includes("@")) ? (await people(env)).filter((p) => uids.includes(p.id) && p.id !== s.uid) : [];
		const ment = new Set(texts.flatMap((t) => mentioned(t, all)));
		const icon = await photoIcon(env, s.uid), where = c.kind === "group" ? ` · ${c.name}` : "";
		if (ment.size) await notifyUsers(env, [...ment], s.uid, { icon, title: `${s.username} menyebut Anda${where}`, body, tag: "c" + c.id, open: "c" + c.id });
		await notifyUsers(env, uids.filter((u) => !mute.has(u) && !ment.has(u)), s.uid, { icon, title: c.kind === "group" ? `${s.username} · ${c.name}` : s.username, body, tag: "c" + c.id, open: "c" + c.id });
	} catch (e) {
		console.error("notifikasi chat gagal", e);
	}
}

type SendItem = { text?: unknown; cid?: unknown; reply?: unknown; media?: { id?: unknown; w?: unknown; h?: unknown; dur?: unknown; wave?: unknown; name?: unknown }; gif?: { id?: unknown; url?: unknown; prev?: unknown; w?: unknown; h?: unknown }; sticker?: unknown };
const SEND_MAX = 20;

/** Kirim satu atau beberapa pesan (berurutan) ke satu percakapan. Pesan yang diketik beruntun dikirim panel sekaligus:
 *  pemeriksaan (akses, anggota, pesan ganda, batas per menit) jalan PARALEL, lalu simpan dalam satu perjalanan database. */
async function sendItems(env: Env, token: string, conv: unknown, list: SendItem[], bg: Bg) {
	const s = await open(env, token);
	if (!list.length || list.length > SEND_MAX) return fail(`Kirim 1 sampai ${SEND_MAX} pesan sekaligus.`);
	const cids = list.map((b) => String(b.cid ?? ""));
	if (cids.some((c) => !/^[\w-]{8,40}$/.test(c)) || new Set(cids).size !== cids.length) return fail("Pesan tidak valid. Muat ulang panel.");
	const db = getTurso(env), id = num(conv);
	const [c, members, dups, recent, max, perMin] = await Promise.all([
		db.prepare(`SELECT * FROM chat_conv WHERE id = ?`).bind(id).first<Conv>(),
		membersOf(env, [id]),
		db.prepare(`${MSG_SQL} WHERE m.by_id = ? AND m.cid IN (SELECT value FROM json_each(?))`).bind(s.uid, JSON.stringify(cids)).all<MsgRow>(),
		db.prepare(`SELECT COUNT(*) AS n FROM chat_msg WHERE by_id = ? AND at > ?`).bind(s.uid, Date.now() - 60000).first<{ n: number }>(),
		getSys(env, "sys_chat_max_len"),
		getSys(env, "sys_chat_per_min"),
	]);
	const me = members.find((m) => m.uid === s.uid);
	if (!c || (!me && !s.admin)) throw new Error("Percakapan tidak ditemukan.");
	if (!me) return fail("Anda bukan anggota percakapan ini (admin hanya bisa melihat & menghapus).");
	const uids = members.map((m) => m.uid), cv = { ...c, id: Number(c.id) };
	// Kirim ulang setelah jaringan putus: pesan yang sama tidak tersimpan dua kali.
	const had = new Map((dups.results ?? []).map((r) => [String(r.cid), r]));
	const fresh: NewMsg[] = [];
	for (const b of list) {
		const cid = String(b.cid);
		if (had.has(cid)) continue;
		const text = String(b.text ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").trim();
		if (text.length > max) return fail(`Pesan terlalu panjang (${text.length} huruf, maksimal ${max}).`);
		if (!text && !b.media && !b.gif && !b.sticker) return fail("Pesan masih kosong.");
		let media: Media | undefined;
		if (b.gif) {
			// GIF GIPHY: hanya alamat CDN GIPHY yang lolos validasi yang disimpan (bukan alamat bebas dari browser).
			const src = validGifUrl(b.gif.url), prev = validGifUrl(b.gif.prev) || src;
			if (!src || !validGifId(b.gif.id)) return fail("GIF tidak valid. Pilih ulang dari tab GIF.");
			media = { id: "", gif: 1, mime: "image/gif", size: 0, thumb: false, w: Math.min(4000, num(b.gif.w)), h: Math.min(4000, num(b.gif.h)), dur: 0, src, prev };
		} else if (b.sticker) {
			// Stiker dari koleksi SENDIRI: disalin ke percakapan, jadi menghapus stiker dari koleksi tidak merusak pesan lama.
			const st = await db.prepare(`SELECT * FROM chat_sticker WHERE id = ? AND uid = ?`).bind(num(b.sticker), s.uid).first<StickerRow>();
			if (!st) return fail("Stiker tidak ditemukan di koleksi Anda.");
			const nid = crypto.randomUUID().replace(/-/g, "");
			const r = (await (await vault(env, "/copy", { method: "POST", body: JSON.stringify({ id: nid, from: String(st.media_id), conv: cv.id, cap: (await getSys(env, "sys_chat_storage_mb")) * 1048576 }) })).json()) as { ok: boolean };
			if (!r.ok) return fail("File stiker ini sudah hilang. Hapus dari koleksi lalu buat ulang.");
			media = { id: nid, sticker: 1, mime: String(st.mime), size: Number(st.size), thumb: false, w: Number(st.w), h: Number(st.h), dur: 0 };
		} else if (b.media) {
			const mid = String(b.media.id ?? "");
			if (!/^[0-9a-f]{32}$/.test(mid)) return fail("Foto/video tidak valid.");
			const f = (await (await vault(env, `/finish?id=${mid}&conv=${cv.id}`, { method: "POST" })).json()) as { ok: boolean; mime: string; size: number; thumb: boolean };
			if (!f.ok) return fail("Unggahan foto/video belum lengkap. Kirim ulang.");
			media = { id: mid, mime: f.mime, size: f.size, thumb: f.thumb, w: Math.min(20000, num(b.media.w)), h: Math.min(20000, num(b.media.h)), dur: Math.min(86400, num(b.media.dur)) };
			if (f.mime.startsWith("audio/") && /^[0-9a-f]{8,64}$/.test(String(b.media.wave ?? ""))) media.wave = String(b.media.wave);
			if (isDoc(f.mime)) { media.name = safeName(String(b.media.name ?? ""), `dokumen.${MEDIA_TYPES[f.mime] ?? "bin"}`); media.w = media.h = media.dur = 0; }
		}
		fresh.push({ text, media, reply: num(b.reply), cid });
	}
	if (fresh.length) {
		if (cv.kind === "dm") {
			const other = uids.find((x) => x !== s.uid);
			const u = other ? await env.DB.prepare(`SELECT status FROM users WHERE id = ?`).bind(other).first<{ status: string }>() : null;
			if (u?.status !== "AKTIF") return fail("Akun ini sudah tidak aktif, pesan tidak bisa dikirim.");
		}
		if (Number(recent?.n) + fresh.length > perMin) return fail("Terlalu banyak pesan dalam satu menit. Tunggu sebentar lalu coba lagi.");
	}
	const saved = fresh.length ? await postMany(env, s, cv.id, uids, fresh) : [];
	const byCid = new Map(saved.map((m) => [m.cid, m]));
	const out = await Promise.all(cids.map(async (cid) => byCid.get(cid) ?? (had.get(cid) ? toMsg(env, had.get(cid)!) : null)));
	if (saved.length) {
		const lastM = saved[saved.length - 1], lbl = msgLabel(lastM as { text: string; media?: Media | null });
		bg(announce(env, s, cv, uids, saved.length > 1 ? `${saved.length} pesan baru · ${lbl}`.slice(0, 200) : lbl, saved.map((m) => m.text)));
	}
	return { success: true, items: out.filter(Boolean) };
}

export async function chatSend(env: Env, token: string, conv: unknown, body: unknown, bg: Bg = () => {}) {
	const r = await sendItems(env, token, conv, [(body ?? {}) as SendItem], bg);
	return "items" in r && r.items ? { success: true, m: r.items[0] } : r;
}

/** Beberapa pesan teks yang diketik beruntun -> satu permintaan (urutan dijaga). */
export async function chatSendMany(env: Env, token: string, conv: unknown, items: unknown, bg: Bg = () => {}) {
	return sendItems(env, token, conv, Array.isArray(items) ? (items as SendItem[]) : [], bg);
}

/** Teruskan satu pesan ke beberapa percakapan. Foto/video disalin, jadi menghapus yang asli tidak merusak terusannya (dan sebaliknya). */
export async function chatForward(env: Env, token: string, id: unknown, convs: unknown, key: unknown, bg: Bg = () => {}) {
	const s = await open(env, token);
	const db = getTurso(env), cidBase = String(key ?? "");
	const src = await db.prepare(`${MSG_SQL} WHERE m.id = ?`).bind(num(id)).first<MsgRow>();
	if (!src || Number(src.deleted) || src.kind === "sys") return fail("Pesan sudah tidak ada.");
	const from = await access(env, s, src.conv_id);
	if (!from.me) await audit(env, s, from.c, from.uids);
	const to = [...new Set((Array.isArray(convs) ? convs : []).map(num).filter(Boolean))];
	if (!to.length || to.length > 10) return fail("Pilih 1 sampai 10 tujuan.");
	if (!/^[\w-]{8,24}$/.test(cidBase)) return fail("Pesan tidak valid. Muat ulang panel.");
	const old = src.media ? (JSON.parse(String(src.media)) as Media) : null, body = String(src.text);
	const sent = [], failed: string[] = [];
	for (const conv of to) {
		const { c, me, uids } = await access(env, s, conv);
		const cid = `${cidBase}-${c.id}`, why = me ? "" : "Anda bukan anggota percakapan ini.";
		const dup = await db.prepare(`${MSG_SQL} WHERE m.by_id = ? AND m.cid = ?`).bind(s.uid, cid).first<MsgRow>();
		if (dup) { sent.push(await toMsg(env, dup)); continue; }
		const stop = why || (await blocked(env, s.uid, c, uids));
		if (stop) { failed.push(stop); continue; }
		let media: Media | undefined;
		if (old?.gif) media = { ...old };
		else if (old) {
			const nid = crypto.randomUUID().replace(/-/g, "");
			const r = (await (await vault(env, "/copy", { method: "POST", body: JSON.stringify({ id: nid, from: old.id, conv: c.id, cap: (await getSys(env, "sys_chat_storage_mb")) * 1048576 }) })).json()) as { ok: boolean };
			if (!r.ok) return fail("Foto/video aslinya sudah kedaluwarsa, tidak bisa diteruskan.");
			media = { ...old, id: nid };
		}
		sent.push(await post(env, s, c.id, uids, { text: body, media, cid, fwd: String(src.fwd || src.by_name) }));
		bg(announce(env, s, c, uids, body || (media ? mediaLabel(media.mime, media.name, media) : "")));
	}
	return sent.length ? { success: true, sent, message: failed.length ? `Diteruskan ke ${sent.length} tujuan, ${failed.length} gagal: ${failed[0]}` : "Pesan diteruskan." } : fail(failed[0] ?? "Gagal meneruskan.");
}

/** Ubah teks pesan sendiri (atau keterangan foto/dokumen) dalam batas jam dari Admin > Pengaturan Sistem. Tanda "diedit" tampil untuk semua. */
export async function chatEdit(env: Env, token: string, id: unknown, text: unknown) {
	const s = await open(env, token);
	const db = getTurso(env);
	const [m, hours, max] = await Promise.all([
		db.prepare(`SELECT id, conv_id, by_id, at, kind, text, media, deleted FROM chat_msg WHERE id = ?`).bind(num(id)).first<MsgRow>(),
		getSys(env, "sys_chat_edit_hours"), getSys(env, "sys_chat_max_len"),
	]);
	if (!m || Number(m.deleted) || m.kind === "sys") return fail("Pesan sudah tidak ada.");
	if (Number(m.by_id) !== s.uid) return fail("Hanya pengirim yang bisa mengedit pesannya.");
	const media = m.media ? (JSON.parse(String(m.media)) as Media) : null;
	if (media?.mime.startsWith("audio/")) return fail("Pesan suara tidak bisa diedit.");
	if (!hours) return fail("Edit pesan dimatikan admin.");
	if (Date.now() - Number(m.at) > hours * 3600e3) return fail(`Pesan hanya bisa diedit sampai ${hours} jam setelah dikirim.`);
	const { c, me, uids } = await access(env, s, m.conv_id);
	if (!me) return fail("Anda bukan anggota percakapan ini.");
	const t = String(text ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, " ").trim();
	if (t.length > max) return fail(`Pesan terlalu panjang (${t.length} huruf, maksimal ${max}).`);
	if (!t && !media) return fail("Pesan masih kosong. Untuk menghapus pesan, minta admin.");
	const mid = Number(m.id);
	if (t !== String(m.text)) {
		await db.batch([
			db.prepare(`UPDATE chat_msg SET text = ? WHERE id = ?`).bind(t, mid),
			db.prepare(`INSERT OR REPLACE INTO chat_edit (msg_id, at) VALUES (?, ?)`).bind(mid, Date.now()),
			db.prepare(`UPDATE chat_conv SET last_text = ? WHERE id = ? AND last_id = ?`).bind(msgLabel({ text: t, media }).slice(0, 120), c.id, mid),
		] as never);
	}
	const row = await db.prepare(`${MSG_SQL} WHERE m.id = ?`).bind(mid).first<MsgRow>();
	const out = await toMsg(env, row!);
	await pushUsers(env, uids, { t: "edit", c: c.id, m: out });
	return { success: true, m: out };
}

/** Satu reaksi per akun per pesan; reaksi yang sama ditekan lagi = dicabut. */
export async function chatReact(env: Env, token: string, id: unknown, emoji: unknown) {
	const s = await open(env, token);
	const db = getTurso(env), e = String(emoji ?? "");
	if (!REACTIONS.includes(e)) return fail("Reaksi tidak dikenal.");
	const m = await db.prepare(`SELECT id, conv_id, deleted, kind FROM chat_msg WHERE id = ?`).bind(num(id)).first<MsgRow>();
	if (!m || Number(m.deleted) || m.kind === "sys") return fail("Pesan sudah tidak ada.");
	const { c, me, uids } = await access(env, s, m.conv_id);
	if (!me) return fail("Hanya anggota yang bisa memberi reaksi.");
	const mid = Number(m.id), had = await db.prepare(`SELECT e FROM chat_react WHERE msg_id = ? AND uid = ?`).bind(mid, s.uid).first<{ e: string }>();
	await (had?.e === e
		? db.prepare(`DELETE FROM chat_react WHERE msg_id = ? AND uid = ?`).bind(mid, s.uid)
		: db.prepare(`INSERT OR REPLACE INTO chat_react (msg_id, uid, e) VALUES (?, ?, ?)`).bind(mid, s.uid, e)).run();
	const re = ((await db.prepare(`SELECT uid, e FROM chat_react WHERE msg_id = ?`).bind(mid).all<{ uid: number; e: string }>()).results ?? []).map((x) => [Number(x.uid), String(x.e)]);
	await pushUsers(env, uids, { t: "react", c: c.id, id: mid, re });
	return { success: true, re };
}

/** Sematkan satu pesan di atas percakapan (id 0 = lepas). Chat pribadi: kedua orang; grup: pembuat grup atau ADMIN. */
export async function chatPin(env: Env, token: string, conv: unknown, id: unknown) {
	const s = await open(env, token);
	const { c, me, uids } = await access(env, s, conv);
	if (c.kind === "group" ? !me?.owner && !s.admin : !me) return fail("Hanya pembuat grup atau admin yang bisa menyematkan pesan di grup.");
	const db = getTurso(env);
	let pin: ReturnType<typeof toPin> | null = null;
	if (num(id)) {
		const m = await db.prepare(`SELECT id, conv_id, by_name, text, media FROM chat_msg WHERE id = ? AND conv_id = ? AND deleted = 0 AND kind = 'msg'`).bind(num(id), c.id).first<PinRow>();
		if (!m) return fail("Pesan sudah tidak ada.");
		pin = toPin(m);
		await db.prepare(`INSERT OR REPLACE INTO chat_pin (conv_id, msg_id) VALUES (?, ?)`).bind(c.id, pin.id).run();
		await post(env, s, c.id, uids, { text: `${s.username} menyematkan pesan`, sys: true });
	} else await db.prepare(`DELETE FROM chat_pin WHERE conv_id = ?`).bind(c.id).run();
	await pushUsers(env, uids, { t: "pin", c: c.id, pin });
	return { success: true, pin };
}

/** Pengaturan pribadi per percakapan: mute (bisukan) / top (taruh paling atas). Ikut di semua perangkat akun ini. */
export async function chatPref(env: Env, token: string, conv: unknown, key: unknown, on: unknown) {
	const s = await open(env, token);
	const { c, me } = await access(env, s, conv);
	if (!me) return fail("Anda bukan anggota percakapan ini.");
	if (key !== "mute" && key !== "top") return fail("Aksi tidak dikenal.");
	const db = getTurso(env), v = on === true ? 1 : 0;
	await db.prepare(`INSERT INTO chat_pref (conv_id, uid, ${key}) VALUES (?, ?, ?) ON CONFLICT(conv_id, uid) DO UPDATE SET ${key} = excluded.${key}`).bind(c.id, s.uid, v).run();
	await pushUsers(env, [s.uid], { t: "pref", c: c.id, k: key, v: !!v });
	return { success: true };
}

export async function chatUploadStart(env: Env, token: string, conv: unknown, mime: unknown, size: unknown) {
	const s = await open(env, token);
	const { c, me } = await access(env, s, conv);
	if (!me) return fail("Anda bukan anggota percakapan ini.");
	if (!env.MEDIA) return fail("Penyimpanan foto/video belum aktif.");
	const type = String(mime ?? ""), bytes = num(size);
	if (!MEDIA_TYPES[type]) return fail("Jenis file tidak didukung. Kirim foto, video, PDF, Word, Excel, PowerPoint, CSV, TXT, atau ZIP.");
	// Pesan suara: batas ukuran mengikuti batas lamanya (rekaman browser jauh di bawah 160 kbit/dtk).
	if (type.startsWith("audio/") && bytes > 200_000 + (await getSys(env, "sys_chat_voice_sec")) * 20_000) return fail("Pesan suara terlalu panjang.");
	const video = type.startsWith("video/"), doc = isDoc(type), mb = await getSys(env, doc ? "sys_chat_file_mb" : video ? "sys_chat_video_mb" : "sys_chat_image_mb");
	if (!bytes || bytes > mb * 1048576) return fail(`${doc ? "Dokumen" : video ? "Video" : "Foto"} terlalu besar (maksimal ${mb} MB).`);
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
	if (m.media) { const mid = (JSON.parse(String(m.media)) as Media).id; if (mid) await dropMedia(env, { id: mid }); }
	await db.batch([
		db.prepare(`UPDATE chat_msg SET deleted = 1, text = '', media = '' WHERE id = ?`).bind(Number(m.id)),
		db.prepare(`UPDATE chat_conv SET last_text = 'Pesan dihapus admin' WHERE id = ? AND last_id = ?`).bind(conv, Number(m.id)),
		...["chat_react", "chat_fwd", "chat_pin", "chat_edit"].map((t) => db.prepare(`DELETE FROM ${t} WHERE msg_id = ?`).bind(Number(m.id))),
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
	const mine = `msg_id IN (SELECT id FROM chat_msg WHERE conv_id = ?)`;
	await db.batch([`DELETE FROM chat_react WHERE ${mine}`, `DELETE FROM chat_fwd WHERE ${mine}`, `DELETE FROM chat_edit WHERE ${mine}`, `DELETE FROM chat_pin WHERE conv_id = ?`, `DELETE FROM chat_pref WHERE conv_id = ?`, `DELETE FROM chat_audit WHERE conv_id = ?`, `DELETE FROM chat_msg WHERE conv_id = ?`, `DELETE FROM chat_member WHERE conv_id = ?`, `DELETE FROM chat_conv WHERE id = ?`].map((q) => db.prepare(q).bind(c.id)) as never);
	await pushUsers(env, [...new Set([s.uid, ...uids])], { t: "gone", c: c.id });
	await logActivity(env, s.username, "CHAT", c.kind === "group" ? `Hapus grup "${c.name}"` : "Hapus percakapan pribadi", "BERHASIL");
	return { success: true, message: "Percakapan dihapus untuk semua orang." };
}

/** Harian: buang pesan & foto/video yang melewati masa simpan. */
export async function chatPrune(env: Env): Promise<void> {
	await ensure(env);
	const days = await getSys(env, "sys_chat_keep_days");
	await getTurso(env).prepare(`DELETE FROM chat_msg WHERE at < ?`).bind(Date.now() - days * 86400e3).run();
	for (const t of ["chat_react", "chat_fwd", "chat_pin", "chat_edit"]) await getTurso(env).prepare(`DELETE FROM ${t} WHERE msg_id NOT IN (SELECT id FROM chat_msg)`).run();
	if (env.MEDIA) await dropMedia(env, { before: Date.now() - Math.min(days, await getSys(env, "sys_chat_media_days")) * 86400e3 });
}

// ---- GIF (GIPHY) & stiker buatan sendiri ----
type StickerRow = { id: number; uid: number; media_id: string; mime: string; size: number; w: number; h: number; at: number };
const STICKER_TYPES = ["image/png", "image/webp", "image/gif", "image/jpeg"];
async function gifReady(env: Env): Promise<boolean> {
	await loadIntegrations(env);
	return !!giphyCfg().apiKey;
}

/** Cari GIF / stiker GIPHY (q kosong = yang sedang tren). Hasil yang sama dipakai ulang semua user (cache KV). */
export async function chatGifSearch(env: Env, token: string, q: unknown, offset: unknown, kind: unknown) {
	await open(env, token);
	await loadIntegrations(env);
	const cfg = giphyCfg();
	if (!cfg.apiKey) return fail("GIF belum aktif: admin perlu mengisi GIPHY API key di Admin > Integrasi > GIF (KD Chat).");
	const query = String(q ?? "").replace(/\s+/g, " ").trim().toLowerCase().slice(0, 50), off = Math.min(4000, num(offset));
	const k: "gifs" | "stickers" = kind === "stickers" ? "stickers" : "gifs";
	const cacheMin = await getSys(env, "sys_chat_gif_cache_min");
	const ck = `chatgif:${k}:${cfg.rating}:${off}:${query}`;
	if (cacheMin > 0) {
		const hit = await env.SESS.get(ck).catch(() => null);
		if (hit) { try { return { success: true, ...(JSON.parse(hit) as { items: GifItem[]; next: number }), cached: true }; } catch { /* cache rusak -> ambil ulang */ } }
	}
	try {
		const r = await giphySearch({ key: cfg.apiKey, rating: cfg.rating, q: query, offset: off, limit: 24, kind: k });
		if (cacheMin > 0) await env.SESS.put(ck, JSON.stringify(r), { expirationTtl: Math.max(60, cacheMin * 60) }).catch(() => {});
		return { success: true, ...r };
	} catch (e) {
		return fail(e instanceof Error ? e.message : String(e));
	}
}

async function stickerOut(env: Env, r: StickerRow) {
	return { id: Number(r.id), url: await mediaUrl(env, String(r.media_id)), mime: String(r.mime), w: Number(r.w), h: Number(r.h) };
}

/** Koleksi "Stiker saya" (terbaru dulu). */
export async function chatStickers(env: Env, token: string) {
	const s = await open(env, token);
	const rows = (await getTurso(env).prepare(`SELECT * FROM chat_sticker WHERE uid = ? ORDER BY id DESC LIMIT 300`).bind(s.uid).all<StickerRow>()).results ?? [];
	return { success: true, items: await Promise.all(rows.map((r) => stickerOut(env, r))), max: await getSys(env, "sys_chat_sticker_max") };
}

async function stickerRoom(env: Env, uid: number): Promise<string> {
	const [n, max] = await Promise.all([getTurso(env).prepare(`SELECT COUNT(*) AS n FROM chat_sticker WHERE uid = ?`).bind(uid).first<{ n: number }>(), getSys(env, "sys_chat_sticker_max")]);
	return Number(n?.n) >= max ? `Koleksi stiker penuh (maksimal ${max}). Hapus stiker lama dulu.` : "";
}

/** Mulai unggah stiker buatan sendiri (file kecil; dibuat/diperkecil di browser). Memakai jalur unggah /chat/up yang sama. */
export async function chatStickerUploadStart(env: Env, token: string, mime: unknown, size: unknown) {
	const s = await open(env, token);
	if (!env.MEDIA) return fail("Penyimpanan foto/video belum aktif.");
	const type = String(mime ?? ""), bytes = num(size), kb = await getSys(env, "sys_chat_sticker_kb");
	if (!STICKER_TYPES.includes(type)) return fail("Stiker harus berupa gambar PNG, WebP, JPG, atau GIF.");
	if (!bytes || bytes > kb * 1024) return fail(`Stiker terlalu besar (maksimal ${kb} KB). Pilih gambar/GIF yang lebih kecil.`);
	const full = await stickerRoom(env, s.uid);
	if (full) return fail(full);
	const id = crypto.randomUUID().replace(/-/g, "");
	await vault(env, "/start", { method: "POST", body: JSON.stringify({ id, conv: 0, mime: type, size: bytes, cap: (await getSys(env, "sys_chat_storage_mb")) * 1048576 }) });
	const exp = Math.floor(Date.now() / 1000) + 3600;
	return { success: true, id, chunk: MEDIA_CHUNK, url: `/chat/up?id=${id}&e=${exp}&s=${await hmac(env, `up:${id}:${exp}`)}` };
}

/** Unggahan stiker selesai -> masuk koleksi. */
export async function chatStickerSave(env: Env, token: string, id: unknown, w: unknown, h: unknown) {
	const s = await open(env, token);
	const mid = String(id ?? "");
	if (!/^[0-9a-f]{32}$/.test(mid)) return fail("Stiker tidak valid.");
	const f = (await (await vault(env, `/finish?id=${mid}&conv=0`, { method: "POST" })).json()) as { ok: boolean; mime: string; size: number };
	if (!f.ok || !STICKER_TYPES.includes(f.mime)) return fail("Unggahan stiker belum lengkap. Coba lagi.");
	const full = await stickerRoom(env, s.uid);
	if (full) { await dropMedia(env, { id: mid }); return fail(full); }
	const db = getTurso(env), now = Date.now();
	await db.prepare(`INSERT INTO chat_sticker (uid, media_id, mime, size, w, h, at) VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(s.uid, mid, f.mime, f.size, Math.min(2000, num(w)) || 512, Math.min(2000, num(h)) || 512, now).run();
	const row = await db.prepare(`SELECT * FROM chat_sticker WHERE uid = ? AND media_id = ?`).bind(s.uid, mid).first<StickerRow>();
	return { success: true, item: row ? await stickerOut(env, row) : null, message: "Stiker tersimpan di koleksi Anda." };
}

/** Simpan stiker yang DITERIMA di percakapan ke koleksi sendiri (hanya pesan stiker yang boleh dilihat akun ini). */
export async function chatStickerFromMsg(env: Env, token: string, msgId: unknown) {
	const s = await open(env, token);
	const m = await getTurso(env).prepare(`SELECT id, conv_id, media, deleted FROM chat_msg WHERE id = ?`).bind(num(msgId)).first<{ id: number; conv_id: number; media: string; deleted: number }>();
	if (!m || Number(m.deleted) || !m.media) return fail("Pesan sudah tidak ada.");
	await access(env, s, m.conv_id);
	const md = JSON.parse(String(m.media)) as Media;
	if (!md.sticker || !md.id || !STICKER_TYPES.includes(md.mime)) return fail("Hanya pesan stiker yang bisa disimpan ke koleksi.");
	const full = await stickerRoom(env, s.uid);
	if (full) return fail(full);
	const nid = crypto.randomUUID().replace(/-/g, "");
	const r = (await (await vault(env, "/copy", { method: "POST", body: JSON.stringify({ id: nid, from: md.id, conv: 0, cap: (await getSys(env, "sys_chat_storage_mb")) * 1048576 }) })).json()) as { ok: boolean };
	if (!r.ok) return fail("File stiker ini sudah kedaluwarsa, tidak bisa disimpan.");
	const db = getTurso(env);
	await db.prepare(`INSERT INTO chat_sticker (uid, media_id, mime, size, w, h, at) VALUES (?, ?, ?, ?, ?, ?, ?)`).bind(s.uid, nid, md.mime, md.size, md.w || 512, md.h || 512, Date.now()).run();
	const row = await db.prepare(`SELECT * FROM chat_sticker WHERE uid = ? AND media_id = ?`).bind(s.uid, nid).first<StickerRow>();
	return { success: true, item: row ? await stickerOut(env, row) : null, message: "Stiker disimpan ke koleksi Anda." };
}

/** Hapus stiker dari koleksi sendiri (pesan yang sudah terkirim tidak berubah: isinya salinan). */
export async function chatStickerDelete(env: Env, token: string, id: unknown) {
	const s = await open(env, token);
	const db = getTurso(env);
	const st = await db.prepare(`SELECT * FROM chat_sticker WHERE id = ? AND uid = ?`).bind(num(id), s.uid).first<StickerRow>();
	if (!st) return fail("Stiker tidak ditemukan.");
	await db.prepare(`DELETE FROM chat_sticker WHERE id = ? AND uid = ?`).bind(num(id), s.uid).run();
	if (env.MEDIA) await dropMedia(env, { id: String(st.media_id) }).catch(() => {});
	return { success: true, message: "Stiker dihapus dari koleksi." };
}
