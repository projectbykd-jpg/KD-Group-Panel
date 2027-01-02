// Mesin scan INVEST — port investPumpScans_ / investScanUser_ / investAggregateUser_.
// Dijalankan oleh Cron Trigger Worker (tiap menit). Tiap tick memproses semua user
// yang state-nya 'running' dengan anggaran waktu, menyimpan progres ke invest_state
// (kolom cursor), lalu tick berikutnya melanjutkan.
import { tsNow } from "./time";
import { logActivity } from "./activity";
import { getTurso } from "./turso";
import {
	INVEST_GAMES,
	INVEST_MAX_PAGES_PER_GAME,
	INVEST_PAGE_SIZE,
	INVEST_PASARAN,
	INVEST_PERIODE_LOOKBACK,
	InvestBlocked,
	InvestSessionExpired,
	InvestSiteDown,
	INVEST_BLOCKED_SERVER_HINT,
	investCookieHeader,
	investFetch,
	investGetState,
	investLoadConfig,
	investRunningUsers,
	investSetState,
	ensureInvestPasaranColumn,
	type InvestConfig,
} from "./invest";
import { adminUserAgentFor, getProxy } from "./auto-input";
import { discoverPasaran, emptyInvestDiag, scanMarket, type InvestScanCtx, type InvestScanDiag, type RawRow } from "./invest-parse";

const OFFSET_MS = 7 * 60 * 60 * 1000;
// Anggaran pendek: pump sekarang dipanggil juga lewat ctx.waitUntil dari tiap
// polling investGetStatus (tiap ~4 dtk), yang punya batas wall-clock ~30 dtk.
// Scan maju sedikit-sedikit tapi terus-menerus selama halaman dibuka.
const USER_SLICE_MS = 22_000; // maks per user per tick
const PUMP_BUDGET_MS = 25_000; // total per tick
// Cloudflare membatasi 50 subrequest per invocation (plan Free) — fetch ke panel
// agen MAUPUN query Turso/D1 (investGetState/investSetState/flushRaw/dst) SAMA-SAMA
// terhitung. 42 kemarin nyaris pas 50 -> begitu 1 pasaran butuh banyak halaman
// (mis. SYDNEY), invocation KENA "Too many subrequests" -> exception platform yang
// TIDAK lewat try/catch kita -> tidak sempat cursor++/simpan state -> scan macet
// permanen di pasaran itu (bukan error yang kelihatan di UI). Turunkan jauh di bawah
// 50 supaya selalu ada sisa utk overhead Turso (~8-10 request/tick).
const FETCH_BUDGET_PER_TICK = 28;
const RAW_FLUSH_AT = 300;

function dateKeyTZ(offsetDays = 0): string {
	return new Date(Date.now() + OFFSET_MS + offsetDays * 864e5).toISOString().slice(0, 10);
}

