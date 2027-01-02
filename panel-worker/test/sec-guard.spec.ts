import { beforeEach, describe, expect, it, vi } from "vitest";

const turso = vi.hoisted(() => ({ current: null as null | { d1: unknown; raw: import("node:sqlite").DatabaseSync }, gen: 0 }));
vi.mock("../src/lib/turso", async (orig) => ({ ...(await orig<typeof import("../src/lib/turso")>()), getTurso: () => turso.current!.d1, tursoGeneration: () => turso.gen }));

import { adminRevokeSessions } from "../src/api/admin";
import { hashPassword } from "../src/lib/crypto";
import { resetSecGuard, uaFamily, uaLabel } from "../src/lib/sec-guard";
import { resetSysCache } from "../src/lib/settings";
import { fakeD1, fakeEnv } from "./helpers/fake-env";

// Alur NYATA lewat pintu masuk Worker (POST /api), karena penjagaan ada di sana -- bukan di handler satu per satu.
type Worker = { fetch: (r: Request, e: Env, c: { waitUntil: (p: Promise<unknown>) => void; passThroughOnException: () => void }) => Promise<Response> };
let worker: Worker;
let ctx: ReturnType<typeof fakeEnv>;
const waits: Promise<unknown>[] = [];
const exec = { waitUntil: (p: Promise<unknown>) => void waits.push(p), passThroughOnException: () => {} };

const CHROME_WIN = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
interface Client { ua?: string; cookie?: string; country?: string; asn?: number; ip?: string }
const office: Client = { ua: CHROME_WIN, country: "ID", asn: 7713, ip: "36.1.2.3" };

