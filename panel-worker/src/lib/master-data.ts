// DATA MASTER yang bisa diatur ADMIN dari Admin > Data Master: jadwal prediksi, kata penutup, peta shio,
// pool "tebak shio", peta pasaran -> Panel-Z dan daftar pasaran Invest.
//
// Cara kerja (sengaja tanpa mengubah pemakai daftar-daftar ini): nilai disimpan di D1 `settings` (key "md_*", JSON),
// dibaca berkala (cache 15 dtk, sama seperti pengaturan sistem) lalu DITERAPKAN ke daftar yang sudah dipakai kode
// (array/objek diganti isinya di tempat). Bila baris tidak ada / JSON rusak / tidak lolos validasi -> otomatis
// kembali ke nilai bawaan di kode, jadi data master yang salah tidak pernah bisa melumpuhkan sistem.
import {
	JADWAL_PREDIKSI_CONFIG,
	CLOSING_PREDICTION_SLOTS,
	CLOSING_PREDICTION_VARIANTS,
	DAFTAR_SHIO,
} from "./prediction";
import { SHIO_ORDER, SHIO_CONFIG, MARKET_TO_PANEL } from "./parser";
import { INVEST_PASARAN } from "./invest";
import { SITE_HOST_DEFAULT, setSiteHosts, setGlobalOffMarkets, cleanMarketList } from "./auto-input";
import { ANCHOR_WORD_CANDIDATES, FB_TEMPLATE_EVERGREEN_HASHTAGS } from "./bot-news";
import { loadIntegrations } from "./integrations";
import { getSys } from "./settings";
import { setFetchTimeoutMs } from "./fetch-guard";
import { MOTION_VENDOR_DEFAULT } from "./lap";
import { MUSIC_LIST, MUSIC_SEED, MUSIC_SOURCES, normalizeYoutube } from "./music";

type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

export type MasterDef<T = unknown> = {
	key: string;
	group: string;
	title: string;
	hint: string;
	/** Nilai bawaan (salinan dalam, diambil sekali saat modul dimuat -- sebelum ada yang diterapkan). */
	def: T;
	parse: (raw: unknown) => Parsed<T>;
	apply: (v: T) => void;
};

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const str = (v: unknown) => String(v ?? "").trim();
const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

function replaceArray<T>(target: T[], next: T[]): void {
	target.splice(0, target.length, ...next);
}

// ---- Musik (daftar putar YouTube) ----------------------------------------------------------------------------------
// Pasangan [nama, link]. Link disimpan baku (watch?v=ID atau playlist?list=ID); link YouTube Music juga diterima.
function parseMusic(raw: unknown): Parsed<[string, string][]> {
	const list = Array.isArray(raw) ? raw : [];
	if (list.length > 60) return fail("Maksimal 60 lagu/playlist.");
	const out: [string, string][] = [];
	const seen = new Set<string>();
	for (const it of list) {
		const a = Array.isArray(it) ? it : [];
		const name = str(a[0]).replace(/\s+/g, " ");
		const rawUrl = str(a[1]);
		if (!name && !rawUrl) continue;
		if (name.length < 1 || name.length > 80) return fail(`Nama lagu harus 1-80 karakter (baris "${name.slice(0, 20)}").`);
		const url = normalizeYoutube(rawUrl);
		if (!url) return fail(`Link untuk "${name}" tidak valid: harus link video/playlist YouTube (youtube.com/watch?v=..., youtu.be/..., music.youtube.com/..., youtube.com/playlist?list=...).`);
		if (seen.has(url)) return fail(`Link "${name}" sudah ada di daftar.`);
		seen.add(url);
		out.push([name, url]);
	}
	return { ok: true, value: out };
}

