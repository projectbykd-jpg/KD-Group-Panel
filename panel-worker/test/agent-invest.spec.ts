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
import { scanMarket, type InvestScanCtx } from "../src/lib/invest-parse";
import { fakeD1, fakeEnv } from "./helpers/fake-env";

// AutoCheck Invest lewat AGEN LAPTOP kantor: server panel tidak menyentuh admin; agen memindai dengan scanMarket yang sama lalu
// melapor per pasaran. Hasil akhir harus IDENTIK dengan pump server pada admin yang sama.

let env: Env;
let db: import("node:sqlite").DatabaseSync;
let adminHits = 0;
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
	vi.unstubAllGlobals();
	vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
		const url = String(input);
		if (url.includes("/dispatches")) return new Response(null, { status: 204 });
		adminHits++;
		return new Response(adminPage(url), { status: 200 });
	});
});

/** Simulasi loop agen (sama dengan runner investCycle): rencana -> scanMarket per pasaran -> lapor. */
async function runAgent(key: string) {
	const r = (await agentInvestNext(env, key, IP, "t")) as { ok: boolean; plan: Record<string, unknown> | null };
	expect(r.ok).toBe(true);
	const plan = r.plan!;
	const pas = plan.pas as [string, string][];
	const fetchPath = async (p: string) => (await fetch(String(plan.baseUrl) + p, { headers: plan.headers as Record<string, string> })).text();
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
