import { createClient } from "@libsql/client";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const turso = vi.hoisted(() => ({ current: null as null | { d1: unknown } }));
vi.mock("../src/lib/turso", async (o) => ({ ...(await o<object>()), getTurso: () => turso.current!.d1, tursoGeneration: () => 0, spareConfigured: () => true }));

import { adminBackup } from "../src/api/backup";
import { checkLogin } from "../src/api/auth";
import { check, newKey, readKey } from "../src/browser/backup-tools";
import { selectKnowledge } from "../src/lib/assistant-kb";
import { backupRequest, backupTick, loadCfg, loadState, patchCfg, setKey } from "../src/lib/backup";
import { cleanPublicJwk, fileHeader, importPublic, seal } from "../src/lib/backup-crypt";
import { hashPassword } from "../src/lib/crypto";
import { resetIntegrationsCache } from "../src/lib/integrations";
import { resetSysCache } from "../src/lib/settings";
import { fakeEnv, fakeTurso } from "./helpers/fake-env";

// Backup dijalankan utuh: skrip runner ASLI -> /__backup ASLI -> Google Drive tiruan -> dibuka & dipulihkan ke SQLite, lalu dibandingkan.
type Any = Record<string, any>; // eslint-disable-line
let ctx: ReturnType<typeof fakeEnv>, dir: string, srv: Server, base: string, admin: string;
let files: Record<string, { name: string; at: string; body: Buffer }>, google: { token: number; scope: string; md5: string; dispatch: number; calls: string[] };
const KEY = "kunci-cron-uji";
const call = (body: object, key = KEY) => backupRequest(new Request("https://p/__backup", { method: "POST", headers: { authorization: "Bearer " + key }, body: JSON.stringify(body) }), ctx.env);
const run = (script: string, args: string[] = [], env: Record<string, string> = {}) => new Promise<{ code: number; out: string }>((ok) => execFile(process.execPath, ["--import", "tsx", "scripts/" + script, ...args], { encoding: "utf8", env: { PATH: process.env.PATH!, NO_PROXY: "*", ...env } as unknown as NodeJS.ProcessEnv }, (e, o, x) => ok({ code: e ? Number(e.code) || 1 : 0, out: o + x })));
const runner = (extra = {}) => run("backup-run.mts", [], { PANEL_URL: base, CRON_KEY: KEY, TURSO_URL: "file:" + join(dir, "news.db"), TURSO_TOKEN: "x", TURSO_SPARE_URL: "file:" + join(dir, "panel.db"), TURSO_SPARE_TOKEN: "x", ...extra });
const ok = async (p: Promise<unknown>) => { const r = (await p) as Any; expect(r.success, r.message).toBe(true); return r; };

