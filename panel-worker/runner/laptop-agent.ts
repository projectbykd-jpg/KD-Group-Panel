/**
 * KD AGEN LAPTOP — Jalur Kedua Auto Prediksi lewat LAPTOP KANTOR (tanpa proxy).
 *
 * KENAPA ADA: admin website tertentu mengikat sesi (PHPSESSID) ke IP tempat login. Panel (Cloudflare) dan runner GitHub keluar
 * dari IP mereka sendiri -> admin menganggap sesi dibajak -> sesi dicabut (admin logout di Chrome). Agen ini jalan di laptop
 * yang tersambung ke WiFi kantor (IP sudah di-whitelist admin): ia MENANYAKAN job ke panel, menembak admin LANGSUNG dari laptop,
 * lalu MELAPORKAN hasilnya. Laptop hanya membuat koneksi KELUAR -> tidak perlu buka port router, tidak perlu proxy berbayar.
 *
 * Lap Admin (TARIK DATA) website yang dicentang juga ditarik dari laptop ini: kode scraper-nya scrape.mjs yang sama dengan
 * GitHub Actions (diambil lewat panel), hanya jaringannya dari IP kantor.
 *
 * Logika bisnis TIDAK diduplikasi: runAutoInput / readPrediksiLastTotals / collectTotoAdminRows yang SAMA dengan Worker & runner
 * GitHub (dibundel dari src/lib). Panel tetap pemegang database, jadwal & aturan; agen hanya "tangan" ber-IP benar.
 *
 * Dibundel scripts/build-ui.mjs -> public/kd-agent.mjs, dijalankan kd-agent.cmd (Windows) yang juga memperbarui agen otomatis.
 * Rahasia (kunci agen, PHPSESSID) TIDAK PERNAH ditulis ke layar/log.
 */
