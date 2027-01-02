// Pengaturan awal akun BARU: disalin SEKALI saat akun dibuat dari akun lain yang memegang website yang sama.
// Sesudah itu setiap akun berdiri sendiri -- data ini memang disimpan per username, jadi mengubah punya satu akun
// tidak pernah mengubah akun lain.
//  - Lap Admin / Lap Motion per website (link, cookie, token, vendor)      -> lap_admin_site
//  - sesi admin website untuk Auto Prediksi (link + PHPSESSID)              -> auto_input_session
//  - Jalur Kedua (proxy) + daftar website yang memakainya                   -> auto_input_proxy
//  - hanya bila admin memilih akun sumber tertentu: data Lap lama/Mozart    -> lap_credentials
// TIDAK disalin: saklar Auto Prediksi & pasarannya (supaya dua akun tidak sama-sama menginput otomatis tanpa sengaja),
// Invest, hasil laporan, riwayat.
import { getTurso } from "./turso";
import { ensureAutoInputTables, parseProxySites } from "./auto-input";
import { ensureLapAdminSiteTable } from "./lap";
import { tsNow } from "./time";

export interface SeedResult {
	/** website -> akun sumber (Lap) */
	lap: Record<string, string>;
	/** website -> akun sumber (sesi Auto Prediksi) */
	session: Record<string, string>;
	/** akun sumber Jalur Kedua, "" = tidak ada */
	proxy: string;
	/** akun sumber data Lap lama/Mozart (hanya mode akun tertentu) */
	credentials: string;
	errors: string[];
}

const SAFE_COL = /^[a-z_][a-z0-9_]*$/;
type Row = Record<string, unknown>;

/** INSERT OR REPLACE baris salinan dengan username baru. Kolom diambil dari baris sumber (kolom baru yang ditambah belakangan ikut). */
function copyStmt(env: Env, table: string, row: Row, username: string, now: string) {
	const cols = Object.keys(row).filter((c) => SAFE_COL.test(c));
	const vals = cols.map((c) => (c === "username" ? username : c === "updated_at" ? now : row[c]));
	return getTurso(env).prepare(`INSERT OR REPLACE INTO ${table} (${cols.join(", ")}) VALUES (${cols.map(() => "?").join(", ")})`).bind(...(vals as never[]));
}

/**
 * Pilih akun sumber & salin. source: "" = otomatis (akun AKTIF lain yang memegang website yang sama, yang datanya paling baru),
 * nama akun = hanya dari akun itu, "-" = jangan salin apa pun. Tidak pernah melempar: kegagalan dicatat di errors
 * (akun baru tetap jadi, user tinggal mengisi sendiri).
 */