beforeEach(async () => {
	ctx = fakeEnv(); turso.current = fakeTurso(); resetSysCache(); resetIntegrationsCache();
	Object.assign(ctx.env as unknown as Any, { CRON_KEY: KEY, GH_TOKEN: "gh-uji-token-panjang-sekali" });
	dir = mkdtempSync(join(tmpdir(), "kdbak-")); files = {}; google = { token: 200, scope: "https://www.googleapis.com/auth/drive.file", md5: "", dispatch: 204, calls: [] };
	srv = createServer(async (q, a) => {
		const parts: Buffer[] = []; for await (const c of q) parts.push(c as Buffer); const body = Buffer.concat(parts);
		if (q.url!.startsWith("/unggah/")) { const id = q.url!.slice(8); files[id].body = body; return void a.end(JSON.stringify({ id })); }
		const r = await backupRequest(new Request(base + q.url, { method: q.method, headers: q.headers as Record<string, string>, body: new Uint8Array(body) }), ctx.env);
		a.writeHead(r.status, Object.fromEntries(r.headers)); a.end(Buffer.from(await r.arrayBuffer()));
	});
	await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
	base = "http://127.0.0.1:" + (srv.address() as AddressInfo).port;
	vi.stubGlobal("fetch", async (u: string, i: RequestInit = {}) => {
		const url = new URL(u), m = i.method ?? "GET"; google.calls.push(m + " " + url.host + url.pathname);
		if (url.host === "api.github.com") return new Response(null, { status: google.dispatch });
		if (url.host === "oauth2.googleapis.com") return google.token === 200 ? Response.json({ access_token: "a", refresh_token: "r-baru", scope: google.scope }) : Response.json({ error: "invalid_grant" }, { status: 400 });
		if (url.pathname.endsWith("/about")) return Response.json({ user: { emailAddress: "pemilik@contoh.test" }, storageQuota: { limit: "100", usage: "1" } });
		if (url.pathname.startsWith("/upload/")) { const id = "berkas-drive-" + Object.keys(files).length; files[id] = { name: JSON.parse(String(i.body)).name, at: new Date().toISOString(), body: Buffer.alloc(0) }; return new Response("{}", { headers: { location: base + "/unggah/" + id } }); }
		if (m === "POST") return Response.json({ id: "folder-drive-1" });
		if (url.pathname === "/drive/v3/files") return Response.json({ files: Object.entries(files).map(([id, f]) => ({ id, name: f.name, createdTime: f.at })).sort((x, y) => y.createdTime.localeCompare(x.createdTime)) });
		const id = url.pathname.split("/").pop()!;
		if (m === "DELETE") { delete files[id]; return new Response(null, { status: 204 }); }
		return id.startsWith("folder") ? Response.json({ id, trashed: false }) : Response.json({ size: String(files[id].body.length), md5Checksum: google.md5 || createHash("md5").update(files[id].body).digest("hex") });
	});
	ctx.db.prepare(`INSERT INTO users (username, username_lc, password_hash, role, status) VALUES ('Boss','boss',?,'ADMIN','AKTIF')`).run(await hashPassword("pw-123"));
	admin = ((await checkLogin(ctx.env, "Boss", "pw-123", "")) as { sessionToken: string }).sessionToken;
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); srv.close(); rmSync(dir, { recursive: true, force: true }); });

async function siap() {
	const k = await newKey();
	await ok(adminBackup(ctx.env, admin, "client", { id: "1234567890-abc.apps.googleusercontent.com", secret: "rahasia-client" }));
	await ok(adminBackup(ctx.env, admin, "connect", { code: "http://localhost/?code=4/0Aabcdefghijkl&scope=x" }));
	await ok(adminBackup(ctx.env, admin, "key", { jwk: k.pub }));
	return k;
}
const dump = (d: DatabaseSync, t: string) => d.prepare(`SELECT * FROM "${t}" ORDER BY rowid`).all().map((r) => ({ ...r }));

