import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const turso = vi.hoisted(() => ({ current: null as null | { d1: unknown; raw: import("node:sqlite").DatabaseSync } }));
vi.mock("../src/lib/turso", async (orig) => ({ ...(await orig<typeof import("../src/lib/turso")>()), getTurso: () => turso.current!.d1, tursoGeneration: () => 0 }));

import http, { createServer, type Server } from "node:http";
import { EventEmitter } from "node:events";
import { gzipSync } from "node:zlib";
import { agentDone, agentPoll, agentTotoDone, agentTotoNext, agentWhoami } from "../src/api/agent";
import { mergeAgentKeys } from "../runner/agent-desktop";
import {
	agentStatus,
	autoInputAgentKeyCreate,
	autoInputAgentKeyRevoke,
	autoInputGetState,
	autoInputProxyNext,
	autoInputSaveProxy,
	autoInputTestProxy,
	autoInputTotoRun,
	dispatchAutoInputProxy,
	dispatchTotoMacauProxy,
	runQueuedJob,
} from "../src/api/auto-input";
import { checkLogin } from "../src/api/auth";
import { agentAgeSec, agentByKey, isAgentKeyFormat } from "../src/lib/agent-key";
import { adminFetcherFor, getJobById, resetAutoInputTablesFlag, saveSession, setEnabled, startJob } from "../src/lib/auto-input";
import { hashPassword } from "../src/lib/crypto";
import { listTotoProxyUsers, totoAgentForceKey, totoProxyNext } from "../src/lib/toto-macau";
import { adminFetch, netFetch, resetDnsCache, resolveHost } from "../runner/agent-fetch";
import { fakeD1, fakeEnv } from "./helpers/fake-env";

// Nilai sesi PALSU untuk test -- jangan pernah menaruh PHPSESSID asli di repo.
const SID = "PHPSESSID=FAKEagentSession0000001";
const JOB = { ok: true as const, market: "OREGON06", prizes: ["1234", "5678", "9012"], date: "2026-10-28" };

let env: Env;
let db: import("node:sqlite").DatabaseSync;
let op: string;

async function setup(users: { name: string; role?: string; status?: string }[] = [{ name: "Op" }]) {
	const ctx = fakeEnv();
	env = ctx.env;
	db = ctx.db as unknown as import("node:sqlite").DatabaseSync;
	for (const u of users) {
		ctx.db
			.prepare(`INSERT INTO users (username, username_lc, password_hash, role, status, websites) VALUES (?, ?, ?, ?, ?, 'HUGOTOGEL')`)
			.run(u.name, u.name.toLowerCase(), await hashPassword("pw"), u.role ?? "OPERATOR", "AKTIF");
	}
	op = ((await checkLogin(env, "Op", "pw", "")) as { sessionToken: string }).sessionToken;
	for (const u of users) if (u.status) ctx.db.prepare(`UPDATE users SET status = ? WHERE username = ?`).run(u.status, u.name);
	await saveSession(env, "Op", "HUGOTOGEL", "https://ag.suksesbogil.com/", SID);
}
const laptopOn = () => autoInputSaveProxy(env, op, { enabled: true, via: "agent", host: "", port: "", user: "", pass: "" });
const newKey = async () => ((await autoInputAgentKeyCreate(env, op)) as { key: string }).key;

beforeEach(() => {
	turso.current = fakeD1([]);
	resetAutoInputTablesFlag();
});
afterEach(() => vi.restoreAllMocks());

