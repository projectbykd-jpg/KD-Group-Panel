// Endpoint AGEN LAPTOP (Jalur Kedua lewat laptop kantor) -- dipanggil program kd-agent di laptop, BUKAN browser.
//
// Auth: kunci agen per akun (lib/agent-key.ts), bukan sesi login. Username SELALU diambil dari kunci -- field `user` apa pun
// yang dikirim agen diabaikan, jadi satu kunci hanya bisa menyentuh job akunnya sendiri. Akun nonaktif/terkunci/tanpa menu
// Auto Prediksi ditolak walau kuncinya benar. IP laptop dicatat dari cf-connecting-ip (ditimpa server, tidak bisa dipalsukan).
//
// Logika bisnis TIDAK diduplikasi: agen memakai autoInputProxyNext/autoInputProxyDone dan totoProxyNext/totoProxyDone yang
// sama dengan runner GitHub, hanya tanpa proxy.
import { getUserProfile } from "../lib/db";
import { hasMenu } from "../lib/menus";
import { getSys } from "../lib/settings";
import { tsNow } from "../lib/time";
import { agentByKey, touchAgent, type AgentInfo } from "../lib/agent-key";
import { totoAgentForceKey, totoProxyDone, totoProxyNext } from "../lib/toto-macau";
import { autoInputProxyDone, autoInputProxyNext } from "./auto-input";
import { getTurso } from "../lib/turso";
import { ghRepo, ghToken, loadIntegrations } from "../lib/integrations";
import { lapJobResult, lapJobStart } from "./lap";
import type { MenuKey } from "../lib/menus";
import { investAgentFlags, investAgentPlan, investAgentReport, investAgentSavePasaran, investAgentTestDone, investAgentTestTarget, type InvestAgentReport } from "../lib/invest-scan";

export const agentStoppedMessage = (by: string, at: string) =>
	`Agen laptop DIMATIKAN dari panel${by ? " oleh " + by : ""}${at ? " (" + at + " WIB)" : ""}. Agen menutup diri total. Untuk menyalakan lagi: klik "Izinkan nyala" di panel, lalu jalankan kd-agent.cmd di laptop.`;

const BAD_KEY = "Kunci agen tidak valid atau sudah dicabut. Buat kunci baru di menu Auto Prediksi > Jalur Kedua (Laptop kantor), lalu jalankan kd-agent.cmd di laptop dan tempel kunci baru di popup.";

type Authed = { ok: true; agent: AgentInfo; lap: boolean; invest: boolean } | { ok: false; code: string; message: string };

async function auth(env: Env, key: string, ip: string, ver: string, menu: MenuKey = "auto-input"): Promise<Authed> {
	const agent = await agentByKey(env, key);
	if (!agent) return { ok: false, code: "bad_key", message: BAD_KEY };
	// Dimatikan dari panel: agen di laptop menutup dirinya TOTAL begitu menerima kode ini (lihat runner/laptop-agent.ts).
	if (agent.stopAt) return { ok: false, code: "stopped", message: agentStoppedMessage(agent.stopBy, agent.stopAt) };
	const p = await getUserProfile(env, agent.username);
	if (!p) return { ok: false, code: "bad_key", message: BAD_KEY };
	if (p.status !== "AKTIF") return { ok: false, code: "account", message: `Akun ${agent.username} sedang ${String(p.status || "NONAKTIF").toLowerCase()} — agen berhenti mengambil job.` };
	if (p.lockedUntil && p.lockedUntil > tsNow()) return { ok: false, code: "account", message: `Akun ${agent.username} terkunci sementara.` };
	if ((p.role !== "ADMIN" && p.role !== "OPERATOR") || !hasMenu(p, menu)) {
		return { ok: false, code: "account", message: `Akun ${agent.username} tidak punya akses menu ${menu === "lap-admin" ? "Lap Admin" : menu === "invest" ? "AutoCheck Invest" : "Auto Prediksi"}.` };
	}
	await touchAgent(env, agent, ip, ver);
	return { ok: true, agent, lap: hasMenu(p, "lap-admin"), invest: hasMenu(p, "invest") };
}

async function pollCfg(env: Env) {
	const [pollSec, totoPollSec] = await Promise.all([getSys(env, "sys_agent_poll_sec"), getSys(env, "sys_agent_toto_poll_sec")]);
	return { pollSec, totoPollSec };
}