// Sumber Perpustakaan Lagu: [nama, link playlist baku]. Hanya link PLAYLIST (isinya diambil ke database, 1 unit/50 lagu).
function parseMusicSources(raw: unknown): Parsed<[string, string][]> {
	const list = Array.isArray(raw) ? raw : [];
	if (list.length > 100) return fail("Maksimal 100 playlist sumber.");
	const out: [string, string][] = [];
	const seen = new Set<string>();
	for (const it of list) {
		const a = Array.isArray(it) ? it : [];
		const name = str(a[0]).replace(/\s+/g, " ");
		const rawUrl = str(a[1]);
		if (!name && !rawUrl) continue;
		if (name.length < 1 || name.length > 80) return fail(`Nama playlist harus 1-80 karakter (baris "${name.slice(0, 20)}").`);
		const url = normalizeYoutube(rawUrl);
		if (!url || !url.includes("/playlist?list=")) return fail(`Link untuk "${name}" harus link PLAYLIST YouTube (youtube.com/playlist?list=... atau music.youtube.com/playlist?list=...).`);
		if (seen.has(url)) return fail(`Playlist "${name}" sudah ada di daftar.`);
		seen.add(url);
		out.push([name, url]);
	}
	return { ok: true, value: out };
}

// ---- Vendor Motion (daftar bawaan Setting > Motion > Rekap Vendor) -------------------------------------------
// Pasangan [vendor_id, nama]. Setting Lap Motion memakainya untuk tombol "Isi dari daftar bawaan" dan mengisi otomatis
// bila daftar vendor akun masih kosong. Tidak mengubah apa pun yang sudah tersimpan di Setting akun.
function parseMotionVendors(raw: unknown): Parsed<[string, string][]> {
	const list = Array.isArray(raw) ? raw : [];
	if (list.length > 200) return fail("Maksimal 200 vendor.");
	const out: [string, string][] = [];
	const seen = new Set<string>();
	for (const it of list) {
		const a = Array.isArray(it) ? it : [];
		const id = str(a[0]);
		const name = str(a[1]).replace(/\s+/g, " ");
		if (!id && !name) continue;
		if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) return fail(`Vendor ID "${id.slice(0, 14)}" tidak valid (huruf/angka, maks 40).`);
		if (name.length < 1 || name.length > 60) return fail(`Nama untuk ${id} harus 1-60 karakter.`);
		if (seen.has(id)) return fail(`Vendor ID ${id} dipakai dua kali.`);
		seen.add(id);
		out.push([id, name]);
	}
	return { ok: true, value: out };
}
const MOTION_VENDOR_SEED: [string, string][] = [
	["67511a108d62c429e1ffa5c2", "Green"],
	["675e98062c8666ef610c0e15", "Aladin"],
	["675e988a3e57069c7f7b9e41", "Dubai"],
	["67c28305ec364f978fd84e11", "IBX11"],
	["67d2ac6b6e169f923d14cc64", "Borde"],
	["67d2acf18d4db8814cc27677", "Itudo"],
	["6841dec4c59edff370fa1163", "IBX3 NUANSATOPUP"],
	["685c3ade0d6feb11af062f38", "IBX3 Pusatjualpulsa"],
	["685c3b0b9ea9f21a3b19437d", "IBX3 Itemgame"],
	["685c3b2e7d8bdc86e52f6a2c", "IBX3 SILAKSA"],
	["686bd5c6ed9968712c8342dd", "IBX3 Pilihvoucher"],
	["6894102409138f4bf341a0c8", "IBX3 DINAMYCPRINTING"],
	["68bfa0cc5fcf822fa2105bf0", "Bigstar"],
	["68d8adc85472257f1800e28b", "Steihom"],
	["68d8b40160fc9d5a3a87dcdc", "Galaxy"],
	["68e5c6f851428d94deb883f3", "Molypoly"],
	["68ef109cde12186c14c0d3e6", "Titan"],
	["6931186e57258e0859b7a43d", "IBX4 Athena"],
	["693b79862dcc38c5d185a6cd", "IBX5 IBBV2"],
	["697042aef087473bab4b989b", "Newstart"],
	["69881a454514d7346fbfc271", "Orbit"],
	["6989ad07d7cdb63d824639ef", "WD LB NEW"],
	["6997c876c629fb088ba9a518", "Coffe"],
	["69a1a3a1f8308dc86d761f4c", "Gigs"],
	["69ae718d8b01963f0c7075f7", "Gigano"],
	["69b0f57c2d5d9c550395093f", "Hanoman"],
	["69b3c88d666b7e80f2607445", "Luvior"],
	["69d5d30a701be7b8004880da", "Quasimoon"],
	["69d5d3153846089bed4b3e87", "Habitable"],
	["69d8a9daa7f1c5620a459f74", "Awalpulsa"],
	["69d8aa61a50d0f7e6b7607a8", "Sidikgame"],
	["69e44909fb3bf2c99389c979", "Indahjualpulsa"],
	["6a03fc0ba78f0c58abd1f3e4", "GAMEVORA"],
	["6a03fc30135bbf17c178629b", "JASMINE"],
	["6a2a761f834661affdfded86", "Loly"],
	["6a2a763b0e5a55c0f4350b03", "Stella"],
	["6a3633d206c146633faf73c7", "Hellojennie"],
	["6a3de69ae0265a14eba50930", "Kappa"],
	["6a5ee3d77ac8e843c34ec114", "Red"],
	["6a5ee3ebecbe60654d83000d", "Umma"],
	["6a6c62c110ca8861b491bd18", "Sinbad"],
	["6a7a9720fb91321bd3f6f420", "Duo"],
	["6a7d1a663656463afa6f6aba", "DANA - 404"],
	["6a9a2f8658642d6c8c33db24", "BLOODSEEKER"],
	["6aaf8a63ef810753fc395897", "Titan 2"],
	["6ab1eb88f8aa3d7305a238e1", "IBX5 DrowRanger"],
	["6abc6f289222d06b5997073b", "Doom"],
	["6ac06aaf4a6f3660fc2f750e", "Titan 3"],
	["6ac06ac274b2ff650f1747e9", "HelloBro"],
	["6b0d06b63a0119a4aa292fa0", "Jasmine V2"],
	["6b0d06c7b8a4d51fdd691fc2", "Kappa V2"],
	["6b0d06d6b8a4d51fdd69395a", "Umma V2"],
	["6b22702a7ec8f550608a9dfd", "Coffe V2"],
	["6b2487b69a9b7f7a6773abd9", "Red V2"],
	["6b2487c26b2f99fca5015e29", "Sinbad V2"],
	["6b2487e0c2e720a7e1f62db1", "Cash 1"],
	["6b29dc32bf180dcba2edce74", "Gigano V2"],
	["6b288e0ab046436f9192a131", "Loly V2"],
	["6b288e132146ae1483f1352e", "Luvior V2"],
	["6b288e1d69cf15116a26f507", "Newstart V2"],
	["6b28944b981cfec014435c13", "Antimage"]
];