export async function seedNewUserSettings(env: Env, username: string, websites: string[], source: string): Promise<SeedResult> {
	const res: SeedResult = { lap: {}, session: {}, proxy: "", credentials: "", errors: [] };
	const sites = [...new Set(websites.map((w) => String(w).trim().toUpperCase()).filter(Boolean))];
	const src = String(source ?? "").trim();
	if (src === "-") return res;
	const now = tsNow();
	const db = { prepare: (sql: string) => getTurso(env).prepare(sql), batch: (st: Parameters<ReturnType<typeof getTurso>["batch"]>[0]) => getTurso(env).batch(st) };

	// calon sumber (D1): akun lain, AKTIF, memegang >= 1 website yang sama
	let candidates: string[] = [];
	try {
		const rows = await env.DB.prepare(`SELECT username, websites, status FROM users WHERE username_lc != ?`).bind(username.toLowerCase()).all<{ username: string; websites: string; status: string }>();
		for (const r of rows.results ?? []) {
			if (src && r.username.toLowerCase() !== src.toLowerCase()) continue;
			if (!src && String(r.status).toUpperCase() !== "AKTIF") continue;
			let ws: string[] = [];
			try { ws = (JSON.parse(String(r.websites || "[]")) as string[]).map((x) => String(x).toUpperCase()); } catch { ws = []; }
			if (src || ws.some((w) => sites.includes(w))) candidates.push(r.username);
		}
	} catch (e) {
		res.errors.push("daftar akun: " + (e instanceof Error ? e.message : String(e)));
		return res;
	}
	if (src && !candidates.length) { res.errors.push(`akun sumber ${src} tidak ditemukan`); return res; }
	candidates = candidates.slice(0, 80);
	if (!candidates.length || !sites.length) return res;
	const inU = candidates.map(() => "?").join(",");
	const inW = sites.map(() => "?").join(",");

	// per website: baris terbaru dari salah satu calon
	const perSite = async (table: string, label: "lap" | "session", filled: (r: Row) => boolean) => {
		try {
			if (table === "lap_admin_site") await ensureLapAdminSiteTable(env); else await ensureAutoInputTables(env);
			const rows = (await db.prepare(`SELECT * FROM ${table} WHERE website IN (${inW}) AND username IN (${inU}) ORDER BY updated_at DESC`).bind(...sites, ...candidates).all<Row>()).results ?? [];
			const stmts = [];
			for (const w of sites) {
				const r = rows.find((x) => String(x.website).toUpperCase() === w && filled(x));
				if (!r) continue;
				res[label][w] = String(r.username);
				stmts.push(copyStmt(env, table, { ...r, website: w }, username, now));
			}
			if (stmts.length) await db.batch(stmts);
		} catch (e) {
			res[label] = {};
			res.errors.push(table + ": " + (e instanceof Error ? e.message : String(e)));
		}
	};
	await perSite("lap_admin_site", "lap", (r) => !!(String(r.link_admin ?? "") || String(r.cookie_admin ?? "") || String(r.token_motion ?? "") || String(r.vendor_id_motion ?? "")));
	await perSite("auto_input_session", "session", (r) => !!(String(r.base_url ?? "") || String(r.phpsessid ?? "")));

	// Jalur Kedua: satu baris per akun -> ambil yang paling banyak mencakup website akun baru
	try {
		await ensureAutoInputTables(env);
		const rows = (await db.prepare(`SELECT * FROM auto_input_proxy WHERE username IN (${inU}) AND host != '' AND port > 0 ORDER BY updated_at DESC`).bind(...candidates).all<Row>()).results ?? [];
		let best: { r: Row; score: number; sitesOut: string[]; lapOut: string[] } | null = null;
		for (const r of rows) {
			const ps = parseProxySites(r.sites);
			const ls = parseProxySites(r.lap_sites);
			const sitesOut = ps.filter((w) => sites.includes(w));
			const lapOut = ls.filter((w) => sites.includes(w));
			if (ps.length && !sitesOut.length && !lapOut.length) continue; // proxy akun itu bukan untuk website akun baru
			const score = (ps.length ? sitesOut.length : sites.length) + lapOut.length;
			if (!best || score > best.score) best = { r, score, sitesOut: ps.length ? sitesOut : [], lapOut };
		}
		if (best) {
			const { r, sitesOut, lapOut } = best;
			// sites kosong di sumber = semua website -> tetap kosong; kalau sumber memilih website tertentu tapi
			// tidak ada yang cocok untuk Auto Prediksi, matikan saklarnya (proxy tetap tersimpan untuk Lap Admin).
			const onlyLap = parseProxySites(r.sites).length > 0 && !sitesOut.length;
			await db.batch([copyStmt(env, "auto_input_proxy", { ...r, sites: JSON.stringify(onlyLap ? [] : sitesOut), lap_sites: JSON.stringify(lapOut), enabled: onlyLap ? 0 : r.enabled }, username, now)]);
			res.proxy = String(r.username);
		}
	} catch (e) {
		res.errors.push("auto_input_proxy: " + (e instanceof Error ? e.message : String(e)));
	}

	// akun sumber dipilih sendiri oleh admin -> data Lap yang tidak per website ikut
	if (src) {
		try {
			const r = await db.prepare(`SELECT * FROM lap_credentials WHERE username = ?`).bind(candidates[0]).first<Row>();
			if (r) { await db.batch([copyStmt(env, "lap_credentials", r, username, now)]); res.credentials = candidates[0]; }
		} catch (e) {
			res.errors.push("lap_credentials: " + (e instanceof Error ? e.message : String(e)));
		}
	}
	return res;
}

/** Ringkasan untuk pesan admin & Aktivitas (tanpa isi rahasia). */
export function seedSummary(r: SeedResult): string {
	const parts: string[] = [];
	const lap = Object.keys(r.lap);
	const ses = Object.keys(r.session);
	if (lap.length) parts.push(`Lap (${lap.join(", ")})`);
	if (ses.length) parts.push(`sesi Auto Prediksi (${ses.join(", ")})`);
	if (r.proxy) parts.push(`Jalur Kedua dari ${r.proxy}`);
	if (r.credentials) parts.push(`data Lap lama/Mozart dari ${r.credentials}`);
	return parts.length ? "Pengaturan awal disalin: " + parts.join(", ") + "." : "";
}
