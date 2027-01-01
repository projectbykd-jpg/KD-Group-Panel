// Web Push: notifikasi di luar browser (pojok Windows / bar notifikasi HP), tetap datang walau tab panel ditutup.
// Alur: browser memberi alamat langganan -> disimpan di DB 2 -> tiap pesan chat/broadcast dienkripsi (RFC 8291) lalu diserahkan ke
// layanan push milik browser itu (Google/Mozilla/Apple/Microsoft). Layanan itu hanya melihat data terenkripsi.
// Langganan terikat ke SESI login: logout, dikeluarkan admin, akun nonaktif, atau sesi habis -> notifikasi berhenti.
// Kunci server (VAPID) dibuat sendiri sekali dan disimpan di database; tidak ada yang perlu diisi pemilik.
import { requireSession } from "../api/auth";
import { hubWebPush, liveSessionTags, tokenTag } from "./hub";
import { getSys } from "./settings";
import { sharedOnce } from "./shared-once";
import { getTurso, tursoGeneration } from "./turso";

async function ensureOnce(env: Env): Promise<void> {
	const db = getTurso(env);
	await db.batch([
		db.prepare(`CREATE TABLE IF NOT EXISTS push_sub (endpoint TEXT PRIMARY KEY, uid INTEGER NOT NULL, sess TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, at INTEGER NOT NULL)`),
		db.prepare(`CREATE INDEX IF NOT EXISTS push_sub_uid ON push_sub (uid)`),
		db.prepare(`CREATE TABLE IF NOT EXISTS push_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL)`),
	] as never);
}
const ensure = sharedOnce((env) => ensureOnce(env), 8000, tursoGeneration);
/** Hanya untuk test. */
export function resetPushFlag(): void {
	ensure.reset();
}

export type PushSub = { endpoint: string; p256dh: string; auth: string };
export type PushNote = { title: string; body: string; tag: string; open: string; force?: boolean; icon?: string };
type Vapid = { jwk: JsonWebKey; pub: string };
/** Kumpulan pekerjaan latar belakang (ctx.waitUntil): pengirim pesan tidak ikut menunggu layanan push. */
export type Bg = (p: Promise<unknown>) => void;
const PER_USER = 10; // perangkat per akun
const CHUNK = 40; // batas permintaan keluar per panggilan di paket gratis = 50

const utf = (s: string) => new TextEncoder().encode(s);
export const b64u = (b: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(b as ArrayBuffer))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
function join(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
	const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
	let at = 0;
	for (const p of parts) { out.set(p, at); at += p.length; }
	return out;
}
async function hkdf(salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number): Promise<Uint8Array<ArrayBuffer>> {
	const key = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"]);
	return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource }, key, len * 8));
}

/** Enkripsi RFC 8291 (aes128gcm). `fixed` hanya untuk mencocokkan contoh resmi di test. */
export async function encryptPush(sub: PushSub, text: string, fixed?: { salt: Uint8Array; pair: CryptoKeyPair }): Promise<Uint8Array<ArrayBuffer>> {
	const EC = { name: "ECDH", namedCurve: "P-256" };
	const pair = fixed?.pair ?? ((await crypto.subtle.generateKey(EC, true, ["deriveBits"])) as CryptoKeyPair);
	const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
	const ua = unb64u(sub.p256dh), mine = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
	const uaKey = await crypto.subtle.importKey("raw", ua, EC, false, []);
	const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey } as unknown as SubtleCryptoDeriveKeyAlgorithm, pair.privateKey, 256));
	const ikm = await hkdf(unb64u(sub.auth), shared, join(utf("WebPush: info\0"), ua, mine), 32);
	const cek = await hkdf(salt, ikm, utf("Content-Encoding: aes128gcm\0"), 16), nonce = await hkdf(salt, ikm, utf("Content-Encoding: nonce\0"), 12);
	const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
	const body = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, join(utf(text), new Uint8Array([2]))));
	return join(salt, new Uint8Array([0, 0, 16, 0, 65]), mine, body);
}