// ---- 1. Jadwal prediksi ---------------------------------------------------------------------------------------
type Slot = { jam: string; nama: string; pasaran: string[] };
function parseJadwal(raw: unknown): Parsed<Slot[]> {
	if (!Array.isArray(raw) || raw.length < 1 || raw.length > 12) return fail("Jadwal harus berisi 1-12 sesi.");
	const out: Slot[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < raw.length; i++) {
		const r = (raw[i] ?? {}) as Record<string, unknown>;
		const jam = str(r.jam);
		if (!HHMM.test(jam)) return fail(`Sesi ${i + 1}: jam harus berformat HH:MM (00:00-23:59).`);
		if (seen.has(jam)) return fail(`Sesi ${i + 1}: jam ${jam} dipakai dua kali.`);
		seen.add(jam);
		const nama = str(r.nama);
		if (nama.length < 3 || nama.length > 120) return fail(`Sesi ${i + 1}: nama 3-120 karakter.`);
		const list = Array.isArray(r.pasaran) ? r.pasaran : [];
		const pas: string[] = [];
		for (const p of list) {
			const v = str(p).toUpperCase();
			if (!v) continue;
			if (v.length > 40) return fail(`Sesi ${i + 1}: nama pasaran "${v.slice(0, 20)}…" terlalu panjang (maks 40).`);
			if (!pas.includes(v)) pas.push(v);
		}
		if (pas.length < 1 || pas.length > 30) return fail(`Sesi ${i + 1}: isi 1-30 pasaran.`);
		out.push({ jam, nama, pasaran: pas });
	}
	return { ok: true, value: out };
}