describe("kunci agen laptop", () => {
	it("format kda_ + 43 karakter; database hanya menyimpan HASH; kunci baru membatalkan yang lama; cabut = ditolak", async () => {
		await setup();
		const k1 = await newKey();
		expect(isAgentKeyFormat(k1)).toBe(true);
		const raw = JSON.stringify(turso.current!.raw.prepare(`SELECT * FROM auto_input_agent`).all());
		expect(raw).not.toContain(k1); // kunci asli tidak pernah tersimpan
		expect((await agentByKey(env, k1))?.username).toBe("Op");
		const k2 = await newKey();
		expect(k2).not.toBe(k1);
		expect(await agentByKey(env, k1)).toBeNull();
		expect((await agentByKey(env, k2))?.username).toBe("Op");
		await autoInputAgentKeyRevoke(env, op);
		expect(await agentByKey(env, k2)).toBeNull();
		expect(await agentPoll(env, k2, "203.0.113.9", "t")).toMatchObject({ ok: false, code: "bad_key" });
	});
	it("kunci sampah / kosong ditolak tanpa menyentuh job", async () => {
		await setup();
		for (const k of ["", "kda_pendek", "x".repeat(47), "kda_" + "!".repeat(43)]) {
			expect(await agentPoll(env, k, "1.1.1.1", "t")).toMatchObject({ ok: false, code: "bad_key" });
		}
	});
	it("akun NONAKTIF atau tanpa akses Auto Prediksi ditolak walau kuncinya benar", async () => {
		await setup();
		const k = await newKey();
		db.prepare(`UPDATE users SET status = 'NONAKTIF' WHERE username = 'Op'`).run();
		expect(await agentPoll(env, k, "1.1.1.1", "t")).toMatchObject({ ok: false, code: "account" });
		db.prepare(`UPDATE users SET status = 'AKTIF', role = 'VIEWER' WHERE username = 'Op'`).run();
		expect(await agentPoll(env, k, "1.1.1.1", "t")).toMatchObject({ ok: false, code: "account" });
	});
});