async function flushRaw(env: Env, owner: string, buffer: RawRow[]): Promise<void> {
	if (!buffer.length) return;
	const rows = buffer.splice(0, buffer.length);
	const stmts = rows.map((r) =>
		getTurso(env).prepare(
			`INSERT OR IGNORE INTO invest_raw (owner, tanggal, bettor, pasaran, periode, game, line, limit_val)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
		).bind(owner, r.tanggal, r.bettor, r.pasaran, r.periode, r.game, r.line, r.limitVal),
	);
	for (let i = 0; i < stmts.length; i += 50) await getTurso(env).batch(stmts.slice(i, i + 50));
}

// ---------------------------------------------------------------------------
// Scan 1 user dari cursor sampai selesai / deadline / sesi mati.
// ---------------------------------------------------------------------------
export async function investScanUser(env: Env, user: string, deadlineMs: number, maxFetches = FETCH_BUDGET_PER_TICK): Promise<void> {
	let st = await investGetState(env, user);
	if (st.state !== "running") return;

	const cfg = await investLoadConfig(env, user);
	// Tiap instalasi panel agen (ag / agwl12 / dst) punya ID pasaran (pNNNN)
	// SENDIRI. List hardcoded INVEST_PASARAN hanya cocok utk ag.suksesbogil.com —
	// panel lain balikin halaman "pilih pasaran" krn kode tidak dikenal.
	// Jadi: coba baca daftar pasaran langsung dari <select> di admin_invoice13.php.
	let pas: [string, string][] = INVEST_PASARAN;
	let pasSrc = "default";
	const discDiag: string[] = [];
	// 1) Daftar pasaran TERSIMPAN (di-set manual dari Setting utk panel yg dropdown-
	//    nya di-render JS spt agwlXX). Prioritas tertinggi.
	const stored = storedPasaran(cfg);
	if (stored) {
		pas = stored;
		pasSrc = "tersimpan(" + pas.length + ")";
	}
	// 2) Auto-discovery dari <select> di halaman panel (kalau belum ada list tersimpan).
	//    Dropdown bisa ada di beberapa halaman tergantung varian panel.
	if (pasSrc === "default") {
		// agent_bt.php = frame menu semua panel suksesbogil; di situ <select> "Pilih Pasar" (format value="NAMA,pXXXX"). Kode pXXXX
		// BEDA tiap panel DAN kadang beda tiap agen — INVEST_PASARAN hardcoded sudah usang. Jadi agent_bt.php PALING utama.
		const d = await discoverPasaran((path) => investFetch(cfg, path));
		discDiag.push(...d.discDiag);
		if (d.pas) {
			pas = d.pas;
			pasSrc = d.pasSrc;
		}
		// PENTING: simpan hasil discovery ke invest_config supaya tick BERIKUTNYA
		// langsung pakai jalur "tersimpan" (0 fetch tambahan) alih-alih mengulang
		// sampai 10 fetch discovery TIAP tick -> itu yang bikin scan seret/macet
		// (anggaran wall-clock habis buat discovery, market tidak sempat diproses).
		if (pasSrc !== "default") await savePasaranList(env, user, pas);
	}
	let cursor = Number(st.cursor || 0);

	const scanCtx = investScanCtx(cfg);
	const today = scanCtx.today;
	const buffer: RawRow[] = [];

	if (cursor === 0) {
		await getTurso(env).prepare(`DELETE FROM invest_raw WHERE owner = ?`).bind(user).run();
		await investSetState(env, user, { state: "running", cursor, total: pas.length, message: "Scan berjalan…" });
	}

	// Wrapper penghitung subrequest.
	let fetches = 0;
	const doFetch = (path: string): Promise<string> => {
		fetches++;
		return investFetch(cfg, path);
	};
	const budgetLeft = () => Date.now() < deadlineMs && fetches < maxFetches;

	const pauseAndReturn = async () => {
		await flushRaw(env, user, buffer);
		await investSetState(env, user, {
			state: "running",
			cursor,
			message: `Scan berjalan — pasaran ${cursor}/${pas.length}…`,
		});
	};

	let scannedThisTick = 0;
	let probeSnippet = "";
	// Diagnostik ringkas — kenapa 0 data?
	const diag = emptyInvestDiag();
	for (; cursor < pas.length; cursor++) {
		if (!budgetLeft()) {
			await pauseAndReturn();
			return;
		}

		const [kode, nama] = pas[cursor];
		// Update progres yang kelihatan (nama pasaran + posisi) setiap 3 pasaran,
		// supaya user lihat scan benar-benar bergerak.
		if (scannedThisTick % 3 === 0) {
			await investSetState(env, user, {
				state: "running",
				cursor,
				message: `Scan pasaran ${cursor + 1}/${pas.length} — ${nama}…`,
			});
		}
		scannedThisTick++;
		const marketBuffer: RawRow[] = [];
		let aborted = false;
		try {
			const r = await scanMarket(doFetch, budgetLeft, kode, nama, scanCtx, diag, (head0, open) => {
				// Diagnostik: kalau pasaran pertama tidak menghasilkan periode sama sekali, simpan cuplikan body-nya supaya ketahuan
				// situs balikin apa (login page tak dikenal? "Information"? kosong?). Dipakai di pesan akhir bila 0 data.
				if (!open && probeSnippet.split(" || ").length < 2) probeSnippet = addProbe(probeSnippet, nama, head0);
			});
			marketBuffer.push(...r.rows);
			aborted = r.aborted;
		} catch (e) {
			if (e instanceof InvestSessionExpired) {
				await flushRaw(env, user, buffer);
				await investSetState(env, user, {
					state: "session_expired",
					cursor,
					message: `SESSION EXPIRED di ${nama}. Tempel PHPSESSID baru, SIMPAN, lalu klik LANJUTKAN SCAN.`,
				});
				return;
			}
			if (e instanceof InvestBlocked) {
				// Diblokir (IP server panel): simpan posisi, lalu investPumpUser memutuskan (alihkan ke laptop / jeda dengan petunjuk).
				await flushRaw(env, user, buffer);
				await investSetState(env, user, { state: "running", cursor, message: e.message });
				throw e;
			}
			if (e instanceof InvestSiteDown) {
				// Situs agen down / maintenance -> tidak ada gunanya lanjut 63 pasaran.
				await flushRaw(env, user, buffer);
				await investSetState(env, user, {
					state: "paused",
					cursor,
					message: `${e.message} Klik LANJUTKAN SCAN saat situs sudah normal.`,
				});
				return;
			}
			marketBuffer.length = 0;
			marketBuffer.push({
				tanggal: today,
				bettor: "(ERROR)",
				pasaran: nama,
				periode: "-",
				game: String((e instanceof Error ? e.message : String(e)) || "error").slice(0, 120),
				line: 0,
				limitVal: 0,
			});
			aborted = false;
		}

		buffer.push(...marketBuffer);
		if (buffer.length >= RAW_FLUSH_AT) await flushRaw(env, user, buffer);
		if (aborted) {
			// Anggaran tick habis di tengah pasaran ini. TIDAK ada checkpoint di dalam
			// pasaran, jadi kalau tidak maju cursor-nya, tick berikutnya mengulang
			// pasaran yang sama dari awal -> kalau agen lambat, scan stuck di 0/63
			// selamanya. Jadi: simpan yang sudah didapat (parsial) lalu MAJU.
			cursor++;
			await pauseAndReturn();
			return;
		}
	}

	await flushRaw(env, user, buffer);
	await finishInvestScan(env, user, pas.length, pasSrc, discDiag, diag, probeSnippet);
}

function addProbe(probeSnippet: string, nama: string, head0: string): string {
	const flat = String(head0 || "").replace(/\s+/g, " ").trim();
	// Fokus ke area input periode + status, bukan cuma awal <style>.
	const around = flat.match(/.{0,40}periode.{0,120}/i);
	return probeSnippet + (probeSnippet ? " || " : "") + nama + `(len${flat.length}):` + (around ? around[0] : flat.slice(0, 200));
}

/** Konteks pemindaian satu pasaran (sama untuk pump Worker dan agen laptop). */
export function investScanCtx(cfg: InvestConfig): InvestScanCtx {
	return {
		today: dateKeyTZ(0),
		yesterday: dateKeyTZ(-1),
		limits: { "2D": cfg.LIMIT_2D, "3D": cfg.LIMIT_3D, "4D": cfg.LIMIT_4D },
		lookback: INVEST_PERIODE_LOOKBACK,
		pageSize: INVEST_PAGE_SIZE,
		maxPagesPerGame: INVEST_MAX_PAGES_PER_GAME,
		games: INVEST_GAMES,
	};
}

/** Akhir scan: agregasi invest_raw -> hasil, pesan (dengan diagnostik bila 0 data), state done, log aktivitas. */
async function finishInvestScan(env: Env, user: string, total: number, pasSrc: string, discDiag: string[], diag: InvestScanDiag, probeSnippet: string): Promise<void> {
	const n = await investAggregateUser(env, user);

	// 0 hasil + invest_raw benar-benar kosong = situs tidak mengembalikan data
	// invoice apa pun (bukan "memang tidak ada yang lewat batas"). Beri pesan jelas.
	let message = `Scan selesai — ${n} user lewat batas.`;
	if (n === 0) {
		const raw = await getTurso(env)
			.prepare(`SELECT COUNT(*) AS c FROM invest_raw WHERE owner = ?`)
			.bind(user)
			.first<{ c: number }>();
		if (!Number(raw?.c || 0)) {
			message =
				"Scan selesai tapi TIDAK ADA data invoice dari situs agen (0 pasaran mengembalikan data). " +
				"Kemungkinan: sesi PHPSESSID kedaluwarsa, atau situs agen sedang maintenance/error. " +
				"Perbarui PHPSESSID di Setting lalu scan ulang." +
				` [Diag: list=${pasSrc} (${discDiag.join(" ")}), ${diag.periods}/${total} pasaran ada periode, ${diag.withTotals} periode ada total, ${diag.pages} halaman diambil, ${diag.dateSkip} di-skip tanggal, ${diag.overLimit} lewat batas]` +
				(diag.periods < total && probeSnippet ? ` situs balikin: "${probeSnippet}"` : "");
		}
	}

	await investSetState(env, user, {
		state: "done",
		cursor: total,
		finishedAt: tsNow(),
		message,
		warningCount: n,
	});
	try {
		await logActivity(env, user, "INVEST SCAN SELESAI", message, n === 0 ? "INFO" : "BERHASIL", "");
	} catch {
		/* abaikan */
	}
}

// ---------------------------------------------------------------------------
// Agregasi invest_raw -> invest_result (1 baris per bettor)
// ---------------------------------------------------------------------------
export async function investAggregateUser(env: Env, owner: string): Promise<number> {
	const res = await getTurso(env).prepare(
		`SELECT tanggal, bettor, pasaran, periode, game, line, limit_val FROM invest_raw WHERE owner = ?`,
	)
		.bind(owner)
		.all<Record<string, unknown>>();
	const rows = res.results ?? [];

	interface Hit {
		tanggal: string;
		pasaran: string;
		periode?: number | string;
		game?: string;
		line?: number;
		limit?: number;
		over?: number;
		error?: string;
	}
	// DEDUP: kalau pump sempat jalan dobel (KV lock gagal / cron + poll barengan),
	// invest_raw bisa punya baris kembar -> hit & excess ke-hitung berkali-kali
	// ("+520 line lewat batas" dari 1 hit yang sama diulang 25x). Kunci unik hit
	// = bettor|pasaran|periode|game; ambil `line` terbesar.
	const byUser: Record<string, { tgl: Set<string>; pas: Set<string>; hitMap: Map<string, Hit>; errs: Hit[] }> = {};
	for (const r of rows) {
		const tgl = String(r.tanggal ?? "");
		const bettor = String(r.bettor ?? "");
		const pasaran = String(r.pasaran ?? "");
		const per = r.periode;
		const game = String(r.game ?? "");
		const line = Number(r.line) || 0;
		const lim = Number(r.limit_val) || 0;
		if (!byUser[bettor]) byUser[bettor] = { tgl: new Set(), pas: new Set(), hitMap: new Map(), errs: [] };
		const u = byUser[bettor];
		u.tgl.add(tgl);
		if (bettor === "(ERROR)") {
			const ek = pasaran + "|" + (game || "error");
			if (!u.hitMap.has("__e__" + ek)) {
				u.hitMap.set("__e__" + ek, { tanggal: tgl, pasaran, error: game || "error" });
			}
			continue;
		}
		u.pas.add(pasaran);
		const over = line - lim;
		const key = pasaran + "|" + String(per ?? "") + "|" + game;
		const prev = u.hitMap.get(key);
		if (!prev || line > (prev.line || 0)) {
			u.hitMap.set(key, { tanggal: tgl, pasaran, periode: per as string, game, line, limit: lim, over });
		}
	}

	const list = Object.keys(byUser)
		.map((bettor) => {
			const u = byUser[bettor];
			const hits = [...u.hitMap.values()];
			const excess = hits.reduce((s, h) => s + (h.over || 0), 0);
			return {
				user: bettor,
				dates: [...u.tgl].sort(),
				markets: [...u.pas].sort(),
				excess,
				hits: hits.sort((a, b) => {
					const d = a.tanggal < b.tanggal ? -1 : a.tanggal > b.tanggal ? 1 : 0;
					return d !== 0 ? d : (b.over || 0) - (a.over || 0);
				}),
			};
		})
		.sort((a, b) => b.excess - a.excess);

	await getTurso(env).prepare(`DELETE FROM invest_result WHERE owner = ?`).bind(owner).run();
	if (list.length) {
		const now = tsNow();
		const stmts = list.map((x) =>
			getTurso(env).prepare(
				`INSERT INTO invest_result (owner, bettor, dates, markets, excess, hits, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			).bind(owner, x.user, x.dates.join(", "), x.markets.join(", "), x.excess, JSON.stringify(x.hits), now),
		);
		for (let i = 0; i < stmts.length; i += 50) await getTurso(env).batch(stmts.slice(i, i + 50));
	}
	return list.length;
}