// ---- 2. Kata penutup ------------------------------------------------------------------------------------------
type Closing = { slots: string[]; variants: string[] };
function parseClosing(raw: unknown): Parsed<Closing> {
	const r = (raw ?? {}) as Record<string, unknown>;
	const slots = (Array.isArray(r.slots) ? r.slots : []).map(str).filter(Boolean);
	if (slots.length < 1 || slots.length > 4) return fail("Slot penutup: 1-4 jam.");
	for (const s of slots) if (!HHMM.test(s)) return fail(`Jam penutup "${s}" harus berformat HH:MM.`);
	if (new Set(slots).size !== slots.length) return fail("Jam penutup tidak boleh kembar.");
	const sorted = [...slots].sort();
	const variants = (Array.isArray(r.variants) ? r.variants : []).map(str).filter(Boolean);
	if (variants.length < 1 || variants.length > 20) return fail("Kalimat penutup: 1-20 variasi.");
	for (const v of variants) if (v.length < 10 || v.length > 300) return fail("Tiap kalimat penutup 10-300 karakter.");
	return { ok: true, value: { slots: sorted, variants } };
}

// ---- 3. Peta shio ---------------------------------------------------------------------------------------------
type Shio = { names: string[]; zero: string };
const SHIO_NAME = /^[A-Z]{2,20}$/;
function parseShio(raw: unknown): Parsed<Shio> {
	const r = (raw ?? {}) as Record<string, unknown>;
	const names = (Array.isArray(r.names) ? r.names : []).map((x) => str(x).toUpperCase());
	if (names.length !== 12) return fail("Peta shio harus berisi tepat 12 nama.");
	for (const n of names) if (!SHIO_NAME.test(n)) return fail(`Nama shio "${n}" harus huruf saja (2-20 huruf, tanpa spasi).`);
	if (new Set(names).size !== 12) return fail("12 nama shio tidak boleh ada yang kembar.");
	const zero = str(r.zero).toUpperCase();
	if (!SHIO_NAME.test(zero)) return fail("Shio untuk angka 00 harus huruf saja.");
	return { ok: true, value: { names, zero } };
}

// ---- 4. Pool tebak shio ---------------------------------------------------------------------------------------
function parseShioPool(raw: unknown): Parsed<string[]> {
	const list = (Array.isArray(raw) ? raw : []).map((x) => str(x).toUpperCase().replace(/\s+/g, " ")).filter(Boolean);
	const uniq = [...new Set(list)];
	if (uniq.length < 1 || uniq.length > 60) return fail("Pool tebak shio: 1-60 baris.");
	for (const v of uniq) if (v.length < 3 || v.length > 60) return fail(`Baris "${v.slice(0, 20)}…" harus 3-60 karakter.`);
	return { ok: true, value: uniq };
}

// ---- 5. Peta pasaran -> Panel-Z ---------------------------------------------------------------------------------
const SLUG = /^[A-Za-z0-9][A-Za-z0-9-]{0,40}$/;
function parseMarketPanel(raw: unknown): Parsed<Record<string, string>> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail("Format peta pasaran tidak valid.");
	const out: Record<string, string> = {};
	for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
		const key = str(k).toUpperCase();
		const slug = str(v);
		if (!key) continue;
		if (key.length > 60) return fail(`Nama pasaran "${key.slice(0, 20)}…" terlalu panjang (maks 60).`);
		if (!SLUG.test(slug)) return fail(`Slug "${slug.slice(0, 20)}" untuk ${key} hanya boleh huruf, angka, tanda minus (maks 41).`);
		out[key] = slug;
	}
	const n = Object.keys(out).length;
	if (n < 1 || n > 300) return fail("Peta pasaran: 1-300 baris.");
	return { ok: true, value: out };
}

