// Bagian MURNI menu Invest (tanpa DB / env): parser halaman admin + pemindaian SATU pasaran. Dipakai bersama oleh pump
// Worker (lib/invest-scan) dan agen laptop kantor (runner/laptop-agent) supaya hasil keduanya identik.
// JANGAN menambah import modul ber-DB di sini: file ini ikut dibundel ke kd-agent.mjs.

export function investIsLoginPage(location: string, body: string): boolean {
	const loc = String(location || "");
	if (/(?:^|\/)(?:login|index|logout)\.php/i.test(loc) || /[?&]expired/i.test(loc)) return true;
	if (
		/name=["']entered_login["']/i.test(body) ||
		/name=["']vb_login_md5password["']/i.test(body) ||
		/class="submit-button"\s+value="LOGIN"/i.test(body) ||
		/<form[^>]+action=["'][^"']*login/i.test(body)
	) {
		return true;
	}
	return false;
}

export class InvestSessionExpired extends Error {
	constructor() {
		super("SESSION_EXPIRED");
		this.name = "InvestSessionExpired";
	}
}

// Situs agen sedang maintenance / error server (bukan sesi kedaluwarsa).
// Halaman ini balas 200 dengan konten error, bukan redirect login.
export class InvestSiteDown extends Error {
	constructor(msg: string) {
		super(msg);
		this.name = "InvestSiteDown";
	}
}

/** Situs agen MEMBLOKIR peminta (halaman blokir/penjaga Cloudflare, bukan halaman admin) -- biasanya karena IP peminta
 *  (server panel/runner GitHub = IP pusat data). Turunan InvestSiteDown supaya penanganan lama tetap berlaku. */
export class InvestBlocked extends InvestSiteDown {
	constructor(msg: string) {
		super(msg);
		this.name = "InvestBlocked";
	}
}

/** Halaman blokir/tantangan Cloudflare? -> keterangan singkat ("Cloudflare 1020, Ray 8f…"), selain itu null. */
export function investBlockedReason(body: string): string | null {
	const b = String(body || "");
	if (b.length > 60_000 || /admin_invoice|name=["']periode["']/i.test(b)) return null;
	const cf =
		/cf-error-details|cf-wrapper|Cloudflare Ray ID|Attention Required! \| Cloudflare|Sorry, you have been blocked|cdn-cgi\/styles\/cf\.errors|cf-browser-verification|challenge-platform|cf_chl_opt|<title>Just a moment\.\.\.<\/title>/i.test(b);
	// Template halaman galat Cloudflare (HTML5 boilerplate "no-js ie6 oldie") -- yang terlihat di laporan user.
	const boiler = /<html class="no-js ie6 oldie"/i.test(b) && b.length < 12_000;
	if (!cf && !boiler) return null;
	const code = b.match(/cf-error-code[^>]*>\s*(\d{3,4})|Error(?: code)?\s*(?:<\/span>\s*<span[^>]*>)?\s*(\d{4})\b/i);
	const ray = b.match(/Ray ID:?\s*(?:<[^>]+>\s*)*([0-9a-f]{8,})/i);
	return ["Cloudflare", code ? code[1] || code[2] : "", ray ? "Ray " + ray[1].slice(0, 16) : ""].filter(Boolean).join(" ");
}

export function investSiteDownReason(body: string): string | null {
	const b = String(body || "");
	if (b.length < 4000 && /images\/maintenance\.jpg|sedang (?:dalam )?(?:maintenance|perbaikan)|under maintenance/i.test(b)) {
		return "Situs agen sedang MAINTENANCE.";
	}
	if (b.length < 2000 && /Error Connected to server|Sorry for inconvinience|Press Ctrl\+F5 to retry/i.test(b)) {
		return "Situs agen error koneksi ke server (coba lagi beberapa menit).";
	}
	if (b.length < 3000 && /<b>Information<\/b>/i.test(b) && !/periode/i.test(b) && !/admin_invoice/i.test(b)) {
		return "Situs agen menampilkan halaman 'Information' — akun mungkin tidak punya akses / dibatasi.";
	}
	return null;
}

const ROW_RE_SRC =
	">(?:2D|3D|4D)-(\\d+)</font></td>\\s*<td[^>]*><FONT[^>]*>(\\d{4}-\\d{2}-\\d{2}) \\d{2}:\\d{2}:\\d{2}</font></td>\\s*<td[^>]*><FONT[^>]*>([^<]*)</font></td>";

/**
 * Baca daftar pasaran dari <option> di dropdown "Pilih Pasar".
 *  - panel "ag":     <option value="p33190">ARIZONA</option>
 *  - panel "agwlXX": <option value="ARIZONA,p7023">ARIZONA</option>
 * Ambil kode pNNNN, buang opsi hidden / param teknis (pool- / param).
 */
export function parsePasaranOptions(html: string): [string, string][] {
	const out: [string, string][] = [];
	const seen = new Set<string>();
	// Terima <option ...>Teks</option> ATAU <option ...>Teks (tanpa penutup).
	const re = /<option\b([^>]*)>([^<]*)/gi;
	let mm: RegExpExecArray | null;
	while ((mm = re.exec(html))) {
		const attrs = mm[1] || "";
		const label = (mm[2] || "").replace(/\s+/g, " ").trim();
		if (/display\s*:\s*none/i.test(attrs)) continue;
		const vm = attrs.match(/value=["']([^"']*)["']/i);
		const val = vm ? vm[1].trim() : "";
		if (!val || !label || /^pilih/i.test(label)) continue;
		if (/^pool-|^param|^\d+$/i.test(val)) continue;
		const cm = val.match(/(?:^|,)\s*(p\d+)\s*$/i);
		if (!cm || seen.has(cm[1])) continue;
		seen.add(cm[1]);
		out.push([cm[1], label]);
	}
	return out;
}
export function parsePeriode(html: string): number | null {
	// Format panel "ag": <input name=periode value="2266">
	let m = html.match(/name=["']?periode["']?[^>]*value=["'](\d+)["']/i);
	// Format panel "agwlXX": judul "... Periode : 36 - ARIZONA"
	if (!m) m = html.match(/Periode\s*:\s*(\d+)\s*-/i);
	if (!m) m = html.match(/periode[^0-9<]{0,15}value\s*=\s*["'](\d+)["']/i);
	return m ? parseInt(m[1], 10) : null;
}
export function parseTotals(html: string): Record<string, number> {
	const t: Record<string, number> = { "2D": 0, "3D": 0, "4D": 0 };
	for (const g of ["2D", "3D", "4D"]) {
		// Format panel "ag": value ="2D">&nbsp;:&nbsp;N
		let m = html.match(new RegExp('value ="' + g + '">&nbsp;:&nbsp;(\\d+)'));
		// Format panel "agwlXX": <...>2D</...> : N  (kotak berlabel)
		if (!m) m = html.match(new RegExp('(?:^|>)\\s*' + g + '\\s*<\\/[a-zA-Z]+>\\s*:?\\s*(?:<[^>]*>\\s*)?(\\d[\\d.,]*)', "i"));
		if (!m) m = html.match(new RegExp('\\b' + g + '\\b[^0-9:]{0,25}:\\s*(?:<[^>]*>\\s*)?(\\d[\\d.,]*)', "i"));
		if (m) t[g] = parseInt(m[1].replace(/[.,]/g, ""), 10) || 0;
	}
	return t;
}
export function maxGame(t: Record<string, number>): string {
	let g = "2D";
	if (t["3D"] > t[g]) g = "3D";
	if (t["4D"] > t[g]) g = "4D";
	return g;
}
export function framePath(per: number, game: string, start: number, size: number): string {
	return (
		"admin_invoice_frame.php?tombol=" + game + "&start=" + start + "&end=" + (start + size) +
		"&s_user=&s_nomor=&s_periode=" + per + "&pos2d=&dist=invoice"
	);
}
export function firstDate(html: string): string | null {
	const m = new RegExp(ROW_RE_SRC, "g").exec(html);
	return m ? m[2] : null;
}
/** Hitung baris BARU (belum pernah dilihat) di 1 halaman, akumulasi ke seen/users. */
export function eatRows(html: string, seen: Record<string, number>, users: Record<string, number>): number {
	const re = new RegExp(ROW_RE_SRC, "g");
	let mm: RegExpExecArray | null;
	let got = 0;
	while ((mm = re.exec(html)) !== null) {
		const id = mm[1];
		const user = (mm[3] || "").trim();
		if (seen[id]) continue;
		seen[id] = 1;
		users[user] = (users[user] || 0) + 1;
		got++;
	}
	return got;
}

export interface RawRow {
	tanggal: string;
	bettor: string;
	pasaran: string;
	periode: string;
	game: string;
	line: number;
	limitVal: number;
}

/** Halaman yang dicoba untuk membaca daftar pasaran (urutan penting: agent_bt.php paling utama). */
export const INVEST_DISCOVERY_PATHS = [
	"agent_bt.php", "admin_invoice13.php", "agentoverview.php", "index.php",
	"menu.php", "home.php", "main.php", "left.php", "menu_kiri.php", "admin_invoice.php",
];

/** Auto-discovery daftar pasaran dari <select> halaman panel. null = tidak ketemu (pakai daftar bawaan). */
export async function discoverPasaran(doFetch: (path: string) => Promise<string>): Promise<{ pas: [string, string][] | null; pasSrc: string; discDiag: string[] }> {
	const discDiag: string[] = [];
	for (const cand of INVEST_DISCOVERY_PATHS) {
		try {
			const html = await doFetch(cand);
			const disc = parsePasaranOptions(html);
			discDiag.push(cand.replace(".php", "") + ":" + html.length + "b/" + disc.length + "opt");
			if (disc.length >= 20) return { pas: disc, pasSrc: cand.replace(".php", "") + "(" + disc.length + ")", discDiag };
		} catch (e) {
			if (e instanceof InvestBlocked) throw e; // diblokir: semua halaman sama, tidak ada gunanya mencoba kandidat lain
			discDiag.push(cand.replace(".php", "") + ":ERR");
		}
	}
	return { pas: null, pasSrc: "default", discDiag };
}

export interface InvestScanCtx {
	today: string;
	yesterday: string;
	limits: Record<string, number>;
	lookback: number;
	pageSize: number;
	maxPagesPerGame: number;
	games: readonly string[];
}
export interface InvestScanDiag {
	periods: number;
	withTotals: number;
	pages: number;
	dateSkip: number;
	overLimit: number;
}
export const emptyInvestDiag = (): InvestScanDiag => ({ periods: 0, withTotals: 0, pages: 0, dateSkip: 0, overLimit: 0 });

/**
 * Pindai SATU pasaran: periode terbuka -> mundur `lookback` periode -> halaman invoice per game -> bettor yang lewat batas.
 * Galat dari doFetch (sesi kedaluwarsa / situs down / jaringan) DILEMPAR ke pemanggil. aborted = anggaran habis di tengah.
 */
export async function scanMarket(
	doFetch: (path: string) => Promise<string>,
	budgetLeft: () => boolean,
	kode: string,
	nama: string,
	ctx: InvestScanCtx,
	diag: InvestScanDiag,
	onFirstHead?: (head0: string, open: number | null) => void,
	sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<{ rows: RawRow[]; aborted: boolean }> {
	const { today, yesterday, limits } = ctx;
	const wanted: Record<string, boolean> = { [today]: true, [yesterday]: true };
	const marketBuffer: RawRow[] = [];
	let aborted = false;
	let head0 = await doFetch("admin_invoice13.php?psr=" + encodeURIComponent(kode));
	let open = parsePeriode(head0);
	// agwlXX di belakang Cloudflare kadang balas template TANPA periode di percobaan pertama. Coba ulang 1x (jeda kecil).
	if (!open && budgetLeft()) {
		await sleep(600);
		head0 = await doFetch("admin_invoice13.php?psr=" + encodeURIComponent(kode));
		open = parsePeriode(head0);
	}
	onFirstHead?.(head0, open);
	if (open) diag.periods++;
	if (open) {
		for (let i = 0; i < ctx.lookback; i++) {
			if (!budgetLeft()) {
				aborted = true;
				break;
			}
			const per = open - i;
			const head = i === 0 ? head0 : await doFetch("admin_invoice13.php?psr=" + encodeURIComponent(kode) + "&periode=" + per + "&tombol=2D");
			const totals = parseTotals(head);
			const maxG = maxGame(totals);
			if (totals[maxG] === 0) continue;
			diag.withTotals++;

			const page1 = await doFetch(framePath(per, maxG, 0, ctx.pageSize));
			diag.pages++;
			const pdate = firstDate(page1);
			if (pdate) {
				if (pdate < yesterday) break;
				if (!wanted[pdate]) {
					diag.dateSkip++;
					continue;
				}
			}

			for (const g of ctx.games) {
				if (totals[g] <= limits[g]) continue;
				// Paginasi sadar-dedup: berhenti begitu 1 halaman tidak menambah baris baru (server agen sering mengabaikan start/end).
				const seen: Record<string, number> = {};
				const counts: Record<string, number> = {};
				let start = 0;
				let pageNo = 0;
				for (;;) {
					if (pageNo >= ctx.maxPagesPerGame || !budgetLeft()) {
						aborted = !budgetLeft();
						break;
					}
					const html = pageNo === 0 && g === maxG ? page1 : await doFetch(framePath(per, g, start, ctx.pageSize));
					if (!(pageNo === 0 && g === maxG)) diag.pages++;
					pageNo++;
					const got = eatRows(html, seen, counts);
					if (got === 0) break;
					start += ctx.pageSize;
					if (start > totals[g]) break;
				}
				for (const uu of Object.keys(counts)) {
					if (counts[uu] > limits[g]) {
						diag.overLimit++;
						marketBuffer.push({
							tanggal: pdate || today,
							bettor: uu,
							pasaran: nama,
							periode: String(per),
							game: g,
							line: counts[uu],
							limitVal: limits[g],
						});
					}
				}
				if (aborted) break;
			}
			if (aborted) break;
		}
	}
	return { rows: marketBuffer, aborted };
}