describe("Jalur Kedua lewat Laptop kantor", () => {
	it("simpan mode laptop TANPA host/port (mode proxy tetap wajib host/port); state memuat via + status agen", async () => {
		await setup();
		expect(await autoInputSaveProxy(env, op, { enabled: true, via: "proxy", host: "", port: "" })).toMatchObject({ success: false });
		const r = (await laptopOn()) as { success: boolean; message?: string };
		expect(r.success).toBe(true);
		expect(r.message).toMatch(/Kunci agen belum dibuat/);
		const st = (await autoInputGetState(env, op)) as any;
		expect(st.proxy).toMatchObject({ enabled: true, via: "agent" });
		expect(st.agent).toMatchObject({ hasKey: false, online: false });
		// Worker tidak pernah memakai proxy di mode laptop (website non-agen = jalur normal)
		expect(await adminFetcherFor(env, "Op")).toBeUndefined();
	});

	it("poll -> job berisi sesi TANPA proxy & terkunci RUNNING; done memakai pemilik kunci (field user diabaikan)", async () => {
		await setup([{ name: "Op" }, { name: "Lain" }]);
		await laptopOn();
		const key = await newKey();
		const { id } = (await startJob(env, "Op", "HUGOTOGEL", { ...JOB, key: "A1" })) as { id: number };
		const p = (await agentPoll(env, key, "203.0.113.9", "abc123")) as any;
		expect(p).toMatchObject({ ok: true, user: "Op", pollSec: 10, totoPollSec: 60 });
		expect(p.next.job).toMatchObject({ id, website: "HUGOTOGEL", phpsessid: SID, market: "OREGON06" });
		expect(p.next.proxy).toBeNull();
		expect((await getJobById(env, "Op", id))!.status).toBe("RUNNING");
		// agen mencoba menulis atas nama akun lain -> tetap dicatat untuk pemilik kunci (Op)
		const d = await agentDone(env, key, "203.0.113.9", "abc123", { user: "Lain", jobId: id, ok: "1", stage: "selesai", period: "20261028-01", detail: "Hitung OK", omset: "1,000", referal: "0", menang: "0" });
		expect(d).toMatchObject({ ok: true });
		expect((await getJobById(env, "Op", id))!.status).toBe("DONE");
	});

	it("satu kunci tidak bisa mengambil / melaporkan job akun lain", async () => {
		await setup([{ name: "Op" }, { name: "Lain" }]);
		await laptopOn();
		const key = await newKey();
		await saveSession(env, "Lain", "HUGOTOGEL", "https://ag.suksesbogil.com/", SID);
		const { id } = (await startJob(env, "Lain", "HUGOTOGEL", { ...JOB, key: "L1" })) as { id: number };
		const p = (await agentPoll(env, key, "1.1.1.1", "t")) as any;
		expect(p.next).toMatchObject({ done: true, job: null });
		expect(await agentDone(env, key, "1.1.1.1", "t", { jobId: id, ok: "1" })).toMatchObject({ ok: false, message: "Job tidak ditemukan." });
		expect((await getJobById(env, "Lain", id))!.status).toBe("QUEUED");
	});

	it("runner GitHub TIDAK melayani akun mode laptop, agen TIDAK melayani akun mode proxy", async () => {
		await setup();
		await laptopOn();
		await startJob(env, "Op", "HUGOTOGEL", { ...JOB, key: "G1" });
		expect((await autoInputProxyNext(env, "Op")) as any).toMatchObject({ done: true, job: null, message: expect.stringMatching(/Laptop kantor/) });
		await autoInputSaveProxy(env, op, { enabled: true, via: "proxy", scheme: "socks5", host: "gate.example.net", port: 1080, user: "k", pass: "p" });
		const key = await newKey();
		const p = (await agentPoll(env, key, "1.1.1.1", "t")) as any;
		expect(p.next).toMatchObject({ done: true, job: null, message: expect.stringMatching(/belum aktif/) });
	});

	it("mode laptop: runner GitHub tidak dipicu; job dibiarkan QUEUED dengan pesan 'agen laptop kantor'", async () => {
		await setup();
		(env as unknown as { GH_TOKEN: string }).GH_TOKEN = "test-token";
		await laptopOn();
		const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status: 204 }));
		const { id } = (await startJob(env, "Op", "HUGOTOGEL", { ...JOB, key: "D1" })) as { id: number };
		const r = await runQueuedJob(env, "Op", id);
		expect(r.detail).toMatch(/agen laptop kantor/);
		await dispatchAutoInputProxy(env, "Op");
		await dispatchTotoMacauProxy(env, "Op");
		expect(spy.mock.calls.some(([u]) => String(u).includes("api.github.com"))).toBe(false);
		expect((await getJobById(env, "Op", id))!.status).toBe("QUEUED");
		// pembanding: mode proxy tetap memicu GitHub seperti dulu
		await autoInputSaveProxy(env, op, { enabled: true, via: "proxy", scheme: "socks5", host: "gate.example.net", port: 1080, user: "k", pass: "p" });
		await dispatchAutoInputProxy(env, "Op");
		expect(spy.mock.calls.some(([u]) => String(u).includes("autoinput-proxy.yml"))).toBe(true);
	});

	it("detak agen: IP dari server (cf-connecting-ip) tercatat; status ONLINE, lalu OFFLINE bila lewat batas", async () => {
		await setup();
		await laptopOn();
		const key = await newKey();
		await agentPoll(env, key, "203.0.113.9", "abc123");
		const a = await agentStatus(env, "Op");
		expect(a).toMatchObject({ hasKey: true, online: true, ip: "203.0.113.9", ver: "abc123" });
		expect((await autoInputTestProxy(env, op)) as any).toMatchObject({ success: true, ip: "203.0.113.9", message: expect.stringMatching(/ONLINE/) });
		const old = new Date(Date.now() + 7 * 3600_000 - 10 * 60_000).toISOString().slice(0, 19).replace("T", " ");
		turso.current!.raw.prepare(`UPDATE auto_input_agent SET seen_at = ?`).run(old);
		expect(await agentStatus(env, "Op")).toMatchObject({ online: false });
		expect((await autoInputTestProxy(env, op)) as any).toMatchObject({ success: false, message: expect.stringMatching(/OFFLINE/) });
		expect(agentAgeSec("")).toBe(-1);
	});

	it("Toto Macau: akun mode laptop tidak diambil runner GitHub; agen dapat proxy null", async () => {
		await setup();
		await setEnabled(env, "Op", true);
		await autoInputSaveProxy(env, op, { enabled: true, via: "agent", host: "gate.example.net", port: 1080, user: "k", pass: "p", sites: ["HUGOTOGEL"] });
		expect(await listTotoProxyUsers(env)).not.toContain("Op");
		expect(await totoProxyNext(env, "Op")).toMatchObject({ done: true, message: expect.stringMatching(/Laptop kantor/) });
		const key = await newKey();
		const t = (await agentTotoNext(env, key, "1.1.1.1", "t", false)) as any;
		expect(t.ok).toBe(true);
		expect(t.proxy ?? null).toBeNull();
		// website di luar Jalur Kedua akun ini ditolak
		expect(await agentTotoDone(env, key, "1.1.1.1", "t", "FOLATOTO", {})).toMatchObject({ ok: false });
	});

	it("Toto Macau: CEK & ISI SEKARANG di mode laptop menitip penanda paksa untuk agen (dipakai sekali) + jujur soal saklar NONAKTIF", async () => {
		await setup();
		await laptopOn();
		const r = (await autoInputTotoRun(env, op)) as any;
		expect(r).toMatchObject({ success: true, viaAgent: true, agentOnline: false });
		expect(r.message).toMatch(/Laptop kantor/);
		expect(r.message).toMatch(/OFFLINE/);
		expect(r.message).toMatch(/NONAKTIF/); // Auto Prediksi akun belum AKTIF -> diberi tahu terus terang
		expect(await env.SESS.get(totoAgentForceKey("Op"))).toBe("1");
		const key = await newKey();
		await agentTotoNext(env, key, "1.1.1.1", "t", false);
		expect(await env.SESS.get(totoAgentForceKey("Op"))).toBeNull(); // dipakai sekali
		await setEnabled(env, "Op", true);
		const r2 = (await autoInputTotoRun(env, op)) as any;
		expect(r2.agentOnline).toBe(true);
		expect(r2.message).not.toMatch(/NONAKTIF/);
	});
});