// ---- 6. Pasaran Invest ----------------------------------------------------------------------------------------
function parseInvestPasaran(raw: unknown): Parsed<[string, string][]> {
	const list = Array.isArray(raw) ? raw : [];
	const out: [string, string][] = [];
	const seen = new Set<string>();
	for (const it of list) {
		const a = Array.isArray(it) ? it : [];
		const code = str(a[0]).toLowerCase();
		const name = str(a[1]).toUpperCase();
		if (!code && !name) continue;
		if (!/^p\d{1,8}$/.test(code)) return fail(`Kode "${code.slice(0, 12)}" harus berformat p diikuti angka (mis. p6680).`);
		if (name.length < 1 || name.length > 40) return fail(`Nama untuk ${code} harus 1-40 karakter.`);
		if (seen.has(code)) return fail(`Kode ${code} dipakai dua kali.`);
		seen.add(code);
		out.push([code, name]);
	}
	if (out.length < 1 || out.length > 300) return fail("Daftar pasaran Invest: 1-300 baris.");
	return { ok: true, value: out };
}


// ---- 7. Server admin tiap website (Auto Input) -------------------------------------------------------------------
function parseSiteHost(raw: unknown): Parsed<Record<string, string[]>> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail("Format tidak valid.");
	const out: Record<string, string[]> = {};
	const seen = new Set<string>();
	for (const [h, codes] of Object.entries(raw as Record<string, unknown>)) {
		const host = str(h).toLowerCase();
		if (!host) continue;
		if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(host) || host.length > 100) return fail(`Host "${host.slice(0, 30)}" tidak valid (contoh: ag.suksesbogil.com).`);
		const list = (Array.isArray(codes) ? codes : []).map((c) => str(c).toUpperCase()).filter(Boolean);
		if (!list.length) return fail(`Host ${host}: isi minimal 1 kode website.`);
		for (const c of list) {
			if (!/^[A-Z0-9]{2,12}$/.test(c)) return fail(`Kode website "${c}" harus huruf/angka 2-12 karakter.`);
			if (seen.has(c)) return fail(`Kode website ${c} dipakai di dua host.`);
			seen.add(c);
		}
		out[host] = list;
	}
	if (!Object.keys(out).length || Object.keys(out).length > 30) return fail("Isi 1-30 host.");
	return { ok: true, value: out };
}

function parseOffMarkets(raw: unknown): Parsed<string[]> {
	if (!Array.isArray(raw)) return fail("Format daftar pasaran tidak valid.");
	const list = cleanMarketList(raw);
	const given = new Set(raw.map((x) => str(x)).filter(Boolean));
	if (list.length < given.size && list.length >= 100) return fail("Maksimal 100 pasaran.");
	return { ok: true, value: list };
}

