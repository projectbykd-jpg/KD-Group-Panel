// Backup otomatis terenkripsi ke Google Drive.
//
// Alur: cron Worker (backupTick) memicu workflow GitHub Actions "backup.yml" -> runner memanggil /__backup:
//   start  -> Worker membuat SATU alamat unggah Drive (sekali pakai) + memberi kunci publik & daftar tabel D1
//   d1     -> Worker membaca satu halaman D1 dan mengembalikannya SUDAH terenkripsi
//   finish -> Worker mencocokkan ukuran & md5 file di Drive, lalu menghapus cadangan lama
// Kenapa GitHub Actions: Worker paket gratis dibatasi 50 subrequest & CPU kecil per panggilan; isi Turso tidak akan muat.
// Kenapa aman walau repo publik & CRON_KEY dipakai cron-job.org: pemegang CRON_KEY hanya mendapat data terenkripsi dan alamat
// unggah satu file, dan hanya saat cadangan memang dijadwalkan/diminta admin. Token Google tidak pernah keluar dari Worker, dan
// kunci pembukanya hanya ada di tangan pemilik (lib/backup-crypt.ts).
import { logActivity } from "./activity";
import { cleanPublicJwk, fingerprint, importPublic, seal } from "./backup-crypt";
import { readPage, readSchema, tablesOf, type Query } from "./backup-dump";
import { extractOAuthCode } from "./bot-news";
import { constEq } from "./crypto";
import { db1Gate } from "./db1-gate";
import { recordError } from "./error-log";
import { ghToken, investTurboRepo, loadIntegrations } from "./integrations";
import { getSys } from "./settings";
import { spareConfigured } from "./turso";
import { dateKeyNow, tsNow } from "./time";

const SCOPE = "https://www.googleapis.com/auth/drive.file"; // hanya file yang dibuat panel ini, bukan seluruh Drive
const REDIRECT = "http://localhost";
const FOLDER = "KD-Agent Backup";
const STUCK_MS = 90 * 60_000, RETRY_MS = 60 * 60_000, MAX_TRIES = 3, KEEP_MIN = 7, D1_PAGE = 150;

export type BackupCfg = { clientId: string; clientSecret: string; refresh: string; refreshUntil: string; email: string; folder: string; key: { kty: "RSA"; n: string; e: "AQAB" } | null; fp: string; keyAt: string; testedAt: string };
export type BackupRun = { at: string; ok: boolean; by: string; bytes?: number; rows?: number; fp?: string; file?: string; missing?: string[]; error?: string };
export type BackupState = { day: string; tries: number; tryAt: number; pending: number; by: string; run: { id: string; at: number } | null; okDay: string; okAt: string; history: BackupRun[] };
const CFG0: BackupCfg = { clientId: "", clientSecret: "", refresh: "", refreshUntil: "", email: "", folder: "", key: null, fp: "", keyAt: "", testedAt: "" };
const STATE0: BackupState = { day: "", tries: 0, tryAt: 0, pending: 0, by: "", run: null, okDay: "", okAt: "", history: [] };

async function load<T extends object>(env: Env, key: string, def: T): Promise<T> {
	const r = await env.DB.prepare(`SELECT value FROM settings WHERE key = ?`).bind(key).first<{ value: string }>();
	try { return { ...def, ...(JSON.parse(String(r?.value || "{}")) as Partial<T>) }; } catch { return { ...def }; }
}
async function save(env: Env, key: string, v: object): Promise<void> {
	await env.DB.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(key, JSON.stringify(v)).run();
}
export const loadCfg = (env: Env) => load(env, "backup_cfg", CFG0);
export const loadState = (env: Env) => load(env, "backup_state", STATE0);
export async function patchCfg(env: Env, p: Partial<BackupCfg>): Promise<BackupCfg> {
	const c = { ...(await loadCfg(env)), ...p };
	await save(env, "backup_cfg", c);
	return c;
}
export const ready = (c: BackupCfg) => !!(c.refresh && c.key);