// ---------------------------------------------------------------------------
// Pump PER USER — lock per-user, jadi scan tiap user JALAN SENDIRI-SENDIRI
// (user B tidak perlu menunggu scan user A selesai). Dipicu dari:
//  - ctx.waitUntil tiap polling investGetStatus milik user itu
//  - cron (investPump) untuk semua user 'running' — mis. saat halaman ditutup
// ---------------------------------------------------------------------------
export async function investPumpUser(env: Env, user: string, sliceMs = USER_SLICE_MS, maxFetches = FETCH_BUDGET_PER_TICK): Promise<void> {
	if (!user) return;
	const st = await investGetState(env, user);
	if (st.state !== "running") return;
	// Invest lewat agen laptop kantor: server panel TIDAK menyentuh admin (sesi terikat IP kantor) -- agen yang memindai.
	if (await investUsesAgent(env, user)) return;

	const lock = "invest:pump:" + user;
	try {
		if (await env.SESS.get(lock)) return; // pump user ini masih jalan
	} catch {
		/* lanjut tanpa lock */
	}
	try {
		await env.SESS.put(lock, "1", { expirationTtl: 60 });
	} catch {
		/* kuota KV -> lanjut */
	}
	try {
		await investScanUser(env, user, Date.now() + sliceMs, maxFetches);
	} catch (e) {
		if (e instanceof InvestBlocked) {
			await investOnServerBlocked(env, user, e.message);
			return;
		}
		await investSetState(env, user, {
			state: "paused",
			message: "Sempat error (" + (e instanceof Error ? e.message : String(e)) + "). Klik LANJUTKAN SCAN.",
		});
	} finally {
		try {
			await env.SESS.delete(lock);
		} catch {
			/* abaikan */
		}
	}
}