// ---- 8. Kata anchor backlink & hashtag Facebook ---------------------------------------------------------------------
function parseWords(raw: unknown): Parsed<string[]> {
	const list = [...new Set((Array.isArray(raw) ? raw : []).map((x) => str(x).toLowerCase()).filter(Boolean))];
	if (list.length < 3 || list.length > 40) return fail("Isi 3-40 kata.");
	for (const w of list) if (!/^[a-z\u00c0-\u024f]{3,20}$/.test(w)) return fail(`Kata "${w.slice(0, 20)}" harus huruf saja, 3-20 huruf, tanpa spasi.`);
	return { ok: true, value: list };
}
function parseHashtags(raw: unknown): Parsed<string[]> {
	const list = [...new Set((Array.isArray(raw) ? raw : []).map((x) => str(x)).filter(Boolean).map((x) => (x.startsWith("#") ? x : "#" + x)))];
	if (list.length > 15) return fail("Maksimal 15 hashtag.");
	for (const h of list) if (!/^#[A-Za-z0-9_]{2,40}$/.test(h)) return fail(`Hashtag "${h.slice(0, 20)}" hanya boleh huruf, angka, garis bawah.`);
	return { ok: true, value: list };
}

export const MASTER_DEFS: MasterDef<any>[] = [
	{
		key: "md_jadwal", group: "Auto Posting", title: "Jadwal Prediksi",
		hint: "Sesi auto-posting prediksi: jam (WIB), nama sesi, dan daftar pasaran. Urutan = nomor sesi (PRED-1, PRED-2, …) yang dipakai penjaga anti-kirim-ganda; hindari menukar urutan di tengah hari. Sesi baru sebaiknya ditambah di bagian bawah.",
		def: clone(JADWAL_PREDIKSI_CONFIG), parse: parseJadwal,
		apply: (v: Slot[]) => replaceArray(JADWAL_PREDIKSI_CONFIG, v),
	},
	{
		key: "md_closing", group: "Auto Posting", title: "Kata-kata Penutup Prediksi",
		hint: "Jam kiriman penutup (1-4) dan variasi kalimatnya. Variasi dipilih acak-tetap per hari/website.",
		def: { slots: clone(CLOSING_PREDICTION_SLOTS), variants: clone(CLOSING_PREDICTION_VARIANTS) }, parse: parseClosing,
		apply: (v: Closing) => { replaceArray(CLOSING_PREDICTION_SLOTS, v.slots); replaceArray(CLOSING_PREDICTION_VARIANTS, v.variants); },
	},
	{
		key: "md_shio_pool", group: "Auto Posting", title: "Pool Tebak Shio",
		hint: "Pilihan teks 'TEBAK SHIO' di prediksi (satu per baris, mis. ANJING - KUDA).",
		def: clone(DAFTAR_SHIO), parse: parseShioPool,
		apply: (v: string[]) => replaceArray(DAFTAR_SHIO, v),
	},
	{
		key: "md_shio", group: "Shio", title: "Peta Shio (angka -> shio)",
		hint: "Dipakai untuk memeriksa/mengoreksi baris 'Shio :' pada hasil. Dua angka terakhir Prize 1 dibagi 12: sisa 1 = nama pertama, … sisa 0 (12) = nama ke-12. Angka 00 punya shio tersendiri.",
		def: { names: SHIO_ORDER.slice(1), zero: SHIO_CONFIG.zero }, parse: parseShio,
		apply: (v: Shio) => { v.names.forEach((n, i) => { SHIO_ORDER[i + 1] = n; }); SHIO_CONFIG.zero = v.zero; },
	},
	{
		key: "md_market_panel", group: "Pasaran", title: "Peta Pasaran -> Panel-Z",
		hint: "Nama pasaran di teks hasil (huruf besar) -> slug di Panel-Z. Salah slug = pengiriman Panel-Z gagal untuk pasaran itu.",
		def: clone(MARKET_TO_PANEL), parse: parseMarketPanel,
		apply: (v: Record<string, string>) => {
			for (const k of Object.keys(MARKET_TO_PANEL)) delete MARKET_TO_PANEL[k];
			Object.assign(MARKET_TO_PANEL, v);
		},
	},
	{
		key: "md_music_yt", group: "Musik", title: "Daftar Putar Musik (YouTube)",
		hint: "Lagu/playlist yang muncul di menu Musik untuk semua akun yang diizinkan. Satu baris satu entri: Nama = link YouTube (video, playlist, atau link YouTube Music). Kosong = menu Musik tetap bisa dipakai lewat Cari Judul.",
		def: clone(MUSIC_SEED), parse: parseMusic,
		apply: (v: [string, string][]) => replaceArray(MUSIC_LIST, v),
	},
	{
		key: "md_music_src", group: "Musik", title: "Sumber Perpustakaan Musik (playlist YouTube)",
		hint: "Playlist YouTube yang isinya diambil ke Perpustakaan Lagu menu Musik supaya Cari Judul bisa menemukan lagunya TANPA memotong kuota. Satu baris: Nama = link playlist YouTube. Murah: 1 unit kuota per 50 lagu; diperbarui otomatis (Pengaturan Sistem > Musik). Playlist di Daftar Putar otomatis ikut.",
		def: [], parse: parseMusicSources,
		apply: (v: [string, string][]) => replaceArray(MUSIC_SOURCES, v),
	},
	{
		key: "md_invest_pasaran", group: "Pasaran", title: "Daftar Pasaran AutoCheck Invest",
		hint: "Daftar bawaan (kode panel agen + nama) untuk scan Invest. Tiap user tetap bisa menimpa daftarnya sendiri di menu AutoCheck Invest.",
		def: clone(INVEST_PASARAN), parse: parseInvestPasaran,
		apply: (v: [string, string][]) => replaceArray(INVEST_PASARAN, v),
	},
	{
		key: "md_site_host", group: "Auto Input", title: "Server Admin per Website",
		hint: "Host admin tempat tiap website berada (host -> kode website). Host wajib berada di domain yang diizinkan (Admin > Integrasi > Domain admin).",
		def: clone(SITE_HOST_DEFAULT), parse: parseSiteHost,
		apply: (v: Record<string, string[]>) => setSiteHosts(v),
	},
	{
		key: "md_ai_off_markets", group: "Auto Input", title: "Pasaran yang Tidak di-Auto Prediksi",
		hint: "Pasaran di daftar ini dilewati Auto Prediksi untuk SEMUA user (tidak dibuat job, tidak dicoba ulang, tidak memicu peringatan) -- operator input manual. Kosong = semua pasaran di-auto. Juga bisa diatur lewat saklar di menu Auto Prediksi (khusus admin).",
		def: [] as string[], parse: parseOffMarkets,
		apply: (v: string[]) => setGlobalOffMarkets(v),
	},
	{
		key: "md_motion_vendors", group: "Laporan", title: "Vendor Motion (bawaan Rekap Vendor)",
		hint: "Daftar vendor Motion (vendor_id = nama) yang otomatis tampil di Setting > Motion > Rekap Vendor saat daftar vendor akun masih kosong. Mengubah daftar ini TIDAK mengubah daftar yang sudah disimpan operator.",
		def: clone(MOTION_VENDOR_SEED), parse: parseMotionVendors,
		apply: (v: [string, string][]) => replaceArray(MOTION_VENDOR_DEFAULT, v),
	},
	{
		key: "md_anchor_words", group: "Bot News", title: "Kata Anchor Backlink",
		hint: "Kata di dalam artikel yang boleh dijadikan tautan backlink (hanya kemunculan pertama).",
		def: clone(ANCHOR_WORD_CANDIDATES), parse: parseWords,
		apply: (v: string[]) => replaceArray(ANCHOR_WORD_CANDIDATES, v),
	},
	{
		key: "md_fb_hashtags", group: "Bot News", title: "Hashtag Tetap Caption Facebook",
		hint: "Hashtag yang selalu dipasang di caption template Facebook (0-15).",
		def: clone(FB_TEMPLATE_EVERGREEN_HASHTAGS), parse: parseHashtags,
		apply: (v: string[]) => replaceArray(FB_TEMPLATE_EVERGREEN_HASHTAGS, v),
	},
];

const BY_KEY = new Map(MASTER_DEFS.map((d) => [d.key, d]));
const TTL_MS = 15_000;
let loadedAt = 0;
let inflight: Promise<void> | null = null;

export function resetMasterCache(): void {
	loadedAt = 0;
}

async function doLoad(env: Env): Promise<void> {
	const rows = await env.DB.prepare(`SELECT key, value FROM settings WHERE key LIKE 'md\\_%' ESCAPE '\\'`).all<{ key: string; value: string }>();
	const stored = new Map((rows.results ?? []).map((r) => [r.key, r.value]));
	for (const d of MASTER_DEFS) {
		let applied = false;
		const raw = stored.get(d.key);
		if (raw) {
			try {
				const p = d.parse(JSON.parse(raw));
				if (p.ok) { d.apply(p.value); applied = true; }
			} catch {
				/* JSON rusak -> bawaan */
			}
		}
		if (!applied) d.apply(clone(d.def));
	}
}

/** Terapkan data master dari D1 ke daftar yang dipakai kode. Aman dipanggil di tiap request (cache 15 dtk).
 *  Batas tunggu pemuatan bersama. Dipakai SEMUA request: tanpa batas, satu query D1 yang menggantung membuat seluruh
 *  isolate ikut menggantung (panel "Memuat…" / login "Memverifikasi…" tanpa akhir). Lewat batas -> lanjut dengan nilai
 *  yang sedang berlaku dan coba muat lagi beberapa detik kemudian. */
export const MASTER_LOAD_TIMEOUT_MS = 4000;
export async function loadMasterData(env: Env): Promise<void> {
	if (Date.now() - loadedAt < TTL_MS) return;
	const p = inflight ?? startLoad(env);
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timedOut = await Promise.race([
		// janji request lain yang sudah berakhir (galat lintas-request) diperlakukan seperti timeout: dilepas, lanjut dengan nilai berlaku
		p.then(() => false, () => true),
		new Promise<boolean>((res) => {
			timer = setTimeout(() => res(true), MASTER_LOAD_TIMEOUT_MS);
		}),
	]);
	if (timer) clearTimeout(timer);
	if (timedOut && inflight === p) {
		// lepaskan janji yang menggantung supaya request berikutnya tidak ikut menunggu; muat ulang ±3 dtk lagi
		inflight = null;
		loadedAt = Date.now() - TTL_MS + 3000;
		console.error("loadMasterData: lebih dari " + MASTER_LOAD_TIMEOUT_MS + " ms, lanjut dengan nilai yang berlaku");
	}
}
function startLoad(env: Env): Promise<void> {
	const self: { p: Promise<void> | null } = { p: null };
	const p: Promise<void> = (async () => {
		try {
			await doLoad(env);
			await loadIntegrations(env);
			setFetchTimeoutMs((await getSys(env, "sys_fetch_timeout_sec")) * 1000);
		} catch {
			/* tabel settings belum siap -> pakai yang sedang berlaku (bawaan) */
		} finally {
			if (inflight === self.p) {
				loadedAt = Date.now();
				inflight = null;
			}
		}
	})();
	self.p = p;
	inflight = p;
	return p;
}

export function getMasterDef(key: string): MasterDef | undefined {
	return BY_KEY.get(key);
}

export async function listMaster(env: Env): Promise<{ key: string; group: string; title: string; hint: string; value: unknown; def: unknown; custom: boolean }[]> {
	const rows = await env.DB.prepare(`SELECT key, value FROM settings WHERE key LIKE 'md\\_%' ESCAPE '\\'`).all<{ key: string; value: string }>();
	const stored = new Map((rows.results ?? []).map((r) => [r.key, r.value]));
	return MASTER_DEFS.map((d) => {
		let value: unknown = d.def;
		let custom = false;
		const raw = stored.get(d.key);
		if (raw) {
			try {
				const p = d.parse(JSON.parse(raw));
				if (p.ok) { value = p.value; custom = true; }
			} catch {
				/* bawaan */
			}
		}
		return { key: d.key, group: d.group, title: d.title, hint: d.hint, value, def: d.def, custom };
	});
}

/** Simpan satu data master (value === null -> kembalikan ke bawaan). Mengembalikan pesan galat validasi bila ditolak. */
export async function saveMaster(env: Env, key: string, value: unknown): Promise<{ ok: true; reset: boolean } | { ok: false; error: string }> {
	const d = BY_KEY.get(key);
	if (!d) return { ok: false, error: "Data master tidak dikenal." };
	if (value === null) {
		await env.DB.prepare(`DELETE FROM settings WHERE key = ?`).bind(key).run();
		resetMasterCache();
		await loadMasterData(env);
		return { ok: true, reset: true };
	}
	const p = d.parse(value);
	if (!p.ok) return { ok: false, error: p.error };
	await env.DB.prepare(`INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
		.bind(key, JSON.stringify(p.value))
		.run();
	resetMasterCache();
	await loadMasterData(env);
	return { ok: true, reset: false };
}
