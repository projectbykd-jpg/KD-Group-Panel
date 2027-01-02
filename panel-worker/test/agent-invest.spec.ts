import { beforeEach, describe, expect, it, vi } from "vitest";

const turso = vi.hoisted(() => ({ current: null as null | { d1: unknown; raw: import("node:sqlite").DatabaseSync } }));
vi.mock("../src/lib/turso", () => ({ getTurso: () => turso.current!.d1, tursoGeneration: () => 0 }));

import { agentInvestNext, agentInvestReport, agentInvestTestDone, agentInvestTestInfo, agentPoll } from "../src/api/agent";
import { investGetConfig, investSaveConfig, investStartScan, investTestSession } from "../src/api/invest";
import { checkLogin } from "../src/api/auth";
import { createAgentKey } from "../src/lib/agent-key";
import { resetAutoInputTablesFlag, saveProxy } from "../src/lib/auto-input";
import { hashPassword } from "../src/lib/crypto";
import { investGetState, investGetWarningsList, resetInvestSchemaFlagForTest } from "../src/lib/invest";
import { investPumpUser } from "../src/lib/invest-scan";
import { investBlockedReason, scanMarket, type InvestScanCtx } from "../src/lib/invest-parse";
import { investLoadConfig } from "../src/lib/invest";
import { fakeD1, fakeEnv } from "./helpers/fake-env";

// AutoCheck Invest lewat AGEN LAPTOP kantor: server panel tidak menyentuh admin; agen memindai dengan scanMarket yang sama lalu
// melapor per pasaran. Hasil akhir harus IDENTIK dengan pump server pada admin yang sama.

let env: Env;
let db: import("node:sqlite").DatabaseSync;
let adminHits = 0;
/** Situs tiruan memblokir peminta tanpa header "x-office" (server panel). Agen di tes memakai fetch yang sama + penanda itu. */
let blockServer = false;
let blockAll = false;
const IP = "203.0.113.9";
const dateKey = (d: number) => new Date(Date.now() + 7 * 3600_000 + d * 864e5).toISOString().slice(0, 10);
const PAS = [["p101", "ARIZONA"], ["p102", "BRUNEI"], ["p103", "CHINA"], ["p104", "DENVER"], ["p105", "ERIKA"], ["p106", "FLORIDA"]];

/** Admin tiruan: periode terbuka 50; tiap pasaran/periode punya baris 2D/3D milik beberapa bettor (hari ini & kemarin). */
function adminPage(url: string): string {
	const u = new URL(url);
	const q = u.searchParams;
	if (u.pathname.endsWith("/admin_invoice13.php")) {
		const psr = q.get("psr") ?? "";
		const per = Number(q.get("periode") ?? 50);
		const n = (Number(psr.slice(1)) % 3) + (per % 2) * 2; // jumlah baris 2D bervariasi
		return `<input name="periode" value="50"> <b value ="2D">&nbsp;:&nbsp;${n * 7}</b> <b value ="3D">&nbsp;:&nbsp;${per === 50 ? 300 : 0}</b> <b value ="4D">&nbsp;:&nbsp;0</b>`;
	}
	if (u.pathname.endsWith("/admin_invoice_frame.php")) {
		const g = q.get("tombol")!;
		const per = Number(q.get("s_periode"));
		const start = Number(q.get("start"));
		const date = per >= 49 ? dateKey(0) : per >= 47 ? dateKey(-1) : dateKey(-3);
		const rows: string[] = [];
		const total = g === "2D" ? 60 : 300;
		for (let i = start; i < Math.min(start + 50, total); i++) {
			const who = g === "2D" ? ["andi", "budi", "cici"][i % 3] : ["andi", "dodo"][i % 2];
			rows.push(`<td><FONT>x</font>>${g}-${per}${i}</font></td> <td><FONT>${date} 10:00:00</font></td> <td><FONT>${who}</font></td>`);
		}
		return rows.join("\n");
	}
	return "<html>ok</html>";
}