describe("lewat router /api sungguhan (jalur yang dipakai kd-agent)", () => {
	const exec = { waitUntil: (_p: Promise<unknown>) => {}, passThroughOnException: () => {} };
	const post = async (body: Record<string, unknown>, ip = "36.1.2.3") => {
		const worker = (await import("../src/index")).default as unknown as { fetch: (r: Request, e: Env, c: typeof exec) => Promise<Response> };
		const req = new Request("https://panel.test/api", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip }, body: JSON.stringify(body) });
		return (await (await worker.fetch(req, env, exec)).json()) as Record<string, any>;
	};
	it("agentPoll/agentDone bekerja tanpa token sesi; IP dicatat dari cf-connecting-ip (bukan __ip kiriman agen)", async () => {
		await setup();
		await laptopOn();
		const key = await newKey();
		const { id } = (await startJob(env, "Op", "HUGOTOGEL", { ...JOB, key: "R1" })) as { id: number };
		const p = await post({ action: "agentPoll", agentKey: key, ver: "v1", __ip: "9.9.9.9" });
		expect(p).toMatchObject({ ok: true, user: "Op" });
		expect(p.next.job.id).toBe(id);
		expect((await agentStatus(env, "Op")).ip).toBe("36.1.2.3");
		const d = await post({ action: "agentDone", agentKey: key, ver: "v1", data: { jobId: id, ok: "0", stage: "cek", detail: "uji" } });
		expect(d).toMatchObject({ ok: true });
		expect(await post({ action: "agentPoll", agentKey: "kda_" + "A".repeat(43), ver: "v1" })).toMatchObject({ ok: false, code: "bad_key" });
		expect(await post({ action: "agentTotoNext", agentKey: key, ver: "v1" })).toMatchObject({ ok: true });
	});
});

describe("adminFetch agen (server HTTP sungguhan)", () => {
	let srv: Server;
	let base = "";
	beforeEach(async () => {
		srv = createServer((req, res) => {
			if (req.url === "/login") {
				res.writeHead(302, { Location: "/index.php", "Set-Cookie": ["PHPSESSID=baru123; path=/", "agen=HUGOTOGEL.COM; path=/"] });
				res.end();
				return;
			}
			const body = gzipSync(Buffer.from(`<html>ua=${req.headers["user-agent"]} cookie=${req.headers.cookie}</html>`));
			res.writeHead(200, { "Content-Type": "text/html", "Content-Encoding": "gzip", "Content-Length": String(body.length) });
			res.end(body);
		});
		await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
		const addr = srv.address() as { port: number };
		base = `http://127.0.0.1:${addr.port}`;
	});
	afterEach(() => new Promise<void>((r) => srv.close(() => r())));

	it("redirect TIDAK diikuti + tiap Set-Cookie utuh; body gzip di-decode tanpa header encoding/length; header request terkirim", async () => {
		const r = await adminFetch(base + "/login", { headers: { cookie: SID } });
		expect(r.status).toBe(302);
		expect(r.headers.get("location")).toBe("/index.php");
		expect(r.headers.getSetCookie()).toEqual(["PHPSESSID=baru123; path=/", "agen=HUGOTOGEL.COM; path=/"]);
		const ok = await adminFetch(base + "/p", { headers: { cookie: SID, "user-agent": "Mozilla/5.0 Chrome/159.0.0.0" } });
		expect(ok.status).toBe(200);
		expect(ok.headers.get("content-encoding")).toBeNull();
		expect(ok.headers.get("content-length")).toBeNull();
		expect(await ok.text()).toBe(`<html>ua=Mozilla/5.0 Chrome/159.0.0.0 cookie=${SID}</html>`);
	});
});

