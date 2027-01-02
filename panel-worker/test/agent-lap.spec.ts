import { beforeEach, describe, expect, it, vi } from "vitest";

const turso = vi.hoisted(() => ({ current: null as null | { d1: unknown; raw: import("node:sqlite").DatabaseSync } }));
vi.mock("../src/lib/turso", () => ({ getTurso: () => turso.current!.d1, tursoGeneration: () => 0 }));

import { agentLapDone, agentLapNext, agentLapScraper, agentPoll, resetScraperCache } from "../src/api/agent";
import { lapGetConfig, lapJobs, lapRunAdmin, lapSaveConfig } from "../src/api/lap";
import { checkLogin } from "../src/api/auth";
import { createAgentKey } from "../src/lib/agent-key";
import { resetAutoInputTablesFlag, saveLapProxySites, saveProxy, saveSession } from "../src/lib/auto-input";
import { hashPassword } from "../src/lib/crypto";
import { resetLapAdminSiteForTest } from "../src/lib/lap";
import { fakeD1, fakeEnv } from "./helpers/fake-env";

// Lap Admin lewat AGEN LAPTOP kantor: job website yang dicentang TIDAK dikirim ke GitHub, tetapi menunggu agen (kunci agen
// akun yang sama), lalu hasilnya disimpan dengan lapJobResult yang sama. Kunci job tidak pernah keluar ke agen.

let env: Env;
let db: import("node:sqlite").DatabaseSync;
let dispatched: { job_id: string }[] = [];
const raw = () => turso.current!.raw;
const IP = "203.0.113.9";

async function addUser(name: string, websites: string[]) {
	db.prepare(`INSERT INTO users (username, username_lc, password_hash, role, websites) VALUES (?, ?, ?, 'OPERATOR', ?)`).run(name, name.toLowerCase(), await hashPassword("pw"), JSON.stringify(websites));
	return ((await checkLogin(env, name, "pw", "")) as { sessionToken: string }).sessionToken;
}
const params = (id: string) => JSON.parse((raw().prepare(`SELECT params FROM lap_job WHERE id = ?`).get(id) as { params: string }).params);
const status = (id: string) => (raw().prepare(`SELECT status FROM lap_job WHERE id = ?`).get(id) as { status: string }).status;
const viaAgent = (u: string) => saveProxy(env, u, { enabled: true, via: "agent", scheme: "http", host: "", port: 0, user: "", pass: "" });

beforeEach(() => {
	turso.current = fakeD1(["turso_001_schema.sql"]);
	resetAutoInputTablesFlag();
	resetLapAdminSiteForTest();
	resetScraperCache();
	const f = fakeEnv();
	env = f.env;
	db = f.db;
	Object.assign(env, { GH_TOKEN: "ghp_test", GH_REPO: "o/KD-scraper" });
	dispatched = [];
	vi.unstubAllGlobals();
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		if (String(input).includes("/dispatches")) dispatched.push(JSON.parse(String(init?.body)).inputs);
		return new Response(null, { status: 204 });
	});
});

async function setupTwoSites() {
	const tok = await addUser("Op", ["HUGO", "FOLA"]);
	await saveSession(env, "Op", "HUGO", "https://ag.suksesbogil.com/", "PHPSESSID=hugoauto00000000aaaa");
	await lapSaveConfig(env, tok, { adminSites: [{ website: "FOLA", cookieAdmin: "PHPSESSID=folaset0000000000bbbb" }] });
	await viaAgent("Op");
	await saveLapProxySites(env, "Op", ["FOLA"]);
	const key = await createAgentKey(env, "Op");
	return { tok, key };
}