/** Agen minta SATU job Auto Prediksi berikutnya (QUEUED / due-retry / UJI / TOTALS) + jeda poll dari Pengaturan Sistem. */
export async function agentPoll(env: Env, key: string, ip: string, ver: string) {
	const a = await auth(env, key, ip, ver);
	if (!a.ok) return { ok: false, code: a.code, message: a.message };
	const next = await autoInputProxyNext(env, a.agent.username, { agent: true });
	// Ada job Lap Admin (TARIK DATA) yang menunggu agen? Cukup penanda -- agen lalu memanggil agentLapNext (hemat permintaan:
	// jaringan kantor putus-nyambung, jadi agen tidak menambah permintaan rutin).
	const lap = a.lap ? await lapPendingCount(env, a.agent.username).catch(() => 0) : 0;
	// Invest lewat agen: 1 query ringan (scan berjalan? / ada permintaan cek sesi?).
	const inv = a.invest ? await investAgentFlags(env, a.agent.username).catch(() => ({ scan: false, test: "" })) : { scan: false, test: "" };
	return { ok: true, user: a.agent.username, ...(await pollCfg(env)), next, lap, invest: inv.scan ? 1 : 0, investTest: inv.test };
}

/** Agen memeriksa kunci (saat kunci baru ditempel di popup): akun pemilik kunci. Tidak mengambil job apa pun. */
export async function agentWhoami(env: Env, key: string, ip: string, ver: string) {
	const a = await auth(env, key, ip, ver);
	if (!a.ok) return { ok: false, code: a.code, message: a.message };
	return { ok: true, user: a.agent.username };
}

/** Agen melaporkan hasil SATU job. Field `user` dari agen diabaikan -- pemilik job = pemilik kunci. */
export async function agentDone(env: Env, key: string, ip: string, ver: string, data: Record<string, unknown>) {
	const a = await auth(env, key, ip, ver);
	if (!a.ok) return { ok: false, code: a.code, message: a.message };
	return autoInputProxyDone(env, { ...data, user: a.agent.username });
}

/** Agen minta daftar website Toto Macau (Jalur Kedua) yang DUE sekarang -- jadwalnya tetap diatur Worker. */
export async function agentTotoNext(env: Env, key: string, ip: string, ver: string, force: boolean) {
	const a = await auth(env, key, ip, ver);
	if (!a.ok) return { ok: false, code: a.code, message: a.message };
	// Tombol "Cek & isi sekarang" (mode Laptop kantor) menitip penanda di KV; dipakai SEKALI pada poll agen berikutnya (<= sys_agent_toto_poll_sec).
	// Agen lama (tanpa kirim force) ikut terlayani tanpa perlu dipasang ulang.
	const fk = totoAgentForceKey(a.agent.username);
	const nudged = !force && !!(await env.SESS.get(fk).catch(() => null));
	if (nudged) await env.SESS.delete(fk).catch(() => {});
	return totoProxyNext(env, a.agent.username, { agent: true, force: force || nudged });
}

/** Agen mengirim baris mentah admin Toto Macau satu website; Worker yang mencocokkan ke Panel-Z & menulis database. */
export async function agentTotoDone(env: Env, key: string, ip: string, ver: string, website: string, rows: unknown) {
	const a = await auth(env, key, ip, ver);
	if (!a.ok) return { ok: false, code: a.code, message: a.message };
	return totoProxyDone(env, { user: a.agent.username, website, rows });
}

// ---------------------------------------------------------------------------------------------------------------------------
// LAP ADMIN lewat agen laptop. Job dibuat lapRunAdmin (params.via = "agent"), menunggu di lap_job sampai agen mengambilnya.
// Kunci job (params.key) TIDAK pernah keluar dari server: agen diautentikasi kunci agen, lalu server memanggil lapJobStart /
// lapJobResult yang sama dengan GitHub Actions -- logika simpan hasil tidak diduplikasi.
// ---------------------------------------------------------------------------------------------------------------------------
const LAP_AGENT_WHERE = `username = ? AND kind = 'admin' AND json_extract(params, '$.via') = 'agent'`;