/** Situs agen memblokir server panel. Akun ber-Jalur Kedua "Laptop kantor" -> Invest DIALIHKAN otomatis ke agen (centang
 *  'Tarik lewat Laptop kantor' dinyalakan) dan scan lanjut dari posisi yang sama; selain itu scan dijeda dengan petunjuk. */
async function investOnServerBlocked(env: Env, user: string, why: string): Promise<void> {
	const px = await getProxy(env, user).catch(() => null);
	if (px?.via === "agent") {
		await ensureInvestPasaranColumn(env);
		await getTurso(env).prepare(`UPDATE invest_config SET via_agent = 1 WHERE username = ?`).bind(user).run();
		await investSetState(env, user, { state: "running", message: `${why} Dialihkan OTOMATIS ke laptop kantor — scan lanjut lewat agen (centang 'Tarik lewat Laptop kantor' kini aktif).` });
		await logActivity(env, user, "INVEST_AUTO_LAPTOP", why.slice(0, 200)).catch(() => {});
		return;
	}
	await investSetState(env, user, { state: "paused", message: `${why} ${INVEST_BLOCKED_SERVER_HINT}` });
}

// Dipanggil cron (halaman user ditutup): pump SEMUA user 'running', BERURUTAN,
// slice kecil per user + batas subrequest total (limit CF Free 50/invocation).
// Kalau user sedang aktif membuka halaman, lock per-user milik polling-nya yang
// menang -> cron skip user itu.
/** Giliran pump satu tick: maks floor(anggaran / 8) user, diputar tiap menit; total fetch tidak pernah > anggaran. */
export function pumpTurn(users: string[], nowMs = Date.now(), budget = FETCH_BUDGET_PER_TICK): { turn: string[]; perUserFetch: number } {
	if (!users.length) return { turn: [], perUserFetch: 0 };
	const MIN_FETCH_PER_USER = 8;
	const slots = Math.max(1, Math.floor(budget / MIN_FETCH_PER_USER));
	const start = Math.floor(nowMs / 60_000) % users.length;
	const turn = [...users.slice(start), ...users.slice(0, start)].slice(0, slots);
	return { turn, perUserFetch: Math.floor(budget / turn.length) };
}