async function call(action: string, body: Record<string, unknown>, c: Client = office) {
	const headers: Record<string, string> = { "content-type": "application/json", "user-agent": c.ua ?? "", "cf-connecting-ip": c.ip ?? "" };
	if (c.cookie) headers.cookie = c.cookie;
	const req = new Request("https://panel.test/api", { method: "POST", headers, body: JSON.stringify({ action, ...body }) });
	Object.defineProperty(req, "cf", { value: { country: c.country, asn: c.asn, asOrganization: c.asn ? "ISP " + c.asn : "" } });
	const res = await worker.fetch(req, ctx.env, exec);
	await Promise.all(waits.splice(0));
	return { res, data: (await res.json()) as Record<string, unknown> };
}
async function login(user: string, pw: string, c: Client = office) {
	const { res, data } = await call("checkLogin", { username: user, password: pw }, c);
	const sc = res.headers.get("set-cookie") ?? "";
	return { token: String(data.sessionToken ?? ""), setCookie: sc, cookie: sc.split(";")[0], data };
}
const resume = (token: string, c: Client) => call("resumeSession", { token }, c).then((x) => x.data);
const logs = () => ctx.db.prepare(`SELECT username, action, status, detail FROM activity_log WHERE action = 'KEAMANAN' ORDER BY id`).all() as { username: string; status: string; detail: string }[];
const sessionCount = () => Number((ctx.db.prepare(`SELECT COUNT(*) n FROM sessions`).get() as { n: number }).n);
const setSys = (k: string, v: number) => ctx.db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`).run(k, String(v));

beforeEach(async () => {
	resetSysCache();
	resetSecGuard();
	turso.current = fakeD1([]);
	turso.gen++;
	ctx = fakeEnv();
	worker = (await import("../src/index")).default as unknown as Worker;
	for (const [u, r] of [["Boss", "ADMIN"], ["Rudi", "OPERATOR"]]) {
		ctx.db.prepare(`INSERT INTO users (username, username_lc, password_hash, role, status, websites) VALUES (?, ?, ?, ?, 'AKTIF', '[]')`).run(u, u.toLowerCase(), await hashPassword("pw-" + u.toLowerCase() + "-123"), r);
	}
});

describe("kunci perangkat saat login", () => {
	it("login memasang cookie kd_dev HttpOnly + Secure + SameSite=Strict; database hanya menyimpan sidik jarinya", async () => {
		const a = await login("Rudi", "pw-rudi-123");
		expect(a.token).toMatch(/^dg_/);
		expect(a.setCookie).toMatch(/^kd_dev=[0-9a-f]{64}; Path=\/; Max-Age=\d+; HttpOnly; Secure; SameSite=Strict$/);
		const row = ctx.db.prepare(`SELECT dev_hash, country, asn, ip FROM session_bind WHERE token = ?`).get(a.token) as Record<string, unknown>;
		expect(row.dev_hash).toMatch(/^[0-9a-f]{64}$/);
		expect(a.cookie).not.toContain(String(row.dev_hash)); // yang tersimpan hash, bukan kunci aslinya
		expect(row).toMatchObject({ country: "ID", asn: 7713, ip: "36.1.2.3" });
		expect((await resume(a.token, { ...office, cookie: a.cookie })).success).toBe(true);
	});

	it("login gagal tidak memasang cookie apa pun", async () => {
		const a = await login("Rudi", "salah");
		expect(a.data.success).toBe(false);
		expect(a.setCookie).toBe("");
	});
});

describe("token curian dipakai dari luar", () => {
	it("token tanpa kunci perangkat (disalin ke browser/proxy lain) -> ditolak, sesinya DICABUT, tercatat", async () => {
		const a = await login("Rudi", "pw-rudi-123");
		const thief = await resume(a.token, { ua: CHROME_WIN, country: "ID", asn: 7713 }); // UA & jaringan sama, tapi tanpa cookie
		expect(thief.success).toBe(false);
		expect(String(thief.message)).toMatch(/telah berakhir demi keamanan.*kunci perangkat/);
		// sesi asli ikut mati (token dianggap bocor) -> pemiliknya login ulang, pencuri tidak bisa mencoba lagi
		expect((await resume(a.token, { ...office, cookie: a.cookie })).success).toBe(false);
		expect(logs().map((l) => [l.username, l.status])).toEqual([["Rudi", "DIBLOKIR"]]);
	});

	it("kunci perangkat palsu / milik browser lain -> ditolak", async () => {
		const a = await login("Rudi", "pw-rudi-123");
		const b = await login("Boss", "pw-boss-123");
		expect((await resume(a.token, { ...office, cookie: b.cookie })).success).toBe(false);
		expect((await resume(b.token, { ...office, cookie: "kd_dev=" + "0".repeat(64) })).success).toBe(false);
	});

	it("negara berbeda (proxy luar negeri) -> ditolak; bisa dimatikan di Pengaturan Sistem", async () => {
		const a = await login("Rudi", "pw-rudi-123");
		const r = await resume(a.token, { ...office, cookie: a.cookie, country: "SG" });
		expect(String(r.message)).toMatch(/negara berubah \(ID → SG\)/);
		setSys("sys_sec_lock_country", 0);
		setSys("sys_sec_lock_network", 0);
		resetSysCache();
		const b = await login("Rudi", "pw-rudi-123");
		expect((await resume(b.token, { ...b, ...office, cookie: b.cookie, country: "SG", asn: 999 })).success).toBe(true);
	});

	it("jaringan (ASN) berbeda -> ditolak; IP berbeda dalam jaringan sama tetap boleh (kunci IP mati bawaan)", async () => {
		const a = await login("Rudi", "pw-rudi-123");
		expect((await resume(a.token, { ...office, cookie: a.cookie, ip: "36.1.9.9" })).success).toBe(true);
		const r = await resume(a.token, { ...office, cookie: a.cookie, asn: 45727 });
		expect(String(r.message)).toMatch(/jaringan internet berubah/);
	});

	it("kunci IP (opsional) menolak IP lain", async () => {
		setSys("sys_sec_lock_ip", 1);
		resetSysCache();
		const a = await login("Rudi", "pw-rudi-123");
		expect(String((await resume(a.token, { ...office, cookie: a.cookie, ip: "36.1.9.9" })).message)).toMatch(/alamat IP berubah/);
	});

	it("update versi browser tidak menendang user; ganti jenis browser/OS ditolak", async () => {
		const a = await login("Rudi", "pw-rudi-123");
		expect((await resume(a.token, { ...office, cookie: a.cookie, ua: CHROME_WIN.replace("131.0.0.0", "133.0.6943.54") })).success).toBe(true);
		const r = await resume(a.token, { ...office, cookie: a.cookie, ua: "Mozilla/5.0 (X11; Linux x86_64) Firefox/128.0" });
		expect(String(r.message)).toMatch(/jenis browser\/perangkat berubah/);
	});

	it("WebSocket /ws juga dijaga", async () => {
		const a = await login("Rudi", "pw-rudi-123");
		const env = { ...ctx.env, HUB: { idFromName: () => "x", get: () => ({ fetch: async () => new Response("ok") }) } } as unknown as Env;
		const ws = (cookie?: string) => {
			const h: Record<string, string> = { upgrade: "websocket", "sec-websocket-protocol": "kd, t." + a.token, "user-agent": CHROME_WIN };
			if (cookie) h.cookie = cookie;
			const req = new Request("https://panel.test/ws", { headers: h });
			Object.defineProperty(req, "cf", { value: { country: "ID", asn: 7713 } });
			return worker.fetch(req, env, exec);
		};
		expect((await ws(a.cookie)).status).toBe(200);
		expect((await ws()).status).toBe(401);
	});
});

describe("sesi lama, batas diam, perangkat baru", () => {
	it("sesi yang dibuat sebelum pengaman aktif (tanpa ikatan) ditolak sekali -> login ulang", async () => {
		const now = Date.now();
		ctx.db.prepare(`INSERT INTO sessions (token, username, created_at, expires_at) VALUES (?, 'Rudi', ?, ?)`).run("dg_lama123", now, now + 86400_000);
		const r = await resume("dg_lama123", office);
		expect(String(r.message)).toMatch(/telah berakhir/);
		expect(sessionCount()).toBe(0);
		expect(logs()).toEqual([]); // bukan serangan -> tidak dikabarkan
	});

	it("tidak dipakai lebih dari batas jam -> berakhir; 0 = mati", async () => {
		const a = await login("Rudi", "pw-rudi-123");
		ctx.db.prepare(`UPDATE session_bind SET seen_at = ?`).run(Date.now() - 25 * 3600_000);
		resetSecGuard();
		expect(String((await resume(a.token, { ...office, cookie: a.cookie })).message)).toMatch(/tidak dipakai lebih dari 24 jam/);
		setSys("sys_session_idle_hours", 0);
		resetSysCache();
		const b = await login("Rudi", "pw-rudi-123", { ...office, cookie: a.cookie });
		ctx.db.prepare(`UPDATE session_bind SET seen_at = ?`).run(Date.now() - 900 * 3600_000);
		resetSecGuard();
		expect((await resume(b.token, { ...office, cookie: b.cookie })).success).toBe(true);
	});

	it("login dari perangkat baru tercatat (login pertama tidak); browser yang sama tetap satu perangkat", async () => {
		const a = await login("Rudi", "pw-rudi-123");
		await login("Rudi", "pw-rudi-123", { ...office, cookie: a.cookie });
		expect(logs()).toEqual([]);
		const b = await login("Rudi", "pw-rudi-123", { ua: "Mozilla/5.0 (Linux; Android 14) Chrome/131.0.0.0 Mobile Safari/537.36", country: "ID", asn: 23693 });
		expect(b.cookie).not.toBe(a.cookie);
		expect(logs().map((l) => l.detail)).toEqual([expect.stringMatching(/perangkat baru: Chrome · Android — .*ID · ISP 23693/)]);
	});
});

describe("Admin > Sesi Aktif", () => {
	it("menampilkan perangkat terakhir; Keluarkan satu user / semua kecuali admin sendiri", async () => {
		const boss = await login("Boss", "pw-boss-123");
		const rudi = await login("Rudi", "pw-rudi-123");
		const list = (await call("adminListActiveSessions", { token: boss.token }, { ...office, cookie: boss.cookie })).data as { sessions: { username: string; device: { device: string; place: string } }[] };
		expect(list.sessions.find((x) => x.username === "Rudi")?.device).toMatchObject({ device: "Chrome · Windows", place: "36.1.2.3 · ID · ISP 7713" });
		const r = await adminRevokeSessions(ctx.env, boss.token, "");
		expect(r.revoked).toBe(1);
		expect((await resume(rudi.token, { ...office, cookie: rudi.cookie })).success).toBe(false);
		expect((await resume(boss.token, { ...office, cookie: boss.cookie })).success).toBe(true);
		await expect(adminRevokeSessions(ctx.env, rudi.token, "")).rejects.toThrow();
	});
});

describe("ringkasan perangkat", () => {
	it("uaFamily membuang nomor versi; uaLabel mudah dibaca", () => {
		expect(uaFamily(CHROME_WIN)).toBe(uaFamily(CHROME_WIN.replace("131.0.0.0", "140.1.2.3")));
		expect(uaLabel(CHROME_WIN)).toBe("Chrome · Windows");
		expect(uaLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit Version/17.0 Mobile Safari/604.1")).toBe("Safari · iOS");
		expect(uaLabel("Mozilla/5.0 (Windows NT 10.0) Chrome/131 Safari/537.36 Edg/131.0")).toBe("Edge · Windows");
	});
});

describe("Asisten KD paham pengaman sesi", () => {
	it.each([
		["kenapa saya tiba-tiba logout dan disuruh login ulang", "sesi-keamanan-ditolak"],
		["muncul sesi telah berakhir demi keamanan kunci perangkat tidak cocok", "sesi-keamanan-ditolak"],
		["pindah wifi ke data hp kok login ulang terus", "sesi-keamanan-ditolak"],
		["akun saya dibobol orang luar lewat cookie", "akun-dibobol"],
		["ada notif login dari perangkat baru di telegram", "akun-dibobol"],
	])("%s", async (q, faq) => {
		const { KB_FAQ, selectKnowledge } = await import("../src/lib/assistant-kb");
		expect(selectKnowledge(q)).toContain(KB_FAQ.find((f) => f.id === faq)!.a);
	});
	it("tombol Keluarkan Semua dijelaskan di Admin > Sesi Aktif", async () => {
		const { selectKnowledge } = await import("../src/lib/assistant-kb");
		expect(selectKnowledge("cara keluarkan semua user dari panel")).toMatch(/KELUARKAN SEMUA' = cabut sesi SEMUA user kecuali Anda/);
	});
});