// Bentuk halaman blokir Cloudflare yang dibalikin situs agen (cuplikan dari laporan user + struktur umum halaman galat CF).
const CF_BLOCK = `<!DOCTYPE html>
<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->
<!--[if IE 7]>    <html class="no-js ie7 oldie" lang="en-US"> <![endif]-->
<!--[if IE 8]>    <html class="no-js ie8 oldie" lang="en-US"> <![endif]-->
<!--[if gt IE 8]><!--> <html class="no-js" lang="en-US"> <!--<![endif]-->
<head><title>Attention Required! | Cloudflare</title></head>
<body><div id="cf-wrapper"><div id="cf-error-details"><h1><span data-translate="block_headline">Sorry, you have been blocked</span></h1>
<span class="cf-error-code">1020</span>
<p>Cloudflare Ray ID: <strong class="font-semibold">8f1a2b3c4d5e6f70</strong></p></div></div></body></html>`;

async function addUser(name: string) {
	db.prepare(`INSERT INTO users (username, username_lc, password_hash, role, websites) VALUES (?, ?, ?, 'OPERATOR', '[]')`).run(name, name.toLowerCase(), await hashPassword("pw"));
	return ((await checkLogin(env, name, "pw", "")) as { sessionToken: string }).sessionToken;
}
async function setupUser(name: string, viaAgent: boolean) {
	const tok = await addUser(name);
	await investSaveConfig(env, tok, { BASE_URL: "https://ag.example.com/", PHPSESSID: "sessabc123", LIMIT_2D: "5", LIMIT_3D: "100", LIMIT_4D: "1296", PASARAN_JSON: JSON.stringify(PAS), VIA_AGENT: viaAgent });
	return tok;
}

beforeEach(() => {
	turso.current = fakeD1(["turso_001_schema.sql"]);
	resetAutoInputTablesFlag();
	resetInvestSchemaFlagForTest();
	const f = fakeEnv();
	env = f.env;
	db = f.db;
	adminHits = 0;
	blockServer = false;
	blockAll = false;
	vi.unstubAllGlobals();
	vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		if (url.includes("/dispatches")) return new Response(null, { status: 204 });
		adminHits++;
		const office = new Headers(init?.headers).get("x-office") === "1";
		if (blockAll || (blockServer && !office)) return new Response(CF_BLOCK, { status: 403 });
		return new Response(adminPage(url), { status: 200 });
	});
});

/** Simulasi loop agen (sama dengan runner investCycle): rencana -> scanMarket per pasaran -> lapor. */
async function runAgent(key: string) {
	const r = (await agentInvestNext(env, key, IP, "t")) as { ok: boolean; plan: Record<string, unknown> | null };
	expect(r.ok).toBe(true);
	const plan = r.plan!;
	const pas = plan.pas as [string, string][];
	const fetchPath = async (p: string) => {
		const body = await (await fetch(String(plan.baseUrl) + p, { headers: { ...(plan.headers as Record<string, string>), "x-office": "1" } })).text();
		if (investBlockedReason(body)) throw new Error("BLOCKED");
		return body;
	};
	const diag = { periods: 0, withTotals: 0, pages: 0, dateSkip: 0, overLimit: 0 };
	for (let c = Number(plan.cursor); c < pas.length; c++) {
		const out = await scanMarket(fetchPath, () => true, pas[c][0], pas[c][1], plan.ctx as InvestScanCtx, diag, undefined, async () => {});
		const last = c + 1 >= pas.length;
		const rep = (await agentInvestReport(env, key, IP, "t", { run: String(plan.run), cursor: c + 1, total: pas.length, name: pas[c][1], rows: out.rows, ...(last ? { done: true, pasSrc: String(plan.pasSrc), discDiag: [], diag, probe: "" } : {}) })) as { stop: boolean };
		if (rep.stop) break;
	}
}