describe("DNS aman agen (DoH) -- DNS ISP yang membelokkan workers.dev tidak dipakai", () => {
	let doh: Server, app: Server;
	const asked: string[] = [];
	beforeEach(async () => {
		resetDnsCache();
		doh = createServer((req, res) => {
			const q = new URL(req.url ?? "/", "http://x").searchParams;
			const name = q.get("name") ?? "";
			if (q.get("type") === "AAAA") {
				res.writeHead(200, { "content-type": "application/dns-json" });
				res.end(JSON.stringify({ Status: 0 }));
				return;
			}
			asked.push(name);
			res.writeHead(200, { "content-type": "application/dns-json" });
			res.end(JSON.stringify(name === "panel.kd-uji.invalid" ? { Status: 0, Answer: [{ type: 5, data: "alias." }, { type: 1, data: "127.0.0.9" }, { type: 1, data: "127.0.0.1" }] } : { Status: 3 }));
		});
		app = createServer((req, res) => {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ host: req.headers.host, ok: true }));
		});
		await Promise.all([doh, app].map((s) => new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()))));
		process.env.KD_AGENT_DOH = `http://127.0.0.1:9/mati?name=,http://127.0.0.1:${(doh.address() as { port: number }).port}/resolve`;
	});
	afterEach(async () => {
		delete process.env.KD_AGENT_DOH;
		resetDnsCache();
		await Promise.all([doh, app].map((s) => new Promise<void>((r) => s.close(() => r()))));
	});
	it("nama host dicari lewat DoH (penyedia pertama mati -> berikutnya); header Host tetap nama aslinya; hasil di-cache", async () => {
		const port = (app.address() as { port: number }).port;
		const r = await netFetch(`http://panel.kd-uji.invalid:${port}/api`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
		expect(await r.json()).toEqual({ host: `panel.kd-uji.invalid:${port}`, ok: true });
		expect(await resolveHost("panel.kd-uji.invalid")).toMatchObject({ via: "doh", ips: ["127.0.0.1", "127.0.0.9"] }); // IP yang berhasil dicoba pertama
		expect(asked.filter((n) => n === "panel.kd-uji.invalid").length).toBe(1);
	});
	it("kasus kantor: IP pertama TIMEOUT (ETIMEDOUT, paket dibuang) -> IP berikutnya dipakai; permintaan tidak dobel", async () => {
		const port = (app.address() as { port: number }).port;
		const orig = http.request.bind(http);
		const tried: string[] = [];
		vi.spyOn(http, "request").mockImplementation(((opts: http.RequestOptions, cb?: (res: http.IncomingMessage) => void) => {
			let ip = "";
			(opts.lookup as unknown as (h: string, o: object, c: (e: null, a: string) => void) => void)("x", {}, (_e, a) => (ip = a));
			tried.push(ip);
			if (ip !== "127.0.0.9") return orig(opts, cb);
			const fake = Object.assign(new EventEmitter(), { write() {}, end() {}, destroy() {} });
			setTimeout(() => {
				fake.emit("socket", Object.assign(new EventEmitter(), { connecting: true, destroyed: false }));
				fake.emit("error", Object.assign(new Error("connect ETIMEDOUT 127.0.0.9:443"), { code: "ETIMEDOUT" }));
			}, 5);
			return fake as unknown as http.ClientRequest;
		}) as typeof http.request);
		const logs: string[] = [];
		(await import("../runner/agent-fetch")).setNetDiag((m) => logs.push(m));
		const r = await netFetch(`http://panel.kd-uji.invalid:${port}/api`, { method: "POST", body: "{}" });
		expect(r.status).toBe(200);
		expect(tried).toEqual(["127.0.0.9", "127.0.0.1"]);
		expect(logs.join(" ")).toMatch(/127\.0\.0\.9 \(ETIMEDOUT\) tidak bisa disambung.*memakai 127\.0\.0\.1/);
		// berikutnya langsung ke IP yang berhasil
		tried.length = 0;
		await netFetch(`http://panel.kd-uji.invalid:${port}/api`);
		expect(tried).toEqual(["127.0.0.1"]);
		(await import("../runner/agent-fetch")).setNetDiag(() => {});
	});
	it("DoH tidak kenal & DNS sistem juga gagal -> galat jelas (bukan menggantung)", async () => {
		await expect(resolveHost("tidak-ada.kd-uji.invalid")).rejects.toThrow(/tidak ditemukan/);
	});
});