// ---- Google ----
class DriveError extends Error {}
export function explainGoogle(status: number, raw: string): string {
	if (/invalid_grant/.test(raw)) return "Izin Google sudah mati atau dicabut. Hubungkan ulang Google Drive di Admin › Backup.";
	if (/invalid_client|unauthorized_client|deleted_client/.test(raw)) return "Client ID / Client Secret Google ditolak. Periksa lagi di Admin › Backup.";
	if (/accessNotConfigured|SERVICE_DISABLED|has not been used in project/.test(raw)) return "Google Drive API belum diaktifkan di project Google Cloud Anda. Aktifkan, tunggu 2 menit, lalu tekan TES KONEKSI.";
	if (/storageQuotaExceeded/.test(raw)) return "Ruang Google Drive penuh. Kosongkan Drive atau kecilkan lama simpan backup.";
	if (/insufficientPermissions|ACCESS_TOKEN_SCOPE_INSUFFICIENT/.test(raw)) return "Izin Google Drive belum dicentang. Hubungkan ulang dan centang izin Drive.";
	return `Google menolak (HTTP ${status}).`;
}
async function tokenCall(c: BackupCfg, extra: Record<string, string>): Promise<Record<string, unknown>> {
	const r = await fetch("https://oauth2.googleapis.com/token", { method: "POST", signal: AbortSignal.timeout(15000), headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ client_id: c.clientId, client_secret: c.clientSecret, ...extra }).toString() });
	const t = await r.text();
	if (!r.ok) throw new DriveError(explainGoogle(r.status, t));
	return JSON.parse(t) as Record<string, unknown>;
}
async function accessToken(c: BackupCfg): Promise<string> {
	if (!c.refresh) throw new DriveError("Google Drive belum dihubungkan.");
	return String((await tokenCall(c, { refresh_token: c.refresh, grant_type: "refresh_token" })).access_token);
}
async function drive(tok: string, path: string, init: RequestInit = {}): Promise<Response> {
	const r = await fetch("https://www.googleapis.com" + path, { ...init, signal: AbortSignal.timeout(20000), headers: { authorization: "Bearer " + tok, ...(init.body ? { "content-type": "application/json; charset=UTF-8" } : {}), ...(init.headers as Record<string, string>) } });
	if (!r.ok && !(init.method === "DELETE" && r.status === 404)) throw new DriveError(explainGoogle(r.status, await r.text()));
	return r;
}
export function authUrl(c: BackupCfg): string {
	if (!c.clientId || !c.clientSecret) throw new Error("Isi Client ID & Client Secret dulu.");
	return "https://accounts.google.com/o/oauth2/v2/auth?" + new URLSearchParams({ client_id: c.clientId, redirect_uri: REDIRECT, response_type: "code", scope: SCOPE, access_type: "offline", prompt: "consent" }).toString();
}
export async function connect(env: Env, input: string): Promise<void> {
	const c = await loadCfg(env), code = extractOAuthCode(input);
	if (code.length < 10) throw new Error("Kode izin Google tidak ditemukan. Tempel alamat lengkap dari address bar setelah klik Izinkan.");
	let j: Record<string, unknown>;
	try {
		j = await tokenCall(c, { code, redirect_uri: REDIRECT, grant_type: "authorization_code" });
	} catch (e) {
		throw /sudah mati/.test(String(e)) ? new Error("Kode sudah dipakai atau kedaluwarsa (berlaku beberapa menit, sekali pakai). Buka izin Google lagi.") : e;
	}
	if (!String(j.scope ?? "").split(" ").includes(SCOPE)) throw new Error("Izin Google Drive tidak dicentang. Ulangi dan centang izin Drive.");
	if (!j.refresh_token) throw new Error("Google tidak memberi izin jangka panjang. Buka izin Google lagi.");
	// refresh_token_expires_in hanya ada bila aplikasi OAuth masih "Testing": izin mati sendiri ±7 hari.
	const exp = Number(j.refresh_token_expires_in) || 0;
	await patchCfg(env, { refresh: String(j.refresh_token), refreshUntil: exp ? new Date(Date.now() + exp * 1000 + 7 * 3600_000).toISOString().slice(0, 16).replace("T", " ") : "", email: "", folder: "" });
}
/** Pastikan token hidup & folder tujuan ada (dibuat ulang bila dihapus). */
export async function checkDrive(env: Env, c0?: BackupCfg): Promise<{ cfg: BackupCfg; tok: string; free: number | null }> {
	const c = c0 ?? (await loadCfg(env)), tok = await accessToken(c);
	const about = (await (await drive(tok, "/drive/v3/about?fields=user(emailAddress),storageQuota(limit,usage)")).json()) as { user?: { emailAddress?: string }; storageQuota?: { limit?: string; usage?: string } };
	let folder = c.folder;
	if (folder) {
		const r = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(folder)}?fields=id,trashed`, { headers: { authorization: "Bearer " + tok }, signal: AbortSignal.timeout(15000) });
		if (r.status === 404 || (r.ok && ((await r.json()) as { trashed?: boolean }).trashed)) folder = "";
		else if (!r.ok) throw new DriveError(explainGoogle(r.status, await r.text()));
	}
	if (!folder) folder = String(((await (await drive(tok, "/drive/v3/files?fields=id", { method: "POST", body: JSON.stringify({ name: FOLDER, mimeType: "application/vnd.google-apps.folder" }) })).json()) as { id: string }).id);
	const email = String(about.user?.emailAddress ?? "");
	const cfg = folder !== c.folder || email !== c.email ? await patchCfg(env, { folder, email }) : c;
	const lim = Number(about.storageQuota?.limit) || 0;
	return { cfg, tok, free: lim ? Math.max(0, lim - Number(about.storageQuota?.usage || 0)) : null };
}

// ---- Jadwal ----
export async function isDue(env: Env, s: BackupState, now = Date.now()): Promise<boolean> {
	const day = dateKeyNow(), hour = new Date(now + 7 * 3600_000).getUTCHours();
	if ((await getSys(env, "sys_backup_enabled")) !== 1 || s.okDay === day || hour < (await getSys(env, "sys_backup_hour"))) return false;
	return s.day !== day || (s.tries < MAX_TRIES && now - s.tryAt > RETRY_MS);
}
async function fail(env: Env, s: BackupState, error: string): Promise<BackupState> {
	const n = { ...s, pending: 0, run: null, history: [{ at: tsNow(), ok: false, by: s.by, error }, ...s.history].slice(0, 15) };
	await save(env, "backup_state", n);
	await logActivity(env, s.by || "SISTEM", "BACKUP", error, "GAGAL");
	await recordError(env, { source: "cron", loc: "backup google drive", message: "Backup gagal: " + error }, { force: true });
	return n;
}
/** Catat percobaan lalu picu workflow. Melempar bila GitHub menolak (sudah dicatat sebagai gagal). */
export async function dispatchBackup(env: Env, by: string): Promise<void> {
	await loadIntegrations(env);
	const s = await loadState(env), now = Date.now(), day = dateKeyNow();
	if (s.run || (s.pending && now - s.pending < STUCK_MS)) throw new Error("Backup sedang berjalan. Tunggu sampai selesai.");
	const n: BackupState = { ...s, day, tries: (s.day === day ? s.tries : 0) + (by ? 0 : 1), tryAt: now, pending: now, by, run: null };
	await save(env, "backup_state", n);
	let why = "";
	if (!ghToken(env)) why = "Token GitHub belum diisi di Admin › Integrasi.";
	else {
		try {
			const r = await fetch(`https://api.github.com/repos/${investTurboRepo(env)}/actions/workflows/backup.yml/dispatches`, { method: "POST", signal: AbortSignal.timeout(15000), headers: { authorization: `Bearer ${ghToken(env)}`, accept: "application/vnd.github+json", "user-agent": "daygroup-panel" }, body: JSON.stringify({ ref: "main" }) });
			if (r.status !== 204) why = `GitHub menolak memulai backup (HTTP ${r.status}). Periksa Token GitHub di Admin › Integrasi.`;
		} catch { why = "GitHub tidak bisa dihubungi."; }
	}
	if (why) { await fail(env, n, why); throw new Error(why); }
}
/** Cron 5 menit. Belum disiapkan = hanya 1 baca D1. */
export async function backupTick(env: Env): Promise<string> {
	if (!ready(await loadCfg(env))) return "off";
	const s = await loadState(env), since = s.run?.at || s.pending;
	if (since) {
		if (Date.now() - since < STUCK_MS) return "wait";
		await fail(env, s, s.run ? "Backup berhenti di tengah jalan." : "GitHub Actions tidak menjalankan backup.");
		return "stuck";
	}
	if (!(await isDue(env, s))) return "idle";
	await dispatchBackup(env, "").catch(() => {}); // sudah dicatat di dalamnya
	return "sent";
}