describe("AutoCheck Invest lewat agen laptop kantor", () => {
	it("hasil scan lewat agen IDENTIK dengan pump server; server tidak menyentuh admin untuk akun agen", async () => {
		// 1) akun server (jalur normal)
		const tokS = await setupUser("Srv", false);
		await investStartScan(env, tokS);
		for (let i = 0; i < 20 && (await investGetState(env, "Srv")).state === "running"; i++) await investPumpUser(env, "Srv", 60_000, 10_000);
		expect((await investGetState(env, "Srv")).state).toBe("done");
		const serverResult = await investGetWarningsList(env, "Srv");
		expect(serverResult.length).toBeGreaterThan(0);

		// 2) akun agen: Jalur Kedua = Laptop kantor + centang Invest
		const tokA = await setupUser("Agt", true);
		await saveProxy(env, "Agt", { enabled: true, via: "agent", scheme: "http", host: "", port: 0, user: "", pass: "" });
		const key = await createAgentKey(env, "Agt");
		const cfg = (await investGetConfig(env, tokA)) as { jalur: { active: boolean } };
		expect(cfg.jalur.active).toBe(true);
		const started = (await investStartScan(env, tokA)) as { message: string };
		expect(started.message).toContain("agen laptop");
		adminHits = 0;
		await investPumpUser(env, "Agt", 60_000, 10_000); // cron/live-poll server
		expect(adminHits).toBe(0); // server TIDAK menyentuh admin
		const poll = (await agentPoll(env, key, IP, "t")) as { invest: number };
		expect(poll.invest).toBe(1);
		await runAgent(key);
		const st = await investGetState(env, "Agt");
		expect(st.state).toBe("done");
		expect(st.message).toContain("user lewat batas");
		expect(await investGetWarningsList(env, "Agt")).toEqual(serverResult);
		expect(((await agentPoll(env, key, IP, "t")) as { invest: number }).invest).toBe(0);
	});

	it("laporan dari scan lama ditolak setelah scan diulang (stop); sesi kedaluwarsa dari agen = state session_expired", async () => {
		const tok = await setupUser("Agt", true);
		await saveProxy(env, "Agt", { enabled: true, via: "agent", scheme: "http", host: "", port: 0, user: "", pass: "" });
		const key = await createAgentKey(env, "Agt");
		await investStartScan(env, tok);
		const plan = ((await agentInvestNext(env, key, IP, "t")) as { plan: { run: string } }).plan;
		expect(await agentInvestReport(env, key, IP, "t", { run: "lama", cursor: 1, total: 6, name: "X", rows: [] })).toMatchObject({ stop: true });
		expect(await agentInvestReport(env, key, IP, "t", { run: plan.run, cursor: 2, total: 6, name: "CHINA", rows: [], error: { kind: "expired" } })).toMatchObject({ stop: true });
		const st = await investGetState(env, "Agt");
		expect(st.state).toBe("session_expired");
		expect(st.message).toContain("SESSION EXPIRED di CHINA");
		expect(st.cursor).toBe(2);
	});

	it("CEK KONEKSI lewat agen: permintaan -> agen ambil alamat+cookie -> lapor -> tombol menerima hasil; tanpa fetch dari server", async () => {
		const tok = await setupUser("Agt", true);
		await saveProxy(env, "Agt", { enabled: true, via: "agent", scheme: "http", host: "", port: 0, user: "", pass: "" });
		const key = await createAgentKey(env, "Agt");
		vi.useFakeTimers({ toFake: ["setTimeout"] });
		try {
			adminHits = 0;
			const pending = investTestSession(env, tok);
			await vi.advanceTimersByTimeAsync(0);
			const poll = (await agentPoll(env, key, IP, "t")) as { investTest: string };
			expect(poll.investTest).toMatch(/\w+/);
			const info = (await agentInvestTestInfo(env, key, IP, "t", poll.investTest)) as { ok: boolean; target: { baseUrl: string; headers: Record<string, string> } };
			expect(info.target.baseUrl).toBe("https://ag.example.com/");
			expect(info.target.headers.Cookie).toContain("PHPSESSID=sessabc123");
			expect(await agentInvestTestInfo(env, key, IP, "t", "salah")).toMatchObject({ ok: false });
			expect(await agentInvestTestDone(env, key, IP, "t", poll.investTest, true, "Session valid (999 bytes diterima).")).toEqual({ ok: true });
			await vi.advanceTimersByTimeAsync(2500);
			const res = (await pending) as { success: boolean; message: string };
			expect(res).toEqual({ success: true, message: "Lewat laptop kantor: Session valid (999 bytes diterima)." });
			expect(adminHits).toBe(0);
			expect(((await agentPoll(env, key, IP, "t")) as { investTest: string }).investTest).toBe("");
		} finally {
			vi.useRealTimers();
		}
	});

	it("centang Invest tapi Jalur Kedua bukan Laptop kantor -> tetap server (tidak menggantung menunggu agen)", async () => {
		const tok = await setupUser("Srv", true);
		const cfg = (await investGetConfig(env, tok)) as { jalur: { viaAgent: boolean; agentMode: boolean; active: boolean } };
		expect(cfg.jalur).toMatchObject({ viaAgent: true, agentMode: false, active: false });
		await investStartScan(env, tok);
		adminHits = 0;
		await investPumpUser(env, "Srv", 60_000, 10_000);
		expect(adminHits).toBeGreaterThan(0);
	});
});