describe("sambungan agen dipertahankan (jaringan kantor putus-nyambung)", () => {
	it("permintaan berurutan memakai SATU sambungan TCP (keep-alive); sambungan diputus server -> berikutnya tetap berhasil", async () => {
		resetDnsCache();
		let conns = 0;
		const socks = new Set<import("node:net").Socket>();
		const srv: Server = createServer((req, res) => {
			req.resume();
			req.on("end", () => res.end(JSON.stringify({ ok: true })));
		});
		srv.on("connection", (s) => {
			conns++;
			socks.add(s);
			s.on("close", () => socks.delete(s));
		});
		await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
		const port = (srv.address() as { port: number }).port;
		try {
			for (let i = 0; i < 5; i++) {
				const r = await netFetch(`http://127.0.0.1:${port}/api`, { method: "POST", body: JSON.stringify({ i }) });
				expect(await r.json()).toEqual({ ok: true });
			}
			expect(conns).toBe(1);
			// server / jaringan memutus sambungan yang sedang menganggur
			for (const s of socks) s.destroy();
			await new Promise((r) => setTimeout(r, 20));
			const r = await netFetch(`http://127.0.0.1:${port}/api`, { method: "POST", body: "{}" });
			expect(r.status).toBe(200);
			expect(conns).toBe(2);
		} finally {
			resetDnsCache();
			await new Promise((r) => srv.close(r));
		}
	});
	it("sambungan lama ditutup server tepat saat dipakai (ECONNRESET sebelum jawaban) -> diulang sekali lewat sambungan baru", async () => {
		resetDnsCache();
		let n = 0;
		const srv: Server = createServer((req, res) => {
			n++;
			req.resume();
			if (n === 2) return req.socket.destroy(); // permintaan ke-2 datang di sambungan lama -> diputus
			req.on("end", () => res.end("ok" + n));
		});
		await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
		const port = (srv.address() as { port: number }).port;
		try {
			expect(await (await netFetch(`http://127.0.0.1:${port}/a`)).text()).toBe("ok1");
			expect(await (await netFetch(`http://127.0.0.1:${port}/a`)).text()).toBe("ok3");
		} finally {
			resetDnsCache();
			await new Promise((r) => srv.close(r));
		}
	});
});

describe("kunci di popup kd-agent.cmd (kosong = kunci lama)", () => {
	it("kunci baru akun SAMA mengganti yang lama; kunci dicabut dibuang; akun lain tetap; tidak dobel", () => {
		const olds = [
			{ key: "kda_A_lama", user: "kelvin" },
			{ key: "kda_B", user: "admin" },
			{ key: "kda_C_dicabut", bad: true },
			{ key: "kda_D_tidak_pasti" }, // jaringan putus saat dicek -> tetap disimpan
		];
		expect(mergeAgentKeys("kda_A_baru", "kelvin", olds)).toEqual(["kda_A_baru", "kda_B", "kda_D_tidak_pasti"]);
		expect(mergeAgentKeys("kda_B", "admin", olds)).toEqual(["kda_B", "kda_A_lama", "kda_D_tidak_pasti"]);
		// akun kunci baru tidak diketahui (jaringan) -> tidak membuang kunci lain yang sah
		expect(mergeAgentKeys("kda_X", undefined, olds)).toEqual(["kda_X", "kda_A_lama", "kda_B", "kda_D_tidak_pasti"]);
	});
	it("agentWhoami: akun pemilik kunci tanpa mengambil job; kunci salah = bad_key", async () => {
		await setup();
		await laptopOn();
		const key = await newKey();
		const { id } = (await startJob(env, "Op", "HUGOTOGEL", { ...JOB, key: "W1" })) as { id: number };
		expect(await agentWhoami(env, key, "203.0.113.9", "t")).toEqual({ ok: true, user: "Op" });
		expect((await getJobById(env, "Op", id))!.status).toBe("QUEUED"); // job tidak tersentuh
		expect(await agentWhoami(env, "kda_" + "x".repeat(43), "1.1.1.1", "t")).toMatchObject({ ok: false, code: "bad_key" });
	});
});