export async function investPump(env: Env): Promise<void> {
	const users = await investRunningUsers(env);
	if (!users.length) return;
	const deadline = Date.now() + PUMP_BUDGET_MS;
	// Anggaran TOTAL per tick, bukan per user: dulu jatah minimum 8 fetch/user -> 6 user = 48 fetch admin (+ Turso) melewati
	// batas 50 subrequest; cursor scan tidak tersimpan dan scan mengulang pasaran yang sama terus. Kini maks MIN_FETCH_PER_USER
	// per user dan user dilayani bergiliran (urutan diputar tiap menit) supaya semua tetap maju.
	const { turn, perUserFetch } = pumpTurn(users);
	const perUserMs = Math.max(6_000, Math.floor(PUMP_BUDGET_MS / turn.length));
	for (const u of turn) {
		if (Date.now() >= deadline) break;
		await investPumpUser(env, u, Math.min(perUserMs, deadline - Date.now()), perUserFetch);
	}
}

// ---------------------------------------------------------------------------
// Invest lewat AGEN LAPTOP KANTOR. Pemindaian per pasaran (scanMarket) identik dengan pump Worker, hanya pengambilan halamannya
// dari laptop ber-IP kantor. Server tetap pemegang state: cursor, invest_raw, agregasi & pesan akhir memakai fungsi yang sama.
// ---------------------------------------------------------------------------
function storedPasaran(cfg: InvestConfig): [string, string][] | null {
	if (!cfg.PASARAN_JSON) return null;
	try {
		const arr = JSON.parse(cfg.PASARAN_JSON);
		if (Array.isArray(arr) && arr.length >= 5) return arr.filter((x) => Array.isArray(x) && x[0] && x[1]).map((x) => [String(x[0]), String(x[1])] as [string, string]);
	} catch {
		/* JSON rusak -> auto-discovery */
	}
	return null;
}
async function savePasaranList(env: Env, user: string, pas: [string, string][]): Promise<void> {
	try {
		await getTurso(env).prepare(`UPDATE invest_config SET pasaran_json = ? WHERE username = ?`).bind(JSON.stringify(pas), user).run();
	} catch {
		/* gagal simpan -> tidak fatal, discovery diulang berikutnya */
	}
}