describe("Situs agen memblokir server panel (halaman Cloudflare)", () => {
	it("halaman blokir dikenali (kode + Ray); halaman admin biasa tidak", () => {
		expect(investBlockedReason(CF_BLOCK)).toBe("Cloudflare 1020 Ray 8f1a2b3c4d5e6f70");
		expect(investBlockedReason('<!DOCTYPE html> <!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]--> <html class="no-js ie8 oldie">')).toBe("Cloudflare");
		expect(investBlockedReason(adminPage("https://ag.example.com/admin_invoice13.php?psr=p101&periode=50"))).toBeNull();
		expect(investBlockedReason("<form action='login.php'><input name='entered_login'></form>")).toBeNull();
	});

	it("akun ber-Jalur Kedua Laptop kantor: scan server diblokir -> DIALIHKAN otomatis ke agen, scan selesai lewat laptop", async () => {
		const tok = await setupUser("Agt", false); // belum dicentang
		await saveProxy(env, "Agt", { enabled: true, via: "agent", scheme: "http", host: "", port: 0, user: "", pass: "" });
		const key = await createAgentKey(env, "Agt");
		blockServer = true;
		await investStartScan(env, tok);
		await investPumpUser(env, "Agt", 60_000, 10_000);
		const st = await investGetState(env, "Agt");
		expect(st.state).toBe("running");
		expect(st.message).toContain("MEMBLOKIR server panel (Cloudflare 1020");
		expect(st.message).toContain("Dialihkan OTOMATIS ke laptop kantor");
		expect((await investLoadConfig(env, "Agt")).VIA_AGENT).toBe(true);
		adminHits = 0;
		await investPumpUser(env, "Agt", 60_000, 10_000);
		expect(adminHits).toBe(0); // server berhenti menyentuh admin
		const plan = ((await agentInvestNext(env, key, IP, "t")) as { plan: { headers: Record<string, string> } }).plan;
		expect(plan.headers["User-Agent"]).toMatch(/Chrome\/\d+/);
		expect(plan.headers["sec-ch-ua"]).toBeUndefined(); // bentuk header sama dengan Auto Prediksi
		await runAgent(key);
		const done = await investGetState(env, "Agt");
		expect(done.state).toBe("done");
		expect(done.message).toContain("user lewat batas");
	});

	it("tanpa laptop kantor: scan dijeda dengan petunjuk jelas; CEK KONEKSI tidak lagi bilang 'valid'", async () => {
		const tok = await setupUser("Srv", false);
		blockServer = true;
		const test = (await investTestSession(env, tok)) as { success: boolean; message: string };
		expect(test.success).toBe(false);
		expect(test.message).toContain("MEMBLOKIR server panel");
		expect(test.message).toContain("Laptop kantor");
		await investStartScan(env, tok);
		await investPumpUser(env, "Srv", 60_000, 10_000);
		const st = await investGetState(env, "Srv");
		expect(st.state).toBe("paused");
		expect(st.message).toContain("tarik lewat laptop kantor");
		expect((await investLoadConfig(env, "Srv")).VIA_AGENT).toBe(false);
	});

	it("laptop juga diblokir -> dijeda dengan petunjuk cek Chrome laptop (posisi scan tidak hilang)", async () => {
		const tok = await setupUser("Agt", true);
		await saveProxy(env, "Agt", { enabled: true, via: "agent", scheme: "http", host: "", port: 0, user: "", pass: "" });
		const key = await createAgentKey(env, "Agt");
		await investStartScan(env, tok);
		const plan = ((await agentInvestNext(env, key, IP, "t")) as { plan: { run: string } }).plan;
		await agentInvestReport(env, key, IP, "t", { run: plan.run, cursor: 3, total: 6, name: "DENVER", rows: [] });
		expect(await agentInvestReport(env, key, IP, "t", { run: plan.run, cursor: 0, total: 0, name: "daftar pasaran", rows: [], error: { kind: "blocked", message: "Situs agen memblokir LAPTOP kantor juga (Cloudflare 1020)." } })).toMatchObject({ stop: true });
		const st = await investGetState(env, "Agt");
		expect(st.state).toBe("paused");
		expect(st.cursor).toBe(3);
		expect(st.message).toContain("Buka situs agen di Chrome laptop kantor");
	});
});