/** Header Authorization VAPID (RFC 8292) untuk satu layanan push. */
export async function vapidHeader(v: Vapid, endpoint: string, subject: string): Promise<string> {
	const key = await crypto.subtle.importKey("jwk", v.jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
	const part = (o: object) => b64u(utf(JSON.stringify(o)));
	const head = part({ typ: "JWT", alg: "ES256" }) + "." + part({ aud: new URL(endpoint).origin, exp: Math.floor(Date.now() / 1000) + 12 * 3600, sub: subject });
	return `vapid t=${head}.${b64u(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, utf(head)))}, k=${v.pub}`;
}

/** Alamat langganan datang dari browser: hanya layanan push resmi yang boleh dihubungi server. */
export function pushHostOk(endpoint: string): boolean {
	try {
		const u = new URL(endpoint);
		return u.protocol === "https:" && !u.port && !u.username && endpoint.length < 1000 && /^(fcm\.googleapis\.com|jmt17\.google\.com|([a-z0-9-]+\.)*push\.services\.mozilla\.com|([a-z0-9-]+\.)+push\.apple\.com|([a-z0-9-]+\.)+notify\.windows\.com)$/.test(u.hostname);
	} catch {
		return false;
	}
}

/** Dijalankan di dalam Durable Object (lib/hub.ts). Mengembalikan alamat yang sudah mati supaya dihapus. */
export async function deliverPush(job: { subs: PushSub[]; text: string; vapid: Vapid; subject: string }): Promise<{ ok: number; dead: string[]; fail: string[] }> {
	const auth = new Map<string, Promise<string>>(), dead: string[] = [], fail: string[] = [];
	let ok = 0;
	await Promise.all(job.subs.map(async (sub) => {
		const origin = new URL(sub.endpoint).origin;
		try {
			if (!auth.has(origin)) auth.set(origin, vapidHeader(job.vapid, sub.endpoint, job.subject));
			const r = await fetch(sub.endpoint, {
				method: "POST", redirect: "manual", signal: AbortSignal.timeout(10000), body: await encryptPush(sub, job.text),
				headers: { authorization: await auth.get(origin)!, "content-encoding": "aes128gcm", "content-type": "application/octet-stream", ttl: "86400", urgency: "high" },
			});
			if (r.ok) ok++;
			else if (r.status === 404 || r.status === 410) dead.push(sub.endpoint);
			else fail.push(`${new URL(sub.endpoint).hostname} ${r.status} ${(await r.text()).slice(0, 120)}`);
		} catch (e) {
			fail.push(`${origin} ${(e as Error).message}`);
		}
	}));
	return { ok, dead, fail };
}

async function vapid(env: Env): Promise<Vapid> {
	const db = getTurso(env), read = () => db.prepare(`SELECT v FROM push_kv WHERE k = 'vapid'`).first<{ v: string }>();
	let row = await read();
	if (!row) {
		const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
		const v: Vapid = { jwk: (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey, pub: b64u((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer) };
		await db.prepare(`INSERT OR IGNORE INTO push_kv (k, v) VALUES ('vapid', ?)`).bind(JSON.stringify(v)).run();
		row = await read(); // bila dua permintaan bersamaan, keduanya memakai kunci yang menang
	}
	return JSON.parse(String(row!.v)) as Vapid;
}

async function deliver(env: Env, subs: PushSub[], note: PushNote): Promise<{ ok: number; dead: string[]; fail: string[] }> {
	const sum = { ok: 0, dead: [] as string[], fail: [] as string[] };
	if (!subs.length) return sum;
	const key = await vapid(env), text = JSON.stringify(note), subject = new URL(String(env.PUBLIC_URL)).origin;
	for (let i = 0; i < subs.length; i += CHUNK) {
		const r = await hubWebPush(env, { subs: subs.slice(i, i + CHUNK), text, vapid: key, subject: subject.startsWith("https:") ? subject : "https://panel.invalid" });
		sum.ok += r.ok; sum.dead.push(...r.dead); sum.fail.push(...r.fail);
	}
	if (sum.dead.length) await getTurso(env).prepare(`DELETE FROM push_sub WHERE endpoint IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(sum.dead)).run();
	if (sum.fail.length) console.error("web push gagal", sum.fail.slice(0, 3).join(" | "));
	return sum;
}

/** Kirim ke semua perangkat akun-akun ini (null = semua akun) kecuali `except`. Tidak pernah melempar: notifikasi bukan syarat pesan terkirim. */
export async function notifyUsers(env: Env, uids: number[] | null, except: number, note: PushNote): Promise<void> {
	try {
		if (!env.HUB || (await getSys(env, "sys_push_enabled")) !== 1) return;
		await ensure(env);
		const q = `SELECT endpoint, uid, sess, p256dh, auth FROM push_sub WHERE uid <> ?`, db = getTurso(env);
		const rows = (await (uids ? db.prepare(`${q} AND uid IN (SELECT value FROM json_each(?))`).bind(except, JSON.stringify(uids)) : db.prepare(q).bind(except)).all<PushSub & { uid: number; sess: string }>()).results ?? [];
		if (!rows.length) return;
		const live = new Set(await liveSessionTags(env, [...new Set(rows.map((r) => Number(r.uid)))]));
		const text = (await getSys(env, "sys_push_show_text")) === 1 ? note.body.replace(/\s+/g, " ").slice(0, 180) : "Buka panel untuk membaca.";
		await deliver(env, rows.filter((r) => live.has(String(r.sess))).map((r) => ({ endpoint: String(r.endpoint), p256dh: String(r.p256dh), auth: String(r.auth) })), { ...note, title: note.title.slice(0, 80), body: text });
	} catch (e) {
		console.error("notifyUsers gagal", e);
	}
}

// ---- API panel ----
const session = (env: Env, token: string) => requireSession(env, token, { ignoreMaintenance: true, allowBot: true });

export async function pushInfo(env: Env, token: string) {
	await session(env, token);
	if ((await getSys(env, "sys_push_enabled")) !== 1 || !env.HUB) return { success: true, enabled: false };
	await ensure(env);
	return { success: true, enabled: true, key: (await vapid(env)).pub };
}

export async function pushSubscribe(env: Env, token: string, sub: unknown) {
	const s = await session(env, token);
	const b = (sub ?? {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
	const endpoint = String(b.endpoint ?? ""), p256dh = String(b.keys?.p256dh ?? ""), auth = String(b.keys?.auth ?? "");
	if (!pushHostOk(endpoint)) return { success: false, message: "Layanan notifikasi browser ini tidak didukung. Pakai Chrome, Edge, Firefox, atau Safari." };
	if (!/^B[\w-]{86}$/.test(p256dh) || !/^[\w-]{22}$/.test(auth)) return { success: false, message: "Data notifikasi dari browser tidak valid. Coba lagi." };
	await ensure(env);
	const db = getTurso(env);
	// Satu browser = satu langganan: login akun lain di browser yang sama memindahkannya ke akun itu.
	await db.prepare(`INSERT INTO push_sub (endpoint, uid, sess, p256dh, auth, at) VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT (endpoint) DO UPDATE SET uid = excluded.uid, sess = excluded.sess, p256dh = excluded.p256dh, auth = excluded.auth, at = excluded.at`)
		.bind(endpoint, s.profile.id, await tokenTag(token), p256dh, auth, Date.now()).run();
	await db.prepare(`DELETE FROM push_sub WHERE uid = ? AND endpoint NOT IN (SELECT endpoint FROM push_sub WHERE uid = ? ORDER BY at DESC LIMIT ${PER_USER})`).bind(s.profile.id, s.profile.id).run();
	return { success: true };
}

export async function pushUnsubscribe(env: Env, token: string, endpoint: unknown) {
	const s = await session(env, token);
	await ensure(env);
	await getTurso(env).prepare(`DELETE FROM push_sub WHERE endpoint = ? AND uid = ?`).bind(String(endpoint ?? ""), s.profile.id).run();
	return { success: true };
}

/** Tombol KIRIM TES: hanya ke perangkat yang menekannya. */
export async function pushTest(env: Env, token: string, endpoint: unknown) {
	const s = await session(env, token);
	await ensure(env);
	const row = await getTurso(env).prepare(`SELECT endpoint, p256dh, auth FROM push_sub WHERE endpoint = ? AND uid = ?`).bind(String(endpoint ?? ""), s.profile.id).first<PushSub>();
	if (!row) return { success: false, message: "Perangkat ini belum terdaftar. Matikan lalu aktifkan lagi notifikasinya." };
	const r = await deliver(env, [{ endpoint: String(row.endpoint), p256dh: String(row.p256dh), auth: String(row.auth) }], { title: "KD-Agent", body: "Notifikasi berhasil. Pesan chat & broadcast akan muncul seperti ini.", tag: "tes", open: "", force: true });
	if (r.ok) return { success: true, message: "Tes terkirim. Cek notifikasi di perangkat ini." };
	return { success: false, message: r.dead.length ? "Langganan notifikasi sudah tidak berlaku. Matikan lalu aktifkan lagi." : "Layanan notifikasi browser menolak kiriman. Coba lagi sebentar." };
}