/** Invest akun ini dikerjakan agen laptop? = dicentang di Setting Invest DAN Jalur Kedua akun = "Laptop kantor". */
export async function investUsesAgent(env: Env, user: string, cfg?: InvestConfig): Promise<boolean> {
	const c = cfg ?? (await investLoadConfig(env, user));
	if (!c.VIA_AGENT) return false;
	const px = await getProxy(env, user).catch(() => null);
	return px?.via === "agent";
}

/** Rencana scan untuk agen. null = tidak ada scan berjalan / Invest tidak lewat agen. */
export async function investAgentPlan(env: Env, user: string) {
	const st = await investGetState(env, user);
	if (st.state !== "running") return null;
	const cfg = await investLoadConfig(env, user);
	if (!(await investUsesAgent(env, user, cfg))) return null;
	if (!cfg.PHPSESSID && !cfg.COOKIE_EXTRA) {
		await investSetState(env, user, { state: "paused", message: "PHPSESSID kosong — isi & simpan dulu di menu INVEST." });
		return null;
	}
	const stored = storedPasaran(cfg);
	const cursor = Number(st.cursor || 0);
	if (cursor === 0) {
		await getTurso(env).prepare(`DELETE FROM invest_raw WHERE owner = ?`).bind(user).run();
		await investSetState(env, user, { state: "running", cursor, message: "Scan berjalan lewat agen laptop kantor…" });
	}
	return {
		run: String(st.startedAt || ""),
		baseUrl: cfg.BASE_URL,
		headers: await investAgentHeaders(env, user, cfg),
		pas: stored,
		pasSrc: stored ? "tersimpan(" + stored.length + ")" : "default",
		defaultPas: INVEST_PASARAN,
		cursor,
		ctx: investScanCtx(cfg),
	};
}