describe("Lap Admin lewat agen laptop kantor", () => {
	it("website dicentang -> job menunggu agen (GitHub TIDAK dipicu); lainnya tetap GitHub; Setting menampilkan mode laptop", async () => {
		const { tok } = await setupTwoSites();
		const r = (await lapRunAdmin(env, tok, "2026-10-24", "2026-10-24")) as { success: boolean; message: string; jobs: { website: string; jobId: string; via: string }[] };
		expect(r.success).toBe(true);
		expect(r.jobs.map((j) => [j.website, j.via])).toEqual([
			["HUGO", "github"],
			["FOLA", "agent"],
		]);
		expect(dispatched).toHaveLength(1); // hanya HUGO ke GitHub
		expect(r.message).toMatch(/GitHub Actions untuk HUGOTOGEL dan agen laptop kantor untuk FOLATOTO/);
		const fola = r.jobs.find((j) => j.website === "FOLA")!;
		expect(params(fola.jobId)).toMatchObject({ via: "agent", website: "FOLA" });
		const jobs = (await lapJobs(env, tok)) as { jobs: { id: string; source: string; message: string }[] };
		expect(jobs.jobs.find((j) => j.id === fola.jobId)).toMatchObject({ source: "agent", message: "Menunggu agen laptop kantor..." });
		const cfg = (await lapGetConfig(env, tok)) as { config: { proxyLap: Record<string, unknown> } };
		expect(cfg.config.proxyLap).toMatchObject({ configured: true, via: "agent", lapSites: ["FOLA"], host: "" });
		expect((cfg.config.proxyLap.agent as { hasKey: boolean }).hasKey).toBe(true);
	});

	it("poll memberi penanda lap; agentLapNext mengambil job ATOMIK dengan kredensial website itu (tanpa proxy, tanpa kunci job)", async () => {
		const { tok, key } = await setupTwoSites();
		const r = (await lapRunAdmin(env, tok, "2026-10-24", "2026-10-24")) as { jobs: { website: string; jobId: string }[] };
		const fola = r.jobs.find((j) => j.website === "FOLA")!.jobId;
		expect(((await agentPoll(env, key, IP, "t")) as { lap: number }).lap).toBe(1);
		const n = (await agentLapNext(env, key, IP, "t")) as { ok: boolean; job: Record<string, unknown> };
		expect(n.job).toMatchObject({ id: fola, website: "FOLA", startDate: "2026-10-24", endDate: "2026-10-24", linkAdmin: "https://agwl12.suksesbogil.com", cookieAdmin: "PHPSESSID=folaset0000000000bbbb" });
		expect(String(n.job.ua)).toMatch(/Chrome\//);
		expect(JSON.stringify(n)).not.toContain(params(fola).key); // kunci job tidak keluar ke agen
		expect(status(fola)).toBe("running");
		// jendela agen kedua tidak mendapat job yang sama
		expect(await agentLapNext(env, key, IP, "t")).toEqual({ ok: true, job: null });
		expect(((await agentPoll(env, key, IP, "t")) as { lap: number }).lap).toBe(0);
	});

	it("agentLapDone menyimpan hasil lewat lapJobResult; kunci akun LAIN tidak bisa mengambil/menutup job", async () => {
		const { tok, key } = await setupTwoSites();
		await addUser("Lain", ["FOLA"]);
		await viaAgent("Lain");
		const keyLain = await createAgentKey(env, "Lain");
		const r = (await lapRunAdmin(env, tok, "2026-10-24", "2026-10-24")) as { jobs: { website: string; jobId: string }[] };
		const fola = r.jobs.find((j) => j.website === "FOLA")!.jobId;
		expect(await agentLapNext(env, keyLain, IP, "t")).toEqual({ ok: true, job: null });
		await agentLapNext(env, key, IP, "t");
		expect(await agentLapDone(env, keyLain, IP, "t", fola, true, { register: [] }, {})).toMatchObject({ ok: false });
		expect(status(fola)).toBe("running");
		const data = { register: [{ username: "u1" }], registerMeta: [{ dateLabel: "24", summary: {} }], reportAgent: [] };
		expect(await agentLapDone(env, key, IP, "t", fola, true, data, {})).toMatchObject({ ok: true });
		expect(status(fola)).toBe("done");
		const saved = raw().prepare(`SELECT module FROM lap_result WHERE username = 'Op'`).all() as { module: string }[];
		expect(saved.length).toBeGreaterThan(0);
		// kirim ulang (balasan pertama hilang di jaringan) tetap dijawab sukses, tidak menimpa
		expect(await agentLapDone(env, key, IP, "t", fola, false, {}, { x: "ulang" })).toMatchObject({ ok: true });
		expect(status(fola)).toBe("done");
	});

	it("gagal dari agen dicatat GAGAL dengan pesannya; job pending lama ditandai macet dengan pesan agen", async () => {
		const { tok, key } = await setupTwoSites();
		const r = (await lapRunAdmin(env, tok, "2026-10-24", "2026-10-24")) as { jobs: { website: string; jobId: string }[] };
		const fola = r.jobs.find((j) => j.website === "FOLA")!.jobId;
		await agentLapNext(env, key, IP, "t");
		await agentLapDone(env, key, IP, "t", fola, false, {}, { register: "Cookie Admin kedaluwarsa / ditolak (HTTP 302)." });
		expect(status(fola)).toBe("error");
		// job agen lain yang tak diambil 20 menit -> pesan macet menyebut agen laptop
		raw().prepare(`UPDATE lap_job SET status='pending', created_at='2020-01-01 00:00:00' WHERE id = ?`).run(fola);
		const jobs = (await lapJobs(env, tok)) as { jobs: { id: string; status: string; message: string }[] };
		expect(jobs.jobs.find((j) => j.id === fola)).toMatchObject({ status: "stale" });
		expect(jobs.jobs.find((j) => j.id === fola)!.message).toMatch(/Agen laptop kantor tidak mengambil job/);
	});

	it("akun tanpa menu Lap Admin ditolak di endpoint Lap agen", async () => {
		const { key } = await setupTwoSites();
		db.prepare(`UPDATE users SET role = 'VIEWER' WHERE username = 'Op'`).run();
		expect(await agentLapNext(env, key, IP, "t")).toMatchObject({ ok: false, code: "account" });
	});

	it("kode scraper diambil dari repo (API GitHub) dan di-cache; versi sama -> tanpa kode; repo lama ditolak jelas", async () => {
		const { key } = await setupTwoSites();
		let calls = 0;
		const code = "export async function scrapeAdminSite(){ return { ok: true, data: {}, errors: {} } }";
		const f = (async (url: string, init: RequestInit) => {
			calls++;
			expect(url).toBe("https://api.github.com/repos/o/KD-scraper/contents/scrape.mjs?ref=main");
			expect((init.headers as Record<string, string>).authorization).toBe("Bearer ghp_test");
			return new Response(code);
		}) as unknown as typeof fetch;
		const a = (await agentLapScraper(env, key, IP, "t", "", f)) as { ok: boolean; v: string; code?: string };
		expect(a).toMatchObject({ ok: true, code });
		expect(a.v).toMatch(/^[0-9a-f]{12}$/);
		const b = await agentLapScraper(env, key, IP, "t", a.v, f);
		expect(b).toEqual({ ok: true, v: a.v });
		expect(calls).toBe(1);
		resetScraperCache();
		const old = (async () => new Response("console.log('lama')")) as unknown as typeof fetch;
		expect(await agentLapScraper(env, key, IP, "t", "", old)).toMatchObject({ ok: false, message: expect.stringMatching(/scrapeAdminSite/) });
	});
});