// ---- Dipanggil runner GitHub Actions ----
const d1Query = (env: Env): Query => async (sql, args = []) => ((await env.DB.prepare(sql).bind(...args).all<Record<string, unknown>>()).results ?? []);
const json = (o: unknown, status = 200) => Response.json(o, { status });

export async function backupRequest(req: Request, env: Env): Promise<Response> {
	const auth = req.headers.get("authorization") ?? "";
	if (req.method !== "POST" || !env.CRON_KEY || !constEq(auth, "Bearer " + env.CRON_KEY)) return json({ ok: false }, 401);
	const b = (await req.json().catch(() => ({}))) as Record<string, unknown>;
	const cfg = await loadCfg(env), s = await loadState(env);
	if (!ready(cfg) || !cfg.key) return json({ ok: true, skip: "belum disiapkan" });
	const pub = { kty: cfg.key.kty, n: cfg.key.n, e: cfg.key.e };

	if (b.op === "start") {
		if (s.run && Date.now() - s.run.at < STUCK_MS) return json({ ok: true, skip: "sedang berjalan" });
		if (!s.pending && !(await isDue(env, s))) return json({ ok: true, skip: "belum waktunya" });
		const day = dateKeyNow(), id = crypto.randomUUID();
		const n: BackupState = { ...s, day, tries: s.pending ? s.tries : (s.day === day ? s.tries : 0) + 1, tryAt: Date.now(), pending: 0, run: { id, at: Date.now() } };
		await save(env, "backup_state", n);
		try {
			const d = await checkDrive(env, cfg), at = tsNow();
			const name = `KD-Agent_${at.slice(0, 16).replace(" ", "_").replace(":", "")}_kunci-${cfg.fp}.kdbak`;
			const up = await drive(d.tok, "/upload/drive/v3/files?uploadType=resumable&fields=id", { method: "POST", body: JSON.stringify({ name, parents: [d.cfg.folder], mimeType: "application/octet-stream" }) });
			const upload = up.headers.get("location");
			if (!upload) throw new Error("Google tidak memberi alamat unggah.");
			const schema = await readSchema(d1Query(env));
			return json({ ok: true, id, at, fp: cfg.fp, pub, upload, tables: tablesOf(schema).map((t) => t.name), news: !spareConfigured(env) || (await db1Gate(env)).open });
		} catch (e) {
			await fail(env, n, e instanceof Error ? e.message : String(e));
			return json({ ok: false, error: "gagal memulai (rincian di panel)" }, 502);
		}
	}
	if (!s.run || b.id !== s.run.id) return json({ ok: false, error: "sesi backup tidak dikenal" }, 409);
	const id = s.run.id;

	if (b.op === "schema" || b.op === "d1") {
		const seq = Number(b.seq), schema = await readSchema(d1Query(env));
		if (!Number.isSafeInteger(seq) || seq < 0) return json({ ok: false }, 400);
		const key = await importPublic(pub);
		if (b.op === "schema") return new Response((await seal(key, id, seq, { kind: "schema", db: "d1", items: schema })) as BodyInit);
		const t = tablesOf(schema).find((x) => x.name === b.table);
		if (!t) return json({ ok: false, error: "tabel tidak dikenal" }, 400);
		const p = await readPage(d1Query(env), "d1", t, String(b.after ?? ""), Math.min(D1_PAGE, Math.max(10, Number(b.limit) || D1_PAGE)));
		return new Response((await seal(key, id, seq, p.block)) as BodyInit, { headers: { "x-rows": String(p.block.rows.length), "x-next": p.next } });
	}
	if (b.op === "fail") {
		await fail(env, s, "Proses di GitHub Actions gagal: " + String(b.error ?? "").replace(/https?:\/\/\S+/g, "[alamat]").slice(0, 200));
		return json({ ok: true });
	}
	if (b.op === "finish") {
		try {
			const tok = await accessToken(cfg), file = String(b.file ?? "");
			if (!/^[\w-]{10,100}$/.test(file)) throw new Error("File di Drive tidak dikenal.");
			const f = (await (await drive(tok, `/drive/v3/files/${file}?fields=size,md5Checksum,trashed`)).json()) as { size?: string; md5Checksum?: string; trashed?: boolean };
			if (f.trashed || Number(f.size) !== Number(b.bytes) || !f.md5Checksum || f.md5Checksum !== b.md5) throw new Error("File di Google Drive tidak sama dengan yang dikirim.");
			const missing = (Array.isArray(b.missing) ? b.missing : []).map(String).slice(0, 5);
			const run: BackupRun = { at: tsNow(), ok: true, by: s.by, bytes: Number(f.size), rows: Number(b.rows) || 0, fp: cfg.fp, file, missing };
			await save(env, "backup_state", { ...s, run: null, pending: 0, okDay: dateKeyNow(), okAt: run.at, history: [run, ...s.history].slice(0, 15) });
			await logActivity(env, s.by || "SISTEM", "BACKUP", `Tersimpan di Google Drive (${(run.bytes! / 1048576).toFixed(1)} MB, ${run.rows} baris)${missing.length ? "; tidak ikut: " + missing.join(", ") : ""}`, "BERHASIL");
			await pruneDrive(env, tok, cfg.folder).catch((e) => recordError(env, { source: "cron", loc: "backup google drive", message: "Hapus backup lama gagal: " + (e instanceof Error ? e.message : e), level: "warn" }));
			return json({ ok: true });
		} catch (e) {
			await fail(env, s, e instanceof Error ? e.message : String(e));
			return json({ ok: false, error: "verifikasi gagal (rincian di panel)" }, 502);
		}
	}
	return json({ ok: false }, 400);
}
/** Buang cadangan lewat masa simpan, tapi KEEP_MIN terbaru selalu disimpan berapa pun umurnya. */
async function pruneDrive(env: Env, tok: string, folder: string): Promise<void> {
	const q = encodeURIComponent(`'${folder}' in parents and trashed = false`), cut = Date.now() - (await getSys(env, "sys_backup_keep_days")) * 86400_000;
	const l = (await (await drive(tok, `/drive/v3/files?q=${q}&orderBy=createdTime desc&pageSize=1000&fields=files(id,name,createdTime)`)).json()) as { files?: { id: string; name: string; createdTime: string }[] };
	const old = (l.files ?? []).filter((f) => f.name.endsWith(".kdbak")).slice(KEEP_MIN).filter((f) => Date.parse(f.createdTime) < cut);
	for (const f of old.slice(0, 20)) await drive(tok, `/drive/v3/files/${f.id}`, { method: "DELETE" });
}
export async function setKey(env: Env, jwk: unknown): Promise<BackupCfg> {
	const key = cleanPublicJwk(jwk);
	if (!key) throw new Error("Kunci tidak valid.");
	return patchCfg(env, { key, fp: await fingerprint(key.n), keyAt: tsNow() });
}