/** Header untuk agen: bentuk SAMA dengan Auto Prediksi (yang sudah jalan dari laptop) + User-Agent versi Chrome dari Admin
 *  (adminUserAgentFor). Header "Chrome 128 + sec-ch-ua" lama milik pump server tidak dipakai agen: tidak cocok dengan
 *  sidik TLS Node dan bisa memicu penjaga bot situs. */
async function investAgentHeaders(env: Env, user: string, cfg: InvestConfig): Promise<Record<string, string>> {
	return {
		Cookie: investCookieHeader(cfg),
		"User-Agent": await adminUserAgentFor(env, user),
		Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
		"Accept-Language": "id-ID,id;q=0.9,en-US;q=0.8",
		Referer: cfg.BASE_URL,
	};
}

export async function investAgentSavePasaran(env: Env, user: string, pas: unknown): Promise<void> {
	const clean = (Array.isArray(pas) ? pas : [])
		.filter((x) => Array.isArray(x) && /^p\d{1,9}$/i.test(String(x[0])) && String(x[1] ?? "").trim())
		.slice(0, 500)
		.map((x) => [String(x[0]), String(x[1]).trim().slice(0, 60)] as [string, string]);
	if (clean.length >= 20) await savePasaranList(env, user, clean);
}

export type InvestAgentReport = {
	run: string;
	cursor: number;
	total: number;
	name: string;
	rows: unknown[];
	done?: boolean;
	error?: { kind: string; message?: string };
	pasSrc?: string;
	discDiag?: unknown[];
	diag?: Partial<InvestScanDiag>;
	probe?: string;
};
const s60 = (v: unknown, n = 200) => String(v ?? "").slice(0, n);
function cleanRows(rows: unknown[]): RawRow[] {
	return (Array.isArray(rows) ? rows : []).slice(0, 2000).map((r) => {
		const o = (r ?? {}) as Record<string, unknown>;
		return {
			tanggal: s60(o.tanggal, 20),
			bettor: s60(o.bettor, 80),
			pasaran: s60(o.pasaran, 60),
			periode: s60(o.periode, 20),
			game: s60(o.game, 120),
			line: Number(o.line) || 0,
			limitVal: Number(o.limitVal) || 0,
		};
	});
}

/** Agen melapor kemajuan: baris bettor lewat batas pasaran yang baru dipindai + cursor. stop = scan di-reset/dihentikan user. */
const INVEST_BLOCKED_AGENT_HINT =
	"Buka situs agen di Chrome laptop kantor itu: bila Chrome juga diblokir, IP kantor diblokir pemilik situs (hubungi mereka); bila Chrome normal, klik LANJUTKAN SCAN sekali lagi dan laporkan ke admin panel bila tetap diblokir.";

export async function investAgentReport(env: Env, user: string, r: InvestAgentReport): Promise<{ stop: boolean }> {
	const st = await investGetState(env, user);
	if (st.state !== "running" || String(st.startedAt || "") !== String(r.run || "")) return { stop: true };
	const reported = Math.max(0, Math.min(5000, Number(r.total) || 0));
	// total 0 = galat sebelum daftar pasaran terbaca -> posisi & total tetap seperti di server
	const total = reported || Number(st.total || 0);
	const cursor = reported ? Math.max(0, Math.min(total, Number(r.cursor) || 0)) : Number(st.cursor || 0);
	const name = s60(r.name, 60);
	await flushRaw(env, user, cleanRows(r.rows));
	if (r.error?.kind === "expired") {
		await investSetState(env, user, { state: "session_expired", cursor, message: `SESSION EXPIRED di ${name}. Tempel PHPSESSID baru, SIMPAN, lalu klik LANJUTKAN SCAN.` });
		return { stop: true };
	}
	if (r.error?.kind === "blocked") {
		await investSetState(env, user, { state: "paused", cursor, message: `${s60(r.error.message)} ${INVEST_BLOCKED_AGENT_HINT}` });
		return { stop: true };
	}
	if (r.error?.kind === "down") {
		await investSetState(env, user, { state: "paused", cursor, message: `${s60(r.error.message)} Klik LANJUTKAN SCAN saat situs sudah normal.` });
		return { stop: true };
	}
	if (r.done) {
		const d = { ...emptyInvestDiag(), ...Object.fromEntries(Object.entries(r.diag ?? {}).map(([k, v]) => [k, Number(v) || 0])) } as InvestScanDiag;
		await finishInvestScan(env, user, total, s60(r.pasSrc, 60) || "default", (Array.isArray(r.discDiag) ? r.discDiag : []).slice(0, 20).map((x) => s60(x, 60)), d, s60(r.probe, 700));
		return { stop: true };
	}
	await investSetState(env, user, { state: "running", cursor, total, message: `Scan pasaran ${Math.min(cursor + 1, total)}/${total} — ${name}… (agen laptop kantor)` });
	return { stop: false };
}