async function lapPendingCount(env: Env, username: string): Promise<number> {
	const r = await getTurso(env)
		.prepare(`SELECT COUNT(*) AS n FROM lap_job WHERE ${LAP_AGENT_WHERE} AND status = 'pending' AND created_at > datetime('now','+7 hours','-6 hours')`)
		.bind(username)
		.first<{ n: number }>();
	return Number(r?.n ?? 0);
}

type LapParams = { key?: string; website?: string; startDate?: string; endDate?: string; via?: string };
const parseParams = (raw: unknown): LapParams => {
	try {
		return JSON.parse(String(raw || "{}")) as LapParams;
	} catch {
		return {};
	}
};

/** Agen mengambil SATU job Lap Admin yang menunggu (atomik: dua agen/jendela untuk akun sama tidak mengambil job yang sama). */
export async function agentLapNext(env: Env, key: string, ip: string, ver: string) {
	const a = await auth(env, key, ip, ver, "lap-admin");
	if (!a.ok) return { ok: false, code: a.code, message: a.message };
	const db = getTurso(env);
	for (let i = 0; i < 3; i++) {
		const row = await db
			.prepare(`SELECT id, params FROM lap_job WHERE ${LAP_AGENT_WHERE} AND status = 'pending' AND created_at > datetime('now','+7 hours','-6 hours') ORDER BY created_at LIMIT 1`)
			.bind(a.agent.username)
			.first<{ id: string; params: string }>();
		if (!row) return { ok: true, job: null };
		const claim = await db.prepare(`UPDATE lap_job SET status = 'running', updated_at = ? WHERE id = ? AND status = 'pending'`).bind(tsNow(), row.id).run();
		if (claim.meta.changes !== 1) continue; // diambil jendela agen lain -> cari berikutnya
		const p = parseParams(row.params);
		const st = (await lapJobStart(env, row.id, String(p.key ?? ""))) as { success: boolean; message?: string; creds?: Record<string, unknown>; params?: Record<string, unknown> };
		if (!st.success || !st.creds) {
			await lapJobResult(env, row.id, String(p.key ?? ""), false, {}, { agent: st.message || "job tidak bisa dimulai" }).catch(() => {});
			continue;
		}
		const c = st.creds;
		if (!c.linkAdmin || !c.cookieAdmin) {
			await lapJobResult(env, row.id, String(p.key ?? ""), false, {}, { agent: "Link/Cookie Admin website ini belum ada" });
			continue;
		}
		return {
			ok: true,
			job: { id: row.id, website: String(p.website || ""), startDate: String(p.startDate || ""), endDate: String(p.endDate || ""), linkAdmin: c.linkAdmin, cookieAdmin: c.cookieAdmin, ua: c.ua || "" },
		};
	}
	return { ok: true, job: null };
}

/** Agen mengirim hasil Lap Admin satu job. Hanya job agen milik akun pemilik kunci. */
export async function agentLapDone(env: Env, key: string, ip: string, ver: string, jobId: string, ok: boolean, data: unknown, errors: unknown) {
	const a = await auth(env, key, ip, ver, "lap-admin");
	if (!a.ok) return { ok: false, code: a.code, message: a.message };
	const row = await getTurso(env).prepare(`SELECT params FROM lap_job WHERE id = ? AND ${LAP_AGENT_WHERE}`).bind(jobId, a.agent.username).first<{ params: string }>();
	if (!row) return { ok: false, message: "Job Lap Admin tidak ditemukan untuk akun ini." };
	const d = data && typeof data === "object" ? (data as Record<string, unknown[]>) : {};
	const e: Record<string, string> = {};
	if (errors && typeof errors === "object") for (const [k, v] of Object.entries(errors as Record<string, unknown>)) e[String(k).slice(0, 40)] = String(v).slice(0, 400);
	const r = await lapJobResult(env, jobId, String(parseParams(row.params).key ?? ""), ok, d, e);
	return { ok: !!r.success, message: r.message };
}