import { appendFileSync, existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { findMarketCode, readPrediksiLastTotals, runAutoInput } from "../src/lib/auto-input-run";
import { collectTotoAdminRows } from "../src/lib/toto-macau-admin";
import { adminFetch, netFetch, setNetDiag } from "./agent-fetch";
import { InvestBlocked, InvestSessionExpired, InvestSiteDown, discoverPasaran, investBlockedReason, emptyInvestDiag, investIsLoginPage, investSiteDownReason, scanMarket, type InvestScanCtx, type RawRow } from "../src/lib/invest-parse";
import { IS_WIN, keyPopup, launchHidden, launchVisible, mergeAgentKeys, notifyPopup, openLogWindow, stopPreviousAgent, type KeyInfo } from "./agent-desktop";

declare const __KD_PANEL_URL__: string;
const BUILD = String((globalThis as { __KD_AGENT_BUILD__?: string }).__KD_AGENT_BUILD__ || "dev");
const DEFAULT_PANEL = typeof __KD_PANEL_URL__ === "string" ? __KD_PANEL_URL__ : "";
const KEY_RE = /^kda_[A-Za-z0-9_-]{43}$/;
const API_TIMEOUT_MS = 40_000; // per request ke panel
const UPDATE_CHECK_MS = 10 * 60_000;

const HERE = typeof import.meta?.url === "string" ? dirname(fileURLToPath(import.meta.url)) : process.cwd();
const CFG_FILE = join(HERE, "kd-agent.json");
const LOG_FILE = join(HERE, "kd-agent.log");
const PID_FILE = join(HERE, "kd-agent.pid");
const STATUS_FILE = join(HERE, "kd-agent.status.json");
const NOTIFY_FILE = join(HERE, "kd-agent.notify.json");
// kd-agent.cmd versi 2 (mode tersembunyi) menandai dirinya; kd-agent.cmd lama tetap didukung (jendela terlihat seperti dulu).
const CMD_V2 = process.env.KD_AGENT_CMD === "2";
const CMD_PATH = String(process.env.KD_AGENT_CMD_PATH || "");
const BG = process.argv.includes("--bg");
const NO_POPUP = process.argv.includes("--konsol");

type Cfg = { panelUrl: string; keys: string[] };
type Json = Record<string, unknown>;

// ---------------------------------------------------------------------------
// Log (layar + file, tanpa rahasia). File diputar di 1 MB supaya tidak memenuhi disk laptop.
// ---------------------------------------------------------------------------
function log(msg: string): void {
	const line = `[${new Date().toLocaleString("id-ID", { hour12: false })}] ${msg}`;
	console.log(line);
	try {
		if (existsSync(LOG_FILE) && statSync(LOG_FILE).size > 1_000_000) renameSync(LOG_FILE, LOG_FILE + ".1");
		appendFileSync(LOG_FILE, line + "\n");
	} catch {
		/* log file hanya bantuan */
	}
}
const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const maskKey = (k: string) => (k.length > 10 ? k.slice(0, 6) + "…" + k.slice(-4) : "…");

// Status untuk jendela pengaturan (kd-agent.cmd) yang menunggu agen tersembunyi tersambung.
function writeStatus(state: "starting" | "online" | "down" | "error", msg: string, users: string[] = []): void {
	try {
		writeFileSync(STATUS_FILE, JSON.stringify({ at: Date.now(), state, msg, users, ver: BUILD }));
	} catch {
		/* hanya bantuan */
	}
}
/** Popup masalah saat agen berjalan tersembunyi -- paling sering sekali per `everyMs` per jenis (tercatat di file, jadi agen
 *  yang dimulai ulang tidak memunculkan popup berulang-ulang). */
function alertUser(kind: string, message: string, everyMs = 30 * 60_000): void {
	if (!BG || !IS_WIN) return;
	let seen: Record<string, number> = {};
	try {
		seen = JSON.parse(readFileSync(NOTIFY_FILE, "utf8"));
	} catch {
		/* belum ada */
	}
	if (Date.now() - (seen[kind] ?? 0) < everyMs) return;
	seen[kind] = Date.now();
	try {
		writeFileSync(NOTIFY_FILE, JSON.stringify(seen));
	} catch {
		/* abaikan */
	}
	notifyPopup("KD Agen Laptop", message, LOG_FILE);
}

// ---------------------------------------------------------------------------
// Konfigurasi: kd-agent.json di folder agen. Pertama kali dijalankan -> minta kunci agen (tempel dari panel).
// ---------------------------------------------------------------------------
function readCfg(): Cfg {
	try {
		const j = JSON.parse(readFileSync(CFG_FILE, "utf8")) as Partial<Cfg>;
		const keys = (Array.isArray(j.keys) ? j.keys : []).map((k) => String(k).trim()).filter((k) => KEY_RE.test(k));
		return { panelUrl: String(j.panelUrl || DEFAULT_PANEL).replace(/\/+$/, ""), keys: [...new Set(keys)] };
	} catch {
		return { panelUrl: DEFAULT_PANEL.replace(/\/+$/, ""), keys: [] };
	}
}
function saveCfg(c: Cfg): void {
	writeFileSync(CFG_FILE, JSON.stringify(c, null, 2), { encoding: "utf8", mode: 0o600 });
}
/** Minta kunci di konsol. allowEmpty: Enter kosong (atau waktu habis) = "" = pakai kunci lama. */
async function askKey(question: string, allowEmpty = false, timeoutSec = 0): Promise<string> {
	if (!process.stdin.isTTY) return "";
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	try {
		for (let i = 0; i < 5; i++) {
			let k = "";
			try {
				k = (await rl.question(question, timeoutSec > 0 ? { signal: AbortSignal.timeout(timeoutSec * 1000) } : {})).trim();
			} catch {
				console.log("");
				return ""; // waktu habis -> kunci lama
			}
			if (KEY_RE.test(k) || (allowEmpty && !k)) return k;
			console.log("  Format kunci salah. Kunci agen diawali 'kda_' (salin utuh dari menu Auto Prediksi > Jalur Kedua).");
		}
		return "";
	} finally {
		rl.close();
	}
}

// ---------------------------------------------------------------------------
// Panel API (POST /api, auth = kunci agen). Balasan panel = JSON hasil handler.
// ---------------------------------------------------------------------------
async function api(cfg: Cfg, key: string, action: string, body: Json = {}, timeoutMs = API_TIMEOUT_MS): Promise<Json> {
	const res = await netFetch(
		cfg.panelUrl + "/api",
		{
			method: "POST",
			headers: { "content-type": "application/json", accept: "application/json", "user-agent": `kd-agent/${BUILD}` },
			body: JSON.stringify({ ...body, action, agentKey: key, ver: BUILD }),
		},
		timeoutMs,
	);
	const txt = await res.text();
	let j: Json;
	try {
		j = JSON.parse(txt) as Json;
	} catch {
		throw new Error(`Balasan panel bukan JSON (HTTP ${res.status}): ${txt.slice(0, 100)}`);
	}
	if (!res.ok && j.ok === undefined) throw new Error(`Panel menolak (HTTP ${res.status}): ${String(j.message ?? "").slice(0, 160)}`);
	// Dimatikan dari panel (tombol "Matikan agen"): dicatat per kunci; loop utama melepas akun itu dan, bila tak ada akun tersisa,
	// agen menutup diri TOTAL (agentStoppedExit). Berlaku untuk balasan endpoint mana pun (poll, Lap Admin, Invest, Toto).
	if (j.code === "stopped") stoppedKeys.set(key, String(j.message ?? "Agen dimatikan dari panel."));
	return j;
}
/** kunci -> pesan "dimatikan dari panel" */
const stoppedKeys = new Map<string, string>();

/** Semua akun agen ini dimatikan dari panel: beri tahu pemakai laptop, lalu keluar dengan kode 2 -> kd-agent.cmd TIDAK
 *  memulai ulang agen (cmd v2: keluar; cmd lama: berhenti menunggu tombol). Nyala lagi = izinkan di panel + jalankan kd-agent.cmd. */
function agentStoppedExit(msg: string): never {
	log(`⛔ ${msg}`);
	writeStatus("error", msg);
	alertUser("stopped", msg, 0);
	try {
		writeFileSync(PID_FILE, "{}");
	} catch {
		/* abaikan */
	}
	process.exit(2);
}

// ---------------------------------------------------------------------------
// Satu akun (satu kunci). Satu agen boleh memegang beberapa kunci (beberapa akun panel di kantor yang sama).
// ---------------------------------------------------------------------------
type Acct = {
	key: string;
	label: string;
	user: string;
	pollSec: number;
	totoPollSec: number;
	nextAuto: number;
	nextToto: number;
	lastErr: string;
	lastErrAt: number;
	netFails: number; // poll gagal berturut-turut karena jaringan
	downSince: number; // kapan putus (0 = tersambung)
	downReported: boolean;
};
// Jaringan kantor putus-nyambung: SATU kegagalan tidak dilaporkan (agen mengulang diam-diam). Baru dilaporkan bila gagal
// berturut-turut sebanyak ini (~1 menit), lalu "tersambung lagi" dicatat begitu pulih.
const NET_FAILS_BEFORE_WARN = 3;

function reportErr(a: Acct, msg: string): void {
	// pesan sama tidak diulang tiap beberapa detik (layar tetap terbaca)
	if (msg === a.lastErr && Date.now() - a.lastErrAt < 10 * 60_000) return;
	a.lastErr = msg;
	a.lastErrAt = Date.now();
	log(`⚠ ${a.label}: ${msg}`);
}

async function autoCycle(cfg: Cfg, a: Acct): Promise<void> {
	let empty = 0;
	for (let i = 0; i < 30; i++) {
		const r = await api(cfg, a.key, "agentPoll");
		if (!r.ok) {
			if (r.code === "stopped") return; // ditangani loop utama (agen menutup diri)
			reportErr(a, String(r.message ?? "Panel menolak agen."));
			if (r.code === "bad_key" || r.code === "account") {
				writeStatus("error", String(r.message ?? ""));
				alertUser("key:" + a.key.slice(-6), `${a.label} (${maskKey(a.key)}): ${String(r.message ?? "ditolak panel")}\n\nJalankan kd-agent.cmd lalu tempel kunci baru di popup.`, 6 * 3600_000);
			}
			a.nextAuto = Date.now() + (r.code === "bad_key" || r.code === "account" ? 5 * 60_000 : 30_000);
			return;
		}
		if (a.downSince) {
			if (a.downReported) {
				log(`✓ ${a.label}: tersambung lagi ke panel (putus ±${Math.round((Date.now() - a.downSince) / 1000)} dtk).`);
				writeStatus("online", `Tersambung lagi sebagai ${a.label}`, [a.user]);
			}
			a.downSince = 0;
			a.downReported = false;
		}
		a.netFails = 0;
		if (a.user !== String(r.user ?? "")) {
			a.user = String(r.user ?? "");
			a.label = `akun ${a.user}`;
			log(`✓ Tersambung ke panel sebagai ${a.label}.`);
			writeStatus("online", `Tersambung sebagai ${a.label}`, [a.user]);
		}
		if (Number(r.lap) > 0) await lapCycle(cfg, a).catch((e) => log(`⚠ ${a.label} · Lap Admin: ${errMsg(e)}`));
		if (r.investTest) await investTest(cfg, a, String(r.investTest)).catch((e) => log(`⚠ ${a.label} · cek sesi Invest: ${errMsg(e)}`));
		if (Number(r.invest) > 0) await investCycle(cfg, a).catch((e) => log(`⚠ ${a.label} · Invest: ${errMsg(e)}`));
		a.lastErr = "";
		a.pollSec = Math.max(5, Number(r.pollSec) || 10);
		a.totoPollSec = Math.max(20, Number(r.totoPollSec) || 60);
		const next = (r.next ?? {}) as Json;
		if (!next.ok) {
			reportErr(a, String(next.message ?? "Gagal mengambil job."));
			break;
		}
		if (next.done) {
			if (next.message && String(next.message).includes("belum aktif")) reportErr(a, String(next.message));
			break;
		}
		const job = next.job as Json | null;
		if (!job) {
			if (next.note) log(`${a.label}: ${String(next.note)}`);
			if (++empty >= 3) break;
			continue;
		}
		empty = 0;
		await runJob(cfg, a, job, !!next.allowNextDay);
	}
	a.nextAuto = Date.now() + a.pollSec * 1000;
}

async function runJob(cfg: Cfg, a: Acct, job: Json, allowNextDay: boolean): Promise<void> {
	const session = { website: String(job.website), baseUrl: String(job.baseUrl), phpsessid: String(job.phpsessid), ua: String(job.ua || "") };
	const plan = { ok: true as const, market: String(job.market), prizes: (job.prizes as string[]) ?? [], date: String(job.date), key: "" };
	const id = Number(job.id);
	const retry = !!job.retry;
	const dryRun = !!job.dryRun;
	const tag = `${a.label} · ${session.website} ${plan.market}`;
	if (job.totalsOnly) {
		try {
			const code = await findMarketCode(adminFetch, session, plan.market);
			const rt = await readPrediksiLastTotals({ f: adminFetch, sess: session, code, market: plan.market });
			await api(cfg, a.key, "agentDone", {
				data: { jobId: id, ok: "1", stage: "prediksi", period: String(rt.last.period), numbers: rt.last.numbers.join("/"), omset: rt.totals.omset, referal: rt.totals.referal, menang: rt.totals.menang },
			});
			log(`${tag} (baca Total) -> omset ${rt.totals.omset}`);
		} catch (e) {
			await api(cfg, a.key, "agentDone", { data: { jobId: id, ok: "0", stage: "prediksi", detail: errMsg(e).slice(0, 300) } }).catch(() => {});
			log(`${tag} (baca Total) -> GAGAL: ${errMsg(e)}`);
		}
		return;
	}
	log(`${tag} ${plan.prizes.join("/")}${dryRun ? " (UJI, tanpa kirim)" : retry ? " (percobaan ulang)" : ""} -> mulai`);
	let r: Awaited<ReturnType<typeof runAutoInput>>;
	try {
		r = await runAutoInput({ session, plan, fetchFn: adminFetch, dryRun, allowNextDay, resumePeriod: !dryRun && retry ? String(job.period || "") || undefined : undefined });
	} catch (e) {
		r = { ok: false, stage: "cek", detail: "Agen laptop error: " + errMsg(e).slice(0, 160), period: "" };
	}
	const data = {
		jobId: id,
		ok: r.ok ? "1" : "0",
		stage: r.stage,
		period: r.period || "",
		detail: r.detail.slice(0, 480),
		note: r.totalsNote || "",
		retry: retry ? "1" : "0",
		omset: r.totals?.omset,
		referal: r.totals?.referal,
		menang: r.totals?.menang,
	};
	// Laporan WAJIB sampai: job RUNNING yang tak dilaporkan jadi "terputus". Coba 3x dengan jeda.
	for (let t = 0; t < 3; t++) {
		try {
			await api(cfg, a.key, "agentDone", { data });
			break;
		} catch (e) {
			if (t === 2) log(`⚠ ${tag}: gagal melapor ke panel (${errMsg(e)}). Cek Riwayat Job.`);
			else await sleep(3000 * (t + 1));
		}
	}
	log(`${tag} -> ${r.ok ? "BERHASIL" : "GAGAL (" + r.stage + "): " + r.detail.slice(0, 140)}`);
}

async function totoCycle(cfg: Cfg, a: Acct): Promise<void> {
	a.nextToto = Date.now() + a.totoPollSec * 1000;
	const r = await api(cfg, a.key, "agentTotoNext");
	if (r.ok === false && r.code) return; // masalah kunci/akun sudah dilaporkan autoCycle
	const sites = (Array.isArray(r.websites) ? r.websites : []) as Json[];
	if (r.done || !sites.length) return;
	for (const w of sites) {
		const sess = { website: String(w.website), baseUrl: String(w.baseUrl), phpsessid: String(w.phpsessid), ua: String(w.ua || "") };
		let rows: Awaited<ReturnType<typeof collectTotoAdminRows>> = {};
		try {
			rows = await collectTotoAdminRows(adminFetch, sess, String(w.since));
		} catch (e) {
			log(`${a.label} · Toto ${sess.website}: baca admin gagal (${errMsg(e)})`);
		}
		const done = await api(cfg, a.key, "agentTotoDone", { website: sess.website, rows }).catch((e) => ({ ok: false, message: errMsg(e) }) as Json);
		log(`${a.label} · Toto ${sess.website} -> ${done.ok ? (done.summary ? JSON.stringify(done.summary) : "ok") : "GAGAL: " + String(done.message ?? "?")}`);
	}
}

// ---------------------------------------------------------------------------
// LAP ADMIN (TARIK DATA) lewat laptop: kode scraper = scrape.mjs yang SAMA dengan GitHub Actions, diambil dari panel (yang
// membacanya dari repo scraper) lalu di-import. Permintaan ke admin memakai adminFetch (DNS aman + sambungan dipertahankan,
// langsung dari IP kantor). Hasil dikirim ke panel lewat agentLapDone -> disimpan dengan logika yang sama seperti GitHub.
// ---------------------------------------------------------------------------
type Scraper = {
	scrapeAdminSite: (o: Record<string, unknown>) => Promise<{ ok: boolean; data: Record<string, unknown[]>; errors: Record<string, string> }>;
};
let scraper: { v: string; mod: Scraper } | null = null;
async function loadScraper(cfg: Cfg, a: Acct): Promise<Scraper> {
	const r = await api(cfg, a.key, "agentLapScraper", { have: scraper?.v ?? "" }, 90_000);
	if (!r.ok) throw new Error(String(r.message ?? "Panel menolak mengirim kode scraper."));
	const v = String(r.v ?? "");
	if (scraper && scraper.v === v) return scraper.mod;
	if (typeof r.code !== "string" || !/^[0-9a-f]{12}$/.test(v)) throw new Error("Kode scraper dari panel tidak utuh.");
	const file = join(HERE, "kd-lap-scraper.mjs");
	writeFileSync(file, r.code, "utf8");
	const mod = (await import(pathToFileURL(file).href + "?v=" + v)) as Scraper;
	if (typeof mod.scrapeAdminSite !== "function") throw new Error("Kode scraper tidak punya scrapeAdminSite.");
	scraper = { v, mod };
	return mod;
}

async function lapCycle(cfg: Cfg, a: Acct): Promise<void> {
	for (let i = 0; i < 10; i++) {
		const r = await api(cfg, a.key, "agentLapNext");
		if (!r.ok) return reportErr(a, `Lap Admin: ${String(r.message ?? "ditolak panel")}`);
		const job = r.job as Json | null;
		if (!job) return;
		const tag = `${a.label} · Lap Admin ${String(job.website || "")} ${String(job.startDate)}..${String(job.endDate)}`;
		log(`${tag} -> mulai tarik data`);
		const t0 = Date.now();
		let out: { ok: boolean; data: Record<string, unknown[]>; errors: Record<string, string> };
		try {
			const mod = await loadScraper(cfg, a);
			out = await mod.scrapeAdminSite({
				linkAdmin: job.linkAdmin,
				cookieAdmin: job.cookieAdmin,
				startDate: job.startDate,
				endDate: job.endDate,
				ua: job.ua,
				fetchImpl: (url: string, init: RequestInit, t: number) => adminFetch(url, init, t),
				log: (m: string) => log(`${tag}: ${m}`),
			});
		} catch (e) {
			out = { ok: false, data: {}, errors: { agent: "Agen laptop error: " + errMsg(e) } };
		}
		// Hasil WAJIB sampai (jaringan putus-nyambung): ulang sampai 6x dengan jeda makin panjang.
		let sent = false;
		for (let t = 0; t < 6 && !sent; t++) {
			try {
				const d = await api(cfg, a.key, "agentLapDone", { jobId: job.id, ok: out.ok, data: out.data, errors: out.errors }, 120_000);
				sent = true;
				if (!d.ok) log(`⚠ ${tag}: panel menolak hasil (${String(d.message ?? "?")}).`);
			} catch (e) {
				if (t === 5) log(`⚠ ${tag}: gagal mengirim hasil ke panel (${errMsg(e)}). Klik TARIK DATA lagi.`);
				else await sleep(4000 * (t + 1));
			}
		}
		const secs = Math.round((Date.now() - t0) / 1000);
		log(`${tag} -> ${out.ok ? "SELESAI" : "GAGAL"} (${secs} dtk)${Object.keys(out.errors).length ? " · " + Object.values(out.errors).join("; ").slice(0, 200) : ""}`);
	}
}

// ---------------------------------------------------------------------------------------------------------------------------
// AutoCheck Invest lewat laptop: pemindaian per pasaran memakai scanMarket yang SAMA dengan server (src/lib/invest-parse), hanya
// halamannya diambil dari IP kantor. Tiap pasaran dilaporkan ke panel (state, hasil & pesan akhir tetap diurus server).
// ---------------------------------------------------------------------------------------------------------------------------
function investFetcher(baseUrl: string, headers: Record<string, string>) {
	return async (path: string): Promise<string> => {
		let lastErr: unknown;
		for (let i = 0; i < 3; i++) {
			try {
				const res = await adminFetch(baseUrl + path, { method: "GET", headers, redirect: "manual" });
				const body = await res.text();
				const blocked = investBlockedReason(body);
				if (blocked) throw new InvestBlocked(`Situs agen memblokir LAPTOP kantor juga (${blocked}).`);
				if (investIsLoginPage(res.headers.get("location") || "", body)) throw new InvestSessionExpired();
				const down = investSiteDownReason(body);
				if (down) throw new InvestSiteDown(down);
				return body;
			} catch (e) {
				if (e instanceof InvestSessionExpired || e instanceof InvestSiteDown) throw e;
				lastErr = e;
				await sleep(1000 * (i + 1)); // jaringan kantor putus-nyambung: ulang sebentar
			}
		}
		throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
	};
}

async function investReport(cfg: Cfg, a: Acct, body: Json): Promise<Json> {
	for (let t = 0; ; t++) {
		try {
			return await api(cfg, a.key, "agentInvestReport", body, 60_000);
		} catch (e) {
			if (t >= 5) throw e;
			await sleep(3000 * (t + 1));
		}
	}
}

async function investCycle(cfg: Cfg, a: Acct): Promise<void> {
	const r = await api(cfg, a.key, "agentInvestNext");
	if (!r.ok) return reportErr(a, `Invest: ${String(r.message ?? "ditolak panel")}`);
	const plan = r.plan as Json | null;
	if (!plan) return;
	const tag = `${a.label} · Invest`;
	const doFetch = investFetcher(String(plan.baseUrl), plan.headers as Record<string, string>);
	const ctx = plan.ctx as InvestScanCtx;
	let pas = plan.pas as [string, string][] | null;
	let pasSrc = String(plan.pasSrc || "default");
	let discDiag: string[] = [];
	if (!pas) {
		let d: Awaited<ReturnType<typeof discoverPasaran>>;
		try {
			d = await discoverPasaran(doFetch);
		} catch (e) {
			const kind = e instanceof InvestBlocked ? "blocked" : e instanceof InvestSessionExpired ? "expired" : "down";
			await investReport(cfg, a, { run: plan.run, cursor: Math.max(0, Number(plan.cursor) || 0), total: 0, name: "daftar pasaran", rows: [], error: { kind, message: errMsg(e) } });
			log(`⚠ ${tag}: ${errMsg(e)}`);
			return;
		}
		discDiag = d.discDiag;
		if (d.pas) {
			pas = d.pas;
			pasSrc = d.pasSrc;
			await api(cfg, a.key, "agentInvestPasaran", { pas }).catch(() => null);
		} else pas = plan.defaultPas as [string, string][];
	}
	const total = pas.length;
	let cursor = Math.max(0, Number(plan.cursor) || 0);
	const diag = emptyInvestDiag();
	let probe = "";
	const t0 = Date.now();
	log(`${tag} -> mulai scan dari pasaran ${cursor + 1}/${total}`);
	for (; cursor < total; cursor++) {
		const [kode, nama] = pas[cursor];
		let rows: RawRow[] = [];
		try {
			const out = await scanMarket(doFetch, () => true, kode, nama, ctx, diag, (head0, open) => {
				if (!open && probe.split(" || ").length < 2) {
					const flat = String(head0 || "").replace(/\s+/g, " ").trim();
					const around = flat.match(/.{0,40}periode.{0,120}/i);
					probe += (probe ? " || " : "") + nama + `(len${flat.length}):` + (around ? around[0] : flat.slice(0, 200));
				}
			});
			rows = out.rows;
		} catch (e) {
			if (e instanceof InvestSessionExpired || e instanceof InvestSiteDown) {
				await investReport(cfg, a, { run: plan.run, cursor, total, name: nama, rows: [], error: { kind: e instanceof InvestSessionExpired ? "expired" : e instanceof InvestBlocked ? "blocked" : "down", message: e.message } });
				log(`⚠ ${tag}: ${e instanceof InvestSessionExpired ? "SESSION EXPIRED di " + nama + " — perbarui PHPSESSID di menu Invest" : e.message}`);
				return;
			}
			// galat lain = baris (ERROR) untuk pasaran ini, scan lanjut (sama seperti server)
			rows = [{ tanggal: ctx.today, bettor: "(ERROR)", pasaran: nama, periode: "-", game: String(errMsg(e) || "error").slice(0, 120), line: 0, limitVal: 0 }];
		}
		const last = cursor + 1 >= total;
		const rep = await investReport(cfg, a, {
			run: plan.run,
			cursor: cursor + 1,
			total,
			name: last ? nama : pas[cursor + 1][1],
			rows,
			...(last ? { done: true, pasSrc, discDiag, diag, probe } : {}),
		});
		if (!rep.ok || rep.stop) {
			if (!last) log(`${tag}: scan dihentikan dari panel (reset / dijalankan ulang).`);
			break;
		}
	}
	log(`${tag} -> selesai (${Math.round((Date.now() - t0) / 1000)} dtk, ${diag.overLimit} baris lewat batas)`);
}

/** Tombol CEK KONEKSI / SESSION di menu Invest: ambil agentoverview.php dari IP kantor lalu laporkan. */
async function investTest(cfg: Cfg, a: Acct, nonce: string): Promise<void> {
	const info = await api(cfg, a.key, "agentInvestTestInfo", { nonce });
	if (!info.ok) return; // permintaan sudah dijawab / dibatalkan
	const plan = info.target as Json | null;
	let ok = false;
	let message: string;
	try {
		if (!plan?.baseUrl) throw new Error("Setting Invest tidak terbaca dari panel.");
		const html = await investFetcher(String(plan.baseUrl), plan.headers as Record<string, string>)("agentoverview.php");
		ok = true;
		message = `Session valid (${html.length} bytes diterima).`;
	} catch (e) {
		message = e instanceof InvestSessionExpired ? "Session sudah tidak valid / expired. Ambil PHPSESSID baru dari browser lalu simpan." : errMsg(e);
	}
	await api(cfg, a.key, "agentInvestTestDone", { nonce, ok, message });
	log(`${a.label} · cek sesi Invest: ${ok ? "VALID" : "GAGAL — " + message}`);
}

/** Versi agen di panel berbeda -> agen MENGUNDUH sendiri versi baru (lewat DNS aman) ke kd-agent.new.mjs lalu keluar (kode 3);
 *  kd-agent.cmd memindahkannya ke kd-agent.mjs dan menjalankannya lagi. Unduhan diverifikasi (penanda versi) sebelum dipakai. */
async function downloadNewerBuild(cfg: Cfg): Promise<boolean> {
	if (BUILD === "dev") return false;
	try {
		const r = await netFetch(cfg.panelUrl + "/kd-agent-version.json", { headers: { "cache-control": "no-cache" } }, 15_000);
		const j = (await r.json()) as { v?: string };
		if (!j.v || j.v === BUILD || !/^[0-9a-f]{12}$/.test(j.v)) return false;
		const code = await (await netFetch(cfg.panelUrl + "/kd-agent.mjs", { headers: { "cache-control": "no-cache" } }, 90_000)).text();
		if (!code.startsWith(`globalThis.__KD_AGENT_BUILD__ = ${JSON.stringify(j.v)};`)) {
			log("Unduhan versi baru agen tidak utuh — tetap memakai versi sekarang.");
			return false;
		}
		writeFileSync(join(HERE, "kd-agent.new.mjs"), code, "utf8");
		return true;
	} catch {
		return false;
	}
}

function banner(): void {
	console.log("==========================================================");
	console.log(" KD AGEN LAPTOP — Auto Prediksi & Lap Admin lewat IP kantor");
	console.log(CMD_V2 ? " Setelah tersambung, agen berjalan TERSEMBUNYI (tanpa jendela)." : " Biarkan jendela ini TERBUKA. Tutup = Jalur Kedua (Laptop kantor) berhenti.");
	console.log("==========================================================");
}

async function whoami(cfg: Cfg, key: string): Promise<KeyInfo & { msg?: string }> {
	try {
		const r = await api(cfg, key, "agentWhoami", {}, 30_000);
		if (r.ok) return { key, user: String(r.user ?? "") };
		return { key, bad: r.code === "bad_key", msg: String(r.message ?? "") };
	} catch (e) {
		return { key, msg: errMsg(e) }; // jaringan: tidak bisa dipastikan -> kunci tetap disimpan
	}
}

/** Minta kunci (popup / konsol). Kosong = kunci lama. Kunci baru dicek ke panel lalu digabung (akun sama diganti). */
async function chooseKeys(cfg: Cfg, interactiveWait: number): Promise<"ok" | "cancel" | "none"> {
	const old = cfg.keys;
	const msg = old.length
		? `Tempel kunci agen BARU bila kunci dibuat ulang di panel (Auto Prediksi > Jalur Kedua).\nKosongkan lalu Enter = pakai kunci lama (${old.map(maskKey).join(", ")}).`
		: "Tempel kunci agen dari panel: Auto Prediksi > Jalur Kedua > Laptop kantor > Buat kunci agen > Salin.";
	let error = "";
	for (let attempt = 0; attempt < 4; attempt++) {
		let k: string;
		if (CMD_V2 && !NO_POPUP && attempt === 0) console.log("Popup kunci dibuka… (tidak terlihat? cek taskbar / Alt+Tab. Tanpa popup: kd-agent.cmd --konsol)");
		const pop = CMD_V2 && !NO_POPUP ? keyPopup({ message: msg, waitSec: old.length ? interactiveWait : 0, error }) : null;
		if (CMD_V2 && !NO_POPUP && !pop) console.log("Popup tidak bisa dibuka — isi kunci di jendela ini.");
		if (pop && pop.action === "cancel") return "cancel";
		if (pop) k = pop.key;
		else {
			console.log("");
			if (error) console.log("  " + error);
			console.log(msg.replace("\n", "\n  "));
			k = await askKey(old.length ? "Kunci baru (kosong = kunci lama): " : "Tempel kunci agen lalu tekan Enter: ", old.length > 0, old.length ? interactiveWait : 0);
		}
		if (!k) return old.length ? "ok" : "none";
		if (!KEY_RE.test(k)) {
			error = "Format kunci salah: harus diawali kda_ dan disalin utuh.";
			continue;
		}
		console.log("Memeriksa kunci ke panel…");
		const me = await whoami(cfg, k);
		if (me.bad) {
			error = "Kunci ditolak panel (sudah dicabut / salah salin). Salin ulang dari panel.";
			continue;
		}
		const olds = await Promise.all(old.filter((x) => x !== k).map((x) => whoami(cfg, x)));
		cfg.keys = mergeAgentKeys(k, me.user, olds);
		saveCfg(cfg);
		log(`Kunci ${maskKey(k)}${me.user ? " (akun " + me.user + ")" : ""} disimpan di kd-agent.json (jangan bagikan file ini). Total ${cfg.keys.length} kunci.`);
		return "ok";
	}
	return old.length ? "ok" : "none";
}

/** kd-agent.cmd dijalankan (klik dua kali / startup): popup kunci -> hentikan agen lama -> jalankan agen tersembunyi ->
 *  tunggu tersambung. Tersambung = jendela menutup sendiri; gagal = jendela tetap terbuka menampilkan sebabnya. */
async function setupMode(cfg: Cfg): Promise<number> {
	banner();
	if (process.argv.includes("--stop")) {
		console.log(stopPreviousAgent(PID_FILE) ? "✓ Agen tersembunyi dihentikan. Jalankan kd-agent.cmd untuk menyalakan lagi." : "Tidak ada agen tersembunyi yang berjalan.");
		await sleep(4000);
		return 0;
	}
	if (process.argv.includes("--log")) {
		openLogWindow(LOG_FILE);
		return 0;
	}
	const adding = process.argv.includes("--tambah-kunci");
	const res = await chooseKeys(cfg, adding ? 0 : 30);
	if (res === "cancel") {
		console.log("Dibatalkan — agen yang sedang berjalan (bila ada) tidak diubah.");
		await sleep(2500);
		return 0;
	}
	if (res === "none" || !cfg.keys.length) {
		console.log("Kunci agen belum diisi. Jalankan kd-agent.cmd lagi dan tempel kuncinya.");
		await askKey("Tekan Enter untuk menutup…", true);
		return 2;
	}
	if (stopPreviousAgent(PID_FILE)) console.log("Agen lama dihentikan.");
	const t0 = Date.now();
	writeStatus("starting", "");
	const started = launchHidden(CMD_PATH, HERE);
	console.log(started ? "Menjalankan agen di latar belakang… (menunggu tersambung ke panel)" : "Mode tersembunyi gagal — agen dijalankan di jendela biasa.");
	if (!started) {
		launchVisible(CMD_PATH, HERE);
		await sleep(3000);
		return 0;
	}
	for (let i = 0; i < 180; i++) {
		await sleep(500);
		let st: { at?: number; state?: string; msg?: string; users?: string[] } = {};
		try {
			st = JSON.parse(readFileSync(STATUS_FILE, "utf8"));
		} catch {
			/* belum ada */
		}
		if ((st.at ?? 0) < t0 || st.state === "starting") continue;
		if (st.state === "online") {
			console.log(`✓ ${st.msg}. Agen berjalan TERSEMBUNYI — jendela ini menutup sendiri.`);
			console.log("  Ganti kunci / cek status: jalankan kd-agent.cmd lagi. Log: kd-agent.log di folder ini.");
			await sleep(4000);
			return 0;
		}
		console.log(`⚠ ${st.state === "error" ? "Agen ditolak panel" : "Panel belum terjangkau"}: ${st.msg}`);
		break;
	}
	console.log("Agen tetap berjalan di latar belakang dan terus mencoba sendiri. Jendela log dibuka supaya terlihat prosesnya.");
	openLogWindow(LOG_FILE);
	await askKey("Tekan Enter untuk menutup jendela ini (agen tetap jalan)…", true, 120);
	return 0;
}

async function main(): Promise<void> {
	const major = Number(process.versions.node.split(".")[0]);
	if (major < 18) {
		banner();
		log(`Node.js ${process.versions.node} terlalu lama. Pasang Node.js LTS terbaru dari https://nodejs.org lalu jalankan lagi.`);
		process.exit(2);
	}
	setNetDiag((m) => log(m));
	const cfg = readCfg();
	if (!cfg.panelUrl) {
		log("Alamat panel kosong di kd-agent.json (panelUrl). Unduh ulang agen dari menu Auto Prediksi.");
		process.exit(2);
	}
	const envKey = String(process.env.KD_AGENT_KEY || "").trim();
	if (KEY_RE.test(envKey) && !cfg.keys.includes(envKey)) cfg.keys.push(envKey);
	if (process.argv.includes("--setup") && CMD_V2 && IS_WIN) process.exit(await setupMode(cfg));
	if (!BG) banner();
	if (BG) {
		try {
			writeFileSync(PID_FILE, JSON.stringify({ cmd: process.ppid, node: process.pid, at: Date.now() }));
		} catch {
			/* hanya bantuan */
		}
	} else if (!cfg.keys.length || process.argv.includes("--tambah-kunci") || process.argv.includes("--setup")) {
		// kd-agent.cmd lama / non-Windows: jendela terlihat, kunci diminta di konsol (kosong = kunci lama)
		const r = await chooseKeys(cfg, cfg.keys.length ? 30 : 0);
		if (r !== "ok" || !cfg.keys.length) {
			log("Kunci agen belum diisi. Jalankan kd-agent.cmd lagi di jendela ini dan tempel kuncinya.");
			process.exit(2);
		}
	}
	if (!cfg.keys.length) {
		log("Kunci agen belum diisi — jalankan kd-agent.cmd untuk menempel kunci.");
		alertUser("nokey", "Kunci agen belum diisi. Jalankan kd-agent.cmd lalu tempel kunci agen di popup.", 0);
		process.exit(2);
	}
	log(`Agen versi ${BUILD} · Node ${process.versions.node} · panel ${cfg.panelUrl} · ${cfg.keys.length} kunci${BG ? " · tersembunyi" : ""}`);
	if (IS_WIN && !CMD_V2) log("Tips: unduh ulang kd-agent.cmd dari panel (Auto Prediksi > Jalur Kedua) untuk mode tersembunyi + popup kunci.");
	const accts: Acct[] = cfg.keys.map((k, i) => ({
		key: k,
		label: `kunci #${i + 1}`,
		user: "",
		pollSec: 10,
		totoPollSec: 60,
		nextAuto: 0,
		nextToto: Date.now() + 15_000,
		lastErr: "",
		lastErrAt: 0,
		netFails: 0,
		downSince: 0,
		downReported: false,
	}));
	let nextUpdate = Date.now() + 5_000; // cek versi sebentar setelah mulai, lalu tiap UPDATE_CHECK_MS
	for (;;) {
		for (const a of accts) {
			if (Date.now() >= a.nextAuto) {
				await autoCycle(cfg, a).catch((e) => {
					a.netFails++;
					if (!a.downSince) a.downSince = Date.now();
					if (a.netFails >= NET_FAILS_BEFORE_WARN && !a.downReported) {
						a.downReported = true;
						log(`⚠ ${a.label}: panel belum terjangkau ${a.netFails}x berturut-turut — agen terus mencoba sendiri. (${errMsg(e)})`);
						writeStatus("down", errMsg(e));
						if (a.user) alertUser("net", `Panel belum terjangkau dari laptop ini (${a.label}). Agen tetap berjalan tersembunyi dan mencoba sendiri.\n\nCek internet kantor / laptop.`);
					}
					a.nextAuto = Date.now() + Math.min(30_000, 5_000 * a.netFails);
				});
			}
			// panel sedang tak terjangkau -> Toto menunggu (peringatan jaringan sudah ditangani di atas, tidak digandakan)
			if (a.user && !a.netFails && Date.now() >= a.nextToto) {
				await totoCycle(cfg, a).catch((e) => reportErr(a, `Toto: ${errMsg(e)}`));
			}
		}
		// Akun yang dimatikan dari panel dilepas; tidak ada akun tersisa = agen menutup diri total.
		for (let i = accts.length - 1; i >= 0; i--) {
			const m = stoppedKeys.get(accts[i].key);
			if (m === undefined) continue;
			if (accts.length > 1) log(`⛔ ${accts[i].label}: ${m} (akun lain di agen ini tetap jalan)`);
			accts.splice(i, 1);
			if (!accts.length) agentStoppedExit(m);
		}
		if (Date.now() >= nextUpdate) {
			nextUpdate = Date.now() + UPDATE_CHECK_MS;
			if (await downloadNewerBuild(cfg)) {
				log("Versi agen baru tersedia di panel — memulai ulang untuk memperbarui…");
				process.exit(3);
			}
		}
		const wake = Math.min(...accts.map((a) => Math.min(a.nextAuto, a.user ? a.nextToto : Infinity)), nextUpdate);
		await sleep(Math.max(500, Math.min(wake - Date.now(), 30_000)));
	}
}

main().catch((e) => {
	log(`Agen berhenti: ${errMsg(e)}`);
	alertUser("crash", `Agen berhenti karena galat: ${errMsg(e)}. Agen dimulai ulang otomatis.`);
	process.exit(1);
});