// Cek sesi (tombol CEK KONEKSI / SESSION) lewat agen: panel menaruh permintaan, agen mengambil halaman agentoverview.php lalu
// melapor; tombol menunggu hasilnya sebentar.
/** Penanda untuk agentPoll (1 query): scan Invest berjalan lewat agen? + nonce cek sesi yang belum dijawab. */
export async function investAgentFlags(env: Env, user: string): Promise<{ scan: boolean; test: string }> {
	await ensureInvestPasaranColumn(env);
	const r = await getTurso(env)
		.prepare(
			`SELECT c.via_agent AS via_agent, c.agent_test_req AS req, c.agent_test_res AS res, s.state AS state, p.via AS pvia
			 FROM invest_config c LEFT JOIN invest_state s ON s.username = c.username LEFT JOIN auto_input_proxy p ON p.username = c.username
			 WHERE c.username = ?`,
		)
		.bind(user)
		.first<Record<string, unknown>>();
	if (!r || !Number(r.via_agent) || String(r.pvia) !== "agent") return { scan: false, test: "" };
	return { scan: String(r.state) === "running", test: r.req && !r.res ? String(r.req) : "" };
}

export async function investAgentTestRequest(env: Env, user: string): Promise<string> {
	const nonce = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
	await getTurso(env).prepare(`UPDATE invest_config SET agent_test_req = ?, agent_test_res = '' WHERE username = ?`).bind(nonce, user).run();
	return nonce;
}
export async function investAgentTestPending(env: Env, user: string): Promise<string> {
	await ensureInvestPasaranColumn(env);
	const r = await getTurso(env).prepare(`SELECT agent_test_req, agent_test_res FROM invest_config WHERE username = ?`).bind(user).first<Record<string, unknown>>();
	return r && r.agent_test_req && !r.agent_test_res ? String(r.agent_test_req) : "";
}
/** Alamat + header (dengan cookie) untuk cek sesi -- hanya bila nonce itu memang sedang menunggu. Tanpa efek samping. */
export async function investAgentTestTarget(env: Env, user: string, nonce: string): Promise<{ baseUrl: string; headers: Record<string, string> } | null> {
	if (!nonce || (await investAgentTestPending(env, user)) !== nonce) return null;
	const cfg = await investLoadConfig(env, user);
	return { baseUrl: cfg.BASE_URL, headers: await investAgentHeaders(env, user, cfg) };
}
export async function investAgentTestDone(env: Env, user: string, nonce: string, ok: boolean, message: string): Promise<boolean> {
	const res = await getTurso(env)
		.prepare(`UPDATE invest_config SET agent_test_res = ? WHERE username = ? AND agent_test_req = ?`)
		.bind(JSON.stringify({ ok, message: s60(message, 300) }), user, s60(nonce, 40))
		.run();
	return Number(res.meta?.changes ?? 0) > 0;
}
export async function investAgentTestResult(env: Env, user: string, nonce: string): Promise<{ ok: boolean; message: string } | null> {
	const r = await getTurso(env).prepare(`SELECT agent_test_req, agent_test_res FROM invest_config WHERE username = ?`).bind(user).first<Record<string, unknown>>();
	if (!r || String(r.agent_test_req) !== nonce || !r.agent_test_res) return null;
	try {
		return JSON.parse(String(r.agent_test_res));
	} catch {
		return null;
	}
}