// Kode scraper Lap Admin (scrape.mjs di repo scraper, branch main) -- SAMA persis dengan yang dijalankan GitHub Actions.
// Diambil lewat API GitHub (token integrasi; repo publik maupun privat) dan disimpan sebentar di memori isolate.
let scraperCache: { at: number; v: string; code: string } | null = null;
const SCRAPER_TTL_MS = 5 * 60_000;
export function resetScraperCache(): void {
	scraperCache = null;
}
async function sha12(text: string): Promise<string> {
	const h = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
	return [...new Uint8Array(h)].slice(0, 6).map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** Agen minta kode scraper Lap Admin. `have` = versi yang sudah dipegang agen -> cukup dijawab versinya (tanpa kode). */
export async function agentLapScraper(env: Env, key: string, ip: string, ver: string, have: string, fetchFn: typeof fetch = fetch) {
	const a = await auth(env, key, ip, ver, "lap-admin");
	if (!a.ok) return { ok: false, code: a.code, message: a.message };
	if (!scraperCache || Date.now() - scraperCache.at > SCRAPER_TTL_MS) {
		await loadIntegrations(env);
		const repo = ghRepo(env);
		if (!repo) return { ok: false, message: "Repo scraper (GitHub) belum diatur di Admin > Integrasi." };
		const headers: Record<string, string> = { accept: "application/vnd.github.raw", "user-agent": "daygroup-panel", "x-github-api-version": "2022-11-28" };
		if (ghToken(env)) headers.authorization = `Bearer ${ghToken(env)}`;
		let res: Response;
		try {
			res = await fetchFn(`https://api.github.com/repos/${repo}/contents/scrape.mjs?ref=main`, { headers });
		} catch (e) {
			if (scraperCache) scraperCache.at = Date.now() - SCRAPER_TTL_MS + 60_000; // pakai salinan lama, coba lagi 1 menit lagi
			else return { ok: false, message: "Gagal mengambil kode scraper dari GitHub: " + (e instanceof Error ? e.message : String(e)).slice(0, 100) };
			res = new Response(null, { status: 599 });
		}
		if (res.ok) {
			const code = await res.text();
			if (!code.includes("export async function scrapeAdminSite")) return { ok: false, message: "Kode scraper di repo belum mendukung agen laptop (scrapeAdminSite tidak ada). Perbarui repo scraper." };
			scraperCache = { at: Date.now(), v: await sha12(code), code };
		} else if (!scraperCache) {
			return { ok: false, message: `Gagal mengambil kode scraper dari GitHub (HTTP ${res.status}).` };
		}
	}
	const c = scraperCache!;
	return c.v === String(have || "") ? { ok: true, v: c.v } : { ok: true, v: c.v, code: c.code };
}

// ---------------------------------------------------------------------------------------------------------------------------
// AutoCheck Invest lewat agen: agen mengambil rencana scan (alamat, header+cookie, daftar pasaran, cursor), memindai pasaran satu
// per satu dengan scanMarket (kode yang sama dengan pump server) lalu melapor tiap pasaran. State & hasil tetap di server.
// ---------------------------------------------------------------------------------------------------------------------------
export async function agentInvestNext(env: Env, key: string, ip: string, ver: string) {
	const a = await auth(env, key, ip, ver, "invest");
	if (!a.ok) return { ok: false, code: a.code, message: a.message };
	return { ok: true, plan: await investAgentPlan(env, a.agent.username) };
}
export async function agentInvestPasaran(env: Env, key: string, ip: string, ver: string, pas: unknown) {
	const a = await auth(env, key, ip, ver, "invest");
	if (!a.ok) return { ok: false, code: a.code, message: a.message };
	await investAgentSavePasaran(env, a.agent.username, pas);
	return { ok: true };
}
export async function agentInvestReport(env: Env, key: string, ip: string, ver: string, r: InvestAgentReport) {
	const a = await auth(env, key, ip, ver, "invest");
	if (!a.ok) return { ok: false, code: a.code, message: a.message };
	return { ok: true, ...(await investAgentReport(env, a.agent.username, r)) };
}
export async function agentInvestTestDone(env: Env, key: string, ip: string, ver: string, nonce: string, okRes: boolean, message: string) {
	const a = await auth(env, key, ip, ver, "invest");
	if (!a.ok) return { ok: false, code: a.code, message: a.message };
	return { ok: await investAgentTestDone(env, a.agent.username, nonce, okRes, message) };
}
export async function agentInvestTestInfo(env: Env, key: string, ip: string, ver: string, nonce: string) {
	const a = await auth(env, key, ip, ver, "invest");
	if (!a.ok) return { ok: false, code: a.code, message: a.message };
	const target = await investAgentTestTarget(env, a.agent.username, nonce);
	return target ? { ok: true, target } : { ok: false, message: "Tidak ada permintaan cek sesi." };
}