describe("backup ke Google Drive", () => {
	it("utuh dari awal sampai pulih: semua database, semua jenis nilai, lalu dipulihkan identik", async () => {
		const k = await siap();
		for (let i = 0; i < 340; i++) ctx.db.prepare(`INSERT INTO activity_log (ts, username, action, status, detail, content) VALUES ('2027-01-01', 'u', 'A', 'INFO', ?, ?)`).run(`baris ${i} 'kutip' "dua" ; -- 😀\nbaru`, i % 7 ? "" : "nol\u0000di tengah");
		const p = createClient({ url: "file:" + join(dir, "panel.db") });
		await p.executeMultiple(`CREATE TABLE "aneh ""nama" (id INTEGER PRIMARY KEY AUTOINCREMENT, t TEXT, r REAL, b BLOB, besar INTEGER); CREATE TABLE peta (k TEXT, v TEXT, PRIMARY KEY (k)) WITHOUT ROWID; CREATE INDEX ix_r ON "aneh ""nama"(r); CREATE TABLE kosong (x);`);
		for (let i = 0; i < 450; i++) await p.execute({ sql: `INSERT INTO "aneh ""nama" (t, r, b, besar) VALUES (?, ?, ?, ?)`, args: [i % 3 ? "x'" + i : null, i / 7, new Uint8Array([i % 256, 0, 255]), 9007199254740993n + BigInt(i)] });
		for (let i = 0; i < 410; i++) await p.execute({ sql: `INSERT INTO peta VALUES (?, ?)`, args: ["k" + i, "RAHASIA-ISI-" + i] });
		const nw = createClient({ url: "file:" + join(dir, "news.db") });
		await nw.executeMultiple(`CREATE TABLE bot_kv (k TEXT PRIMARY KEY, v TEXT); INSERT INTO bot_kv VALUES ('a', 'b'); CREATE TABLE bukan_news (x); INSERT INTO bukan_news VALUES (1);`);

		await ok(adminBackup(ctx.env, admin, "now", {}));
		const r = await runner();
		expect(r.code, r.out).toBe(0);
		expect(r.out).not.toMatch(/unggah\/berkas|activity_log|RAHASIA/); // log Actions publik
		const s = await loadState(ctx.env), f = files["berkas-drive-0"];
		expect(s).toMatchObject({ run: null, pending: 0 }); expect(s.history[0]).toMatchObject({ ok: true, by: "Boss", missing: [], fp: k.fp });
		expect(f.name).toContain(k.fp); expect(f.body.includes("RAHASIA") || f.body.includes("users")).toBe(false);

		writeFileSync(join(dir, "b.kdbak"), f.body); writeFileSync(join(dir, "k.json"), k.file);
		const out = join(dir, "pulih"), rr = await run("backup-restore.mts", [join(dir, "b.kdbak"), join(dir, "k.json"), out]);
		expect(rr.code, rr.out).toBe(0); expect(rr.out).toContain("Utuh");
		const d1 = new DatabaseSync(join(out, "d1.sqlite")), t2 = new DatabaseSync(join(out, "turso2.sqlite")), t1 = new DatabaseSync(join(out, "turso1.sqlite"));
		for (const t of ["users", "site_accounts"]) expect(dump(d1, t), t).toEqual(dump(ctx.db, t));
		const logs = (d: DatabaseSync) => d.prepare(`SELECT * FROM activity_log WHERE action = 'A' ORDER BY id`).all().map((x) => ({ ...x }));
		expect(logs(d1)).toHaveLength(340); expect(logs(d1)).toEqual(logs(ctx.db));
		expect(dump(d1, "sessions")).toEqual([]);
		const big = (d: DatabaseSync) => { const q = d.prepare(`SELECT * FROM "aneh ""nama" ORDER BY id`); q.setReadBigInts(true); return q.all().map((x) => ({ ...x })); };
		expect(big(t2)).toHaveLength(450); expect(big(t2)).toEqual(big(new DatabaseSync(join(dir, "panel.db"))));
		expect(t2.prepare(`SELECT COUNT(*) n FROM peta`).get()).toEqual({ n: 410 });
		expect(t2.prepare(`SELECT name FROM sqlite_master WHERE name = 'ix_r'`).get()).toBeTruthy();
		expect(t1.prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`).all().map((x) => x.name)).toEqual(["bot_kv"]);

		// uji pemulihan di browser memakai kode yang sama
		const kk = await readKey(k.file), ab = (b: Buffer) => new Uint8Array(b).buffer as ArrayBuffer, c = await check(ab(f.body), kk.jwk);
		expect(c.rows).toBe(s.history[0].rows); expect(Object.keys(c.sql)).toEqual(["d1", "turso2", "turso1"]);
		await expect(check(ab(f.body), (await readKey((await newKey()).file)).jwk)).rejects.toThrow(/Kunci tidak cocok/);
		await expect(check(ab(f.body.subarray(0, f.body.length - 9)), kk.jwk)).rejects.toThrow(/terpotong/);
		const rusak = Buffer.from(f.body); rusak[Math.floor(rusak.length / 2)] ^= 1;
		await expect(check(ab(rusak), kk.jwk)).rejects.toThrow();

		// hari yang sama: jadwal cadangan GitHub tidak membuat backup kedua
		expect((await runner()).out).toContain("belum waktunya");
		expect(Object.keys(files)).toHaveLength(1);
	}, 60_000);

	it("blok hilang atau tertukar ketahuan", async () => {
		const k = await newKey(), pub = await importPublic(k.pub as never), jwk = (await readKey(k.file)).jwk, h = fileHeader({ id: "i", fp: k.fp, at: "t" });
		const a = await seal(pub, "i", 0, { kind: "rows", db: "d", table: "t", cols: ["x"], rows: [[1]] }), b = await seal(pub, "i", 1, { kind: "rows", db: "d", table: "t", cols: ["x"], rows: [[2]] });
		const end = (seq: number, blocks: number, n: number) => seal(pub, "i", seq, { kind: "end", blocks, counts: { "d.t": n }, missing: [] });
		const buka = (...p: Uint8Array[]) => check(new Uint8Array(Buffer.concat([h, ...p])).buffer, jwk);
		expect((await buka(a, b, await end(2, 2, 2))).rows).toBe(2);
		await expect(buka(b, a, await end(2, 2, 2))).rejects.toThrow();
		await expect(buka(a, await end(1, 1, 2))).rejects.toThrow(/Jumlah baris/);
		await expect(buka(a, b)).rejects.toThrow(/terpotong/);
	});

	it("CRON_KEY saja tidak cukup untuk memicu atau membaca; kunci pribadi & token tidak pernah keluar", async () => {
		expect((await call({ op: "start" }, "salah")).status).toBe(401);
		expect(await (await call({ op: "start" })).json()).toMatchObject({ skip: "belum disiapkan" });
		const k = await siap();
		await patchCfg(ctx.env, {}); ctx.db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('sys_backup_enabled', '0')`).run(); resetSysCache();
		expect(await (await call({ op: "start" })).json()).toMatchObject({ skip: "belum waktunya" });
		expect((await call({ op: "d1", id: "x", seq: 0, table: "users" })).status).toBe(409);
		const v = JSON.stringify(await adminBackup(ctx.env, admin, "get", {}));
		expect(v).not.toContain("rahasia-client"); expect(v).not.toContain("r-baru");
		expect(cleanPublicJwk((await readKey(k.file)).jwk)).toBeNull(); // JWK pribadi ditolak
		await expect(setKey(ctx.env, { kty: "RSA", n: "pendek", e: "AQAB" })).rejects.toThrow();
		await ok(adminBackup(ctx.env, admin, "now", {}));
		const st = (await (await call({ op: "start" })).json()) as Any;
		expect(JSON.stringify(st)).not.toMatch(/rahasia-client|r-baru/); expect(st.tables).not.toContain("sessions");
		expect((await call({ op: "d1", id: st.id, seq: 1, table: "sessions" })).status).toBe(400);
		expect(Buffer.from(await (await call({ op: "d1", id: st.id, seq: 1, table: "users" })).arrayBuffer()).includes("Boss")).toBe(false);
	});

	it("bukan admin ditolak; izin Drive tidak dicentang ditolak", async () => {
		ctx.db.prepare(`INSERT INTO users (username, username_lc, password_hash, role, status) VALUES ('Op','op',?,'OPERATOR','AKTIF')`).run(await hashPassword("pw-123"));
		const op = ((await checkLogin(ctx.env, "Op", "pw-123", "")) as { sessionToken: string }).sessionToken;
		await expect(adminBackup(ctx.env, op, "get", {})).rejects.toThrow();
		await ok(adminBackup(ctx.env, admin, "client", { id: "1234567890-abc.apps.googleusercontent.com", secret: "rahasia-client" }));
		google.scope = "openid";
		await expect(adminBackup(ctx.env, admin, "connect", { code: "http://localhost/?code=4/0Aabcdefghijkl" })).rejects.toThrow(/tidak dicentang/);
		expect((await loadCfg(ctx.env)).refresh).toBe("");
	});

	it("jadwal: sekali sehari sesudah jamnya, gagal dicoba ulang maksimal 3x, macet ketahuan, semua kegagalan tercatat", async () => {
		expect(await backupTick(ctx.env)).toBe("off");
		await siap();
		const T = Date.parse("2027-03-01T19:00:00Z"); vi.useFakeTimers({ toFake: ["Date"], now: T }); // 02:00 WIB tgl 2
		 resetSysCache();
		const jam = async (h: number) => { vi.setSystemTime(T + h * 3600_000); resetSysCache(); return backupTick(ctx.env); };
		expect(await jam(0)).toBe("idle");
		expect(await jam(1.1)).toBe("sent");
		expect(await jam(1.5)).toBe("wait");
		expect(await jam(3)).toBe("stuck"); // GitHub tidak pernah memanggil balik
		google.dispatch = 401;
		expect(await jam(3.1)).toBe("sent"); expect(await jam(3.5)).toBe("idle"); expect(await jam(4.2)).toBe("sent"); expect(await jam(6)).toBe("idle");
		const s = await loadState(ctx.env);
		expect(s.tries).toBe(3); expect(s.history.map((h) => h.ok)).toEqual([false, false, false]); expect(s.history[0].error).toContain("HTTP 401");
		expect(ctx.db.prepare(`SELECT COUNT(*) n FROM activity_log WHERE action = 'BACKUP' AND status = 'GAGAL'`).get()).toEqual({ n: 3 });
		google.dispatch = 204;
		expect(await jam(25.1)).toBe("sent"); // hari berikutnya mulai lagi
	});

	it("izin Google mati atau file di Drive berbeda = gagal dan tidak dianggap sudah backup", async () => {
		await siap(); await ok(adminBackup(ctx.env, admin, "now", {}));
		google.token = 400;
		expect((await call({ op: "start" })).status).toBe(502);
		expect((await loadState(ctx.env)).history[0].error).toContain("Hubungkan ulang");
		google.token = 200; google.md5 = "beda";
		await ok(adminBackup(ctx.env, admin, "now", {}));
		const r = await runner({ TURSO_URL: "file:" + join(dir, "n2.db"), TURSO_SPARE_URL: "file:" + join(dir, "p2.db") });
		expect(r.code).toBe(1);
		const s = await loadState(ctx.env);
		expect(s.history[0].error).toContain("tidak sama"); expect(s.okDay).toBe("");
	}, 30_000);

	it("file lama dihapus sesuai masa simpan, 7 terbaru selalu disimpan", async () => {
		const k = await siap(); void k;
		for (let i = 0; i < 12; i++) files["lama-drive-00" + i] = { name: `x${i}.kdbak`, at: new Date(Date.now() - (40 + i) * 86400_000).toISOString(), body: Buffer.alloc(0) };
		files["bukan-backup-1"] = { name: "foto.jpg", at: "2020-01-01T00:00:00Z", body: Buffer.alloc(0) };
		await ok(adminBackup(ctx.env, admin, "now", {}));
		expect((await runner({ TURSO_URL: "file:" + join(dir, "n2.db"), TURSO_SPARE_URL: "file:" + join(dir, "p2.db") })).code).toBe(0);
		expect(Object.values(files).filter((f) => f.name.endsWith(".kdbak"))).toHaveLength(7);
		expect(files["bukan-backup-1"]).toBeTruthy();
	}, 30_000);

	it("asisten paham & workflow tidak membocorkan", () => {
		for (const [q, t] of [["cara backup ke google drive", "HUBUNGKAN"], ["backup gagal terus kenapa", "In production"], ["cara pulihkan backup", "UNDUH .SQL"]]) expect(selectKnowledge(q), q).toContain(t);
		const y = readFileSync("../.github/workflows/backup.yml", "utf8");
		expect(y).not.toMatch(/upload-artifact|pull_request/);
	});
});
