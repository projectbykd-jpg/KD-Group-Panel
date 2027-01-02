// Build panel-worker/public/index.html from the legacy Apps Script HTML files.
// - Index.html  : page shell, contains <?!= include('Styles') ?> and <?!= include('Scripts') ?>
// - Styles.html : <style>...</style>
// - Scripts.html: <script>...</script>  (uses google.script.run)
//
// We inline Styles + Scripts and prepend a google.script.run -> fetch('/api') shim.
import { createHash } from "node:crypto";
import { buildSync } from "esbuild";
import { readFileSync, writeFileSync, mkdirSync, existsSync, copyFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "..");
const src = (name) => readFileSync(resolve(root, "ui-src", name), "utf8");

const indexHtml = src("Index.html");
const stylesHtml = src("Styles.html");
const scriptsHtml = src("Scripts.html");
const fixesHtml = src("Sound.html") + src("Photo.html") + src("Chat.html") + src("Fixes.html") + src("Notif.html") + src("Backup.html") + src("Account.html"); // Chat dulu: Fixes (Broadcast) memakai window.KDChat
const liveResultFixHtml = src("LiveResultFix.html");
const redesignCss = src("Redesign.css") + src("Chat.css");

// Positional-arg -> /api body-field mapping, keyed by function name.
const ARG_MAP = {
	checkLogin: ["username", "password"],
	resumeSession: ["token"],
	logout: ["token"],
	logoutSession: ["token"],
	changeMyPassword: ["token", "oldPassword", "newPassword"],
	requestPasswordReset: ["username", "note"],
	adminListResetRequests: ["token"],
	adminDismissResetRequest: ["token", "id"],
	adminResetPassword: ["token", "targetUsername"],
	getBootstrapData: ["token"],
	getDashboardData: ["token", "options"],
	getLivePanelData: ["token", "opts"],
	getCurrentUserProfile: ["token"],
	logClientActivity: ["token", "act", "detail", "status", "content"],
	smartAutoSendFast: ["rawText", "token", "autoInputDone", "systems"],
	autoInputBeforeSend: ["rawText", "token"],
	retryFailedSystem: ["rawText", "token", "systemName", "website"],
	sendToPanelZOnly: ["market", "angka", "token"],
	adminListUsers: ["token"],
	adminSaveUser: ["token", "data"],
	getBroadcasts: ["token"],
	getPhotos: ["token"],
	setMyPhoto: ["token", "image"],
	removePhoto: ["token", "uid"],
	pushInfo: ["token"],
	pushSubscribe: ["token", "sub"],
	pushUnsubscribe: ["token", "endpoint"],
	pushTest: ["token", "endpoint"],
	chatList: ["token", "all"],
	adminBackup: ["token", "op", "data"],
	chatMessages: ["token", "conv", "before", "from"],
	chatSearch: ["token", "conv", "q", "kind"],
	chatForward: ["token", "id", "convs", "key"],
	chatReact: ["token", "id", "emoji"],
	chatPin: ["token", "conv", "id"],
	chatPref: ["token", "conv", "key", "on"],
	chatRead: ["token", "conv", "upTo"],
	chatSend: ["token", "conv", "body"],
	chatSendMany: ["token", "conv", "items"],
	chatEdit: ["token", "id", "text"],
	chatUploadStart: ["token", "conv", "mime", "size"],
	chatGifSearch: ["token", "q", "offset", "kind"],
	chatStickers: ["token"],
	chatStickerUploadStart: ["token", "mime", "size"],
	chatStickerSave: ["token", "id", "w", "h"],
	chatStickerFromMsg: ["token", "id"],
	chatStickerDelete: ["token", "id"],
	chatOpenDm: ["token", "user"],
	chatCreateGroup: ["token", "name", "users"],
	chatGroupUpdate: ["token", "conv", "op", "value"],
	chatDeleteMessage: ["token", "id"],
	chatDeleteConv: ["token", "conv"],
	markBroadcastsRead: ["token", "upTo"],
	adminSendBroadcast: ["token", "text", "important"],
	adminDeleteBroadcast: ["token", "id"],
	adminBulkSetMenus: ["token", "usernames", "menus", "mode"],
	adminDeleteUser: ["token", "targetUsername"],
	adminResetUserLock: ["token", "targetUsername"],
	adminListActiveSessions: ["token"],
	adminRevokeSessions: ["token", "target"],
	adminListAgents: ["token"],
	adminAgentStop: ["token", "target", "stop"],
	setMaintenance: ["token", "enabled", "message"],
	getClosedMenus: ["token"],
	setClosedMenus: ["token", "menus", "message", "until"],
	getMusicList: ["token"],
	searchMusic: ["token", "query"],
	searchMusicLocal: ["token", "query"],
	musicPlayed: ["token", "url"],
	adminMusicHide: ["token", "id", "hidden"],
	adminMusicSyncNow: ["token"],
	adminListSites: ["token"],
	adminSaveSite: ["token", "data"],
	adminDeleteSite: ["token", "website"],
	autoInputGetState: ["token"],
	autoInputSetEnabled: ["token", "enabled"],
	autoInputSetMarkets: ["token", "markets"],
	autoInputSaveSession: ["token", "data"],
	autoInputDeleteSession: ["token", "website"],
	autoInputSaveProxy: ["token", "data"],
	autoInputDeleteProxy: ["token"],
	autoInputTestProxy: ["token"],
	autoInputAgentKeyCreate: ["token"],
	autoInputAgentKeyRevoke: ["token"],
	autoInputAgentStop: ["token"],
	autoInputAgentStart: ["token"],
	autoInputClearJob: ["token", "jobId"],
	autoInputHideJobs: ["token", "ids"],
	autoInputDismissToto: ["token", "ids"],
	autoInputTest: ["token", "website", "market"],
	autoInputProxyTestStatus: ["token", "jobId"],
	autoInputJobStatus: ["token", "website", "market"],
	autoInputRun: ["token", "jobId"],
	autoInputTotals: ["token"],
	autoInputTotalsRefresh: ["token", "id"],
	autoInputTotalsCheck: ["token", "data"],
	autoInputAlerts: ["token"],
	autoInputTotoLog: ["token"],
	autoInputTotoRun: ["token"],
	autoInputAckAlerts: ["token", "ids"],
	getPredictionStatusData: ["token"],
	generateClosingPredictionCopy: ["token", "slot"],
	sendClosingPredictionAuto: ["token", "websites", "slot"],
	generatePredictionCopyBundle: ["index", "token"],
	sendPredictionAuto: ["index", "token", "websites"],
	adminRunActivityBackup: ["token"],
	setupAutoPostTriggers: ["token"],
	adminGetAutoPostWebhook: ["token"],
	adminSetAutoPost: ["token", "enabled"],
	adminRunAutoPostNow: ["token"],
	investGetConfig: ["token"],
	investSaveConfig: ["token", "payload"],
	investTestSession: ["token"],
	investStartScan: ["token"],
	investContinueScan: ["token"],
	investResetScan: ["token"],
	investGetStatus: ["token"],
	investGetWarnings: ["token"],
	pgaPendingSync: ["token", "rows"],
	pgaPendingStatus: ["token"],
	wdListedSync: ["token", "rows"],
	wdListedGetList: ["token", "rev"],
	wdListedCheck: ["token", "id"],
	wdListedRemove: ["token", "id"],
	lapGetConfig: ["token"],
	lapSaveConfig: ["token", "data"],
	lapSaveProxySites: ["token", "sites"],
	adminGetSystemSettings: ["token"],
	adminErrorList: ["token", "options"],
	adminErrorSet: ["token", "ids", "status"],
	adminErrorDelete: ["token", "ids", "scope"],
	adminErrorAlertTest: ["token"],
	adminErrorSelfTest: ["token"],
	adminDailyReportSend: ["token", "day"],
	clientErrorReport: ["token", "report"],
	adminSaveSystemSettings: ["token", "values"],
	adminGetMasterData: ["token"],
	adminSaveMasterData: ["token", "key", "value"],
	shioMapGet: ["token"],
	homeInsights: ["token"],
	adminGetIntegrations: ["token"],
	adminSaveIntegrations: ["token", "values"],
	adminTestIntegrations: ["token"],
	assistantGetConfig: ["token"],
	assistantClearGaps: ["token"],
	assistantSaveConfig: ["token", "dedicated"],
	assistantModels: ["token", "base_url", "key"],
	assistantTest: ["token"],
	assistantStatus: ["token"],
	assistantAsk: ["token", "message", "history", "image"],
	lapGetSpecialOps: ["token"],
	lapSaveSpecialOps: ["token", "operators"],
	lapRunAdmin: ["token", "startDate", "endDate", "website"],
	lapMotionVendorImport: ["token", "startDate", "endDate", "website", "part", "data"],
	lapMotionServerTest: ["token", "website"],
	lapMotionImport: ["token", "startDate", "endDate", "depoPaidRows", "depoCreateRows", "wdRows", "website"],
	lapMozartImport: ["token", "startDate", "endDate", "depositRows", "withdrawRows", "accountsRaw", "panelsRaw"],
	lapAdminStatus: ["token", "jobId"],
	lapJobs: ["token"],
	lapGetResults: ["token", "modules", "website"],
	botNewsStatus: ["token"],
	botNewsSaveConfig: ["token", "data"],
	botNewsAddSource: ["token", "data"],
	botNewsToggleSource: ["token", "data"],
	botNewsDeleteSource: ["token", "data"],
	botNewsRunNow: ["token", "count"],
	botNewsRunSiteNow: ["token", "count"],
	botNewsRunViaGithub: ["token", "count", "target"],
	botNewsGithubRunStatus: ["token"],
	botFbRunNow: ["token"],
	botFbTemplateGenerate: ["token"],
	botNewsSkip: ["token", "data"],
	botBloggerAuthUrl: ["token"],
	botBloggerConnect: ["token", "data"],
	botBloggerTest: ["token"],
	botAiList: ["token"],
	botAiSave: ["token", "data"],
	botAiDelete: ["token", "data"],
	botAiReorder: ["token", "data"],
	botAiTopUp: ["token", "data"],
	botAiTest: ["token", "data"],
	botAiModels: ["token", "data"],
	botFbTest: ["token", "data"],
	botTgChannelTest: ["token", "data"],
	botTgChannelSendNow: ["token"],
	livechatListSessions: ["token"],
	livechatGetBotKey: ["token"],
	livechatResetBotKey: ["token"],
	livechatSetBotEnabled: ["token", "sessionKey", "enabled"],
	livechatListTemplates: ["token"],
	livechatSaveTemplate: ["token", "data"],
	livechatDeleteTemplate: ["token", "id"],
	livechatRecentLogs: ["token"],
};

// Aksi BACA murni (tidak mengubah data, tidak memicu kerja latar) -> aman diulang otomatis oleh shim bila gagal sesaat.
const RETRY_READ_ACTIONS = Object.fromEntries([
	"getBroadcasts", "pushInfo", "getPhotos", "chatList", "chatMessages", "chatSearch", "getBootstrapData", "getDashboardData", "homeInsights", "getLivePanelData", "getCurrentUserProfile",
	"adminListUsers", "adminListActiveSessions", "adminGetSystemSettings", "adminErrorList", "adminGetMasterData", "shioMapGet",
	"adminGetIntegrations", "adminListSites", "autoInputGetState", "autoInputTotals", "autoInputAlerts", "autoInputTotoLog",
	"autoInputJobStatus", "getPredictionStatusData", "investGetConfig", "investGetWarnings", "pgaPendingStatus", "wdListedGetList",
	"lapGetConfig", "lapGetSpecialOps", "lapAdminStatus", "lapJobs", "lapGetResults", "assistantGetConfig", "assistantStatus",
	"botNewsStatus", "botAiList", "livechatListSessions", "livechatListTemplates", "livechatRecentLogs",
].map((k) => [k, 1]));

const shim = `<script>
/* ==== google.script.run -> fetch('/api') shim (panel-worker) ==== */
(function () {
  var API = "/api";
  var ARG_MAP = ${JSON.stringify(ARG_MAP)};
  var SESSION_EXEMPT = { checkLogin: 1, resumeSession: 1, getBootstrapData: 1, logout: 1, logoutSession: 1, changeMyPassword: 1, requestPasswordReset: 1 };
  // Terjemahkan jawaban galat non-JSON jadi kalimat yang bisa ditindaklanjuti.
  function describeHttp(status, text) {
    var snip = String(text || "").replace(/<[^>]*>/g, " ").replace(/\\s+/g, " ").trim().slice(0, 160);
    var code = (snip.match(/(?:error code:?|error)\\s*(\\d{4})/i) || [])[1];
    var hint = code === "1015" || code === "1027" || status === 429 ? " (kuota/laju Cloudflare terlampaui)"
      : code === "1102" || code === "1101" ? " (Worker gagal/kehabisan sumber daya)"
      : status >= 500 ? " (server bermasalah)" : "";
    return "Server membalas galat HTTP " + status + (code ? " kode " + code : "") + hint + (snip ? ": " + snip : ".");
  }
  // Penanda status server di dashboard: hanya hijau kalau /api benar-benar menjawab.
  var failStreak = 0;
  function reportHealth(ok, why) {
    failStreak = ok ? 0 : failStreak + 1;
    try { window.dispatchEvent(new CustomEvent("kd:api-health", { detail: { ok: ok, streak: failStreak, why: why } })); } catch (e) {}
  }
  function call(fn, args, onOk, onErr) {
    var body = { action: fn };
    var names = ARG_MAP[fn];
    if (names) {
      for (var i = 0; i < names.length; i++) body[names[i]] = args[i];
    } else {
      body._args = Array.prototype.slice.call(args);
    }
    // Batas waktu: tanpa ini request yang menggantung (jaringan HP putus di
    // tengah jalan) membuat tombol "MENYIMPAN..." berputar selamanya.
    // 180 dtk sengaja longgar -- tarik laporan / proses BOT bisa puluhan detik.
    // Aksi BACA (RETRY_OK) diulang otomatis (maks 2x) bila gagal karena jaringan putus sesaat / 5xx Cloudflare / galat
    // sementara database -- operator tidak perlu klik ulang dan tidak melihat "server error" untuk gangguan sekejap.
    // Aksi tulis TIDAK pernah diulang (bisa sudah tereksekusi di server).
    var RETRY_OK = ${JSON.stringify(RETRY_READ_ACTIONS)};
    var RETRY_DELAYS = [600, 1600];
    var TRANSIENT_MSG = /network connection lost|overloaded|timed? ?out|temporar|unavailable|please retry|object to be reset|capacity|too many requests|error code: ?(?:1015|1102|1101|502|503|504|52[0-9])/i;
    function go(n) {
      var ctrl = typeof AbortController === "function" ? new AbortController() : null;
      var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 180000) : null;
      var canRetry = !!RETRY_OK[fn] && n < RETRY_DELAYS.length;
      var again = function () { setTimeout(function () { go(n + 1); }, RETRY_DELAYS[n]); };
      var settled = function () { window.__kdInflight--; if (!RETRY_OK[fn]) window.__kdLastWrite = Date.now(); };
      window.__kdInflight = (window.__kdInflight || 0) + 1; // update otomatis menunggu permintaan yang sedang jalan
      fetch(API, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: ctrl ? ctrl.signal : undefined,
      })
        .then(function (r) { return r.text().then(function (t) { return { status: r.status, text: t }; }); })
        .then(function (x) { settled(); return x; }, function (e) { settled(); throw e; })
        .then(function (res) {
          if (timer) clearTimeout(timer);
          var t = res.text, data, parsed = true;
          try { data = t ? JSON.parse(t) : null; } catch (e) { parsed = false; data = t; }
          // Jawaban BUKAN JSON (halaman galat Cloudflare: kuota habis / Worker crash / 5xx) dulu diteruskan ke
          // fungsi tampilan sebagai teks -> dashboard tampil "0" seolah normal. Sekarang dihitung GAGAL, jujur.
          if (!parsed || (data === null && res.status >= 400)) {
            if (canRetry && navigator.onLine !== false && (res.status >= 500 || res.status === 429 || res.status === 408)) { again(); return; }
            var why = describeHttp(res.status, t);
            reportHealth(false, why);
            (onErr || function () {})(new Error(why));
            return;
          }
          // Galat server yang terbukti sementara (JSON berisi pesan database/jaringan putus) pada aksi baca -> ulang diam-diam.
          if (canRetry && res.status >= 500 && data && data.success === false && (res.status === 504 || TRANSIENT_MSG.test(String(data.message || "")))) { again(); return; }
          reportHealth(true, "");
          // Sesi ditolak server -> beri tahu panel sekali (lihat listener
          // 'kd:session-expired' di Scripts.html). Endpoint login/bootstrap
          // punya penanganan sendiri, jadi dikecualikan.
          if (data && data.success === false && !SESSION_EXEMPT[fn] &&
              /sesi tidak valid|telah berakhir|akun tidak ditemukan|akun sedang|akun terkunci/i.test(String(data.message || ""))) {
            // Sertakan token yang DIPAKAI permintaan ini: jawaban untuk token lama (poller sisa sesi sebelumnya) tidak boleh menendang sesi baru yang sah.
            try { window.dispatchEvent(new CustomEvent("kd:session-expired", { detail: { message: String(data.message), token: String(body.token == null ? "" : body.token) } })); } catch (e) {}
          }
          // Masih memakai password sementara -> panel membuka layar Buat Password Baru (jaring pengaman bila ada permintaan lolos).
          if (data && data.success === false && /Buat password baru dulu sebelum memakai panel/.test(String(data.message || ""))) {
            try { window.dispatchEvent(new CustomEvent("kd:must-change-pw")); } catch (e) {}
          }
          // Server menolak karena menu DITUTUP admin -> sinkronkan sidebar seketika (tanpa menunggu poll 1-3 menit).
          if (data && data.success === false && /sedang ditutup oleh admin/i.test(String(data.message || ""))) {
            try { window.dispatchEvent(new CustomEvent("kd:menu-closed", { detail: { message: String(data.message) } })); } catch (e) {}
          }
          try {
            (onOk || function () {})(data);
          } catch (renderErr) {
            // Galat di fungsi tampilan (bukan jaringan): dulu ikut ditangkap .catch di bawah dan tampil sebagai
            // "Tidak dapat menghubungi server" sehingga bug render tidak bisa dilacak. Sekarang jujur + tercatat di console.
            try { console.error("[panel] galat saat memproses jawaban " + fn, renderErr); } catch (e) {}
            // Masuk Admin > Error & Bug (bug tampilan nyata, bukan jaringan).
            try { window.dispatchEvent(new CustomEvent("kd:client-error", { detail: { message: "Galat tampilan (" + fn + "): " + ((renderErr && renderErr.message) || renderErr), stack: renderErr && renderErr.stack, loc: "render:" + fn } })); } catch (e) {}
            (onErr || function () {})(new Error("Galat tampilan (" + fn + "): " + ((renderErr && renderErr.message) || renderErr)));
          }
        })
        .catch(function (e) {
          if (timer) clearTimeout(timer);
          var aborted = e && e.name === "AbortError";
          if (canRetry && !aborted && navigator.onLine !== false) { again(); return; }
          var msg = aborted
            ? "Server tidak merespons (lebih dari 3 menit). Coba lagi."
            : (navigator.onLine === false ? "Tidak ada koneksi internet." : "Tidak dapat menghubungi server. Periksa koneksi lalu coba lagi.");
          reportHealth(false, msg);
          (onErr || function () {})(new Error(msg));
        });
    }
    go(0);
  }
  function makeRunner(onOk, onErr) {
    return new Proxy(Object.create(null), {
      get: function (_t, prop) {
        if (prop === "withSuccessHandler") return function (cb) { return makeRunner(cb, onErr); };
        if (prop === "withFailureHandler") return function (cb) { return makeRunner(onOk, cb); };
        if (prop === "withUserObject") return function () { return makeRunner(onOk, onErr); };
        return function () { call(String(prop), arguments, onOk, onErr); };
      },
    });
  }
  var noop = function () {};
  window.google = window.google || {};
  window.google.script = {
    run: makeRunner(null, null),
    history: { push: noop, replace: noop, setChangeHandler: noop },
    host: { close: noop, setHeight: noop, origin: "", editor: { focus: noop } },
    url: { getLocation: function (cb) { cb && cb({ parameter: {}, parameters: {}, hash: "" }); } },
  };
})();
</script>`;

function buildTailwind() {
	const cli = resolve(root, "node_modules", "tailwindcss", "lib", "cli.js");
	if (!existsSync(cli)) {
		// Dulu jatuh diam-diam ke Tailwind Play CDN (compiler runtime di browser
		// -> panel berat). Sekarang build GAGAL supaya itu tidak pernah ter-deploy.
		console.error("ERROR: tailwindcss belum ter-install. Jalankan `npm ci` dulu.");
		process.exit(1);
	}
	const outCss = resolve(root, "public", "_tw.css");
	mkdirSync(dirname(outCss), { recursive: true });
	execFileSync(
		process.execPath,
		[cli, "-c", resolve(root, "tailwind.config.js"), "-i", resolve(root, "ui-src", "tw.css"), "-o", outCss, "--minify"],
		{ cwd: root, stdio: ["ignore", "ignore", "inherit"] },
	);
	return readFileSync(outCss, "utf8");
}
const tailwindCss = buildTailwind();

// Partial yang di-inline (Styles/Fixes/LiveResultFix/Scripts) hanya boleh berisi
// blok <style>/<script> + komentar HTML. Teks lain di luar tag itu -- mis. CSS
// yang tertulis sesudah </style> -- tampil mentah di halaman. Pernah terjadi
// (header "V5") dan dulu "diperbaiki" dengan JS yang menghapus teksnya.
for (const [name, html] of [["Styles.html", stylesHtml], ["Fixes.html", fixesHtml], ["LiveResultFix.html", liveResultFixHtml], ["Scripts.html", scriptsHtml]]) {
	const stray = html
		.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
		.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
		.replace(/<!--[\s\S]*?-->/g, "")
		.trim();
	if (stray) {
		console.error(`ERROR: ui-src/${name} punya teks di luar <style>/<script> (akan tampil mentah di halaman):\n  ${stray.slice(0, 160)}`);
		process.exit(1);
	}
}

let out = indexHtml;
// Tailwind di-inline SESUDAH Styles.html: kalau sebelum, CSS custom menang atas
// utility Tailwind dan layout (mis. header) berantakan.
out = out.replace(
	/<\?!?=?\s*include\(\s*['"]Styles['"]\s*\)\s*;?\s*\?>/,
	() => stylesHtml + `\n<style id="tw-base">\n${tailwindCss}\n</style>\n<style id="kd-professional-redesign">\n${redesignCss}\n</style>`,
);
out = out.replace(/<\?!?=?\s*include\(\s*['"]Scripts['"]\s*\)\s*;?\s*\?>/, () => shim + "\n" + scriptsHtml + "\n" + fixesHtml + "\n" + liveResultFixHtml);
out = out.replace(/<\?!?=?[\s\S]*?\?>/g, "");

if (/<\?/.test(out) || /include\(/.test(out)) {
	console.error("ERROR: sisa scriptlet Apps Script masih ada di output.");
	process.exit(1);
}

// Cek sintaks SEMUA <script> inline sebelum ditulis: satu koma/kurung yang
// salah di Scripts.html dulu baru ketahuan sesudah deploy (panel blank).
// Sekarang build langsung gagal dan menyebut baris yang rusak.
let scriptNo = 0;
for (const m of out.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
	scriptNo++;
	try {
		new vm.Script(m[1], { filename: `inline-script-${scriptNo}.js` });
	} catch (e) {
		const line = out.slice(0, m.index).split("\n").length;
		console.error(`ERROR: sintaks JS rusak di <script> inline #${scriptNo} (public/index.html sekitar baris ${line}): ${e.message}`);
		console.error(String(e.stack || "").split("\n").slice(0, 4).join("\n"));
		process.exit(1);
	}
}

const outDir = resolve(root, "public");
mkdirSync(outDir, { recursive: true });
// Aset gambar milik panel (logo, favicon) disimpan di ui-src/ (public/ di-ignore
// karena hasil build) lalu disalin ke sini -- tidak lagi bergantung ke i.ibb.co.
for (const f of ["logo.png", "favicon.png", "app-192.png", "app-512.png", "badge-96.png", "sw.js", "manifest.webmanifest"]) copyFileSync(resolve(root, "ui-src", f), resolve(outDir, f));
// Logo website (HUGO.svg, FOLA.svg, ...) & emblem role BOT (BOT.svg): nama KODE huruf besar + .svg. File PNG asli tetap
// disimpan di ui-src/ (tidak pernah hilang) tetapi TIDAK disalin ke produksi karena tidak dirujuk UI mana pun.
for (const f of readdirSync(resolve(root, "ui-src"))) {
	if (/^[A-Z]{2,8}\.svg$/.test(f)) copyFileSync(resolve(root, "ui-src", f), resolve(outDir, f));
}
// Ikon Font Awesome DISIMPAN DI SERVER PANEL (dulu dari cdnjs.cloudflare.com): CDN yang lambat/diblokir di jaringan
// operator -> CSS terambil tapi file font gagal -> semua ikon jadi kotak "□" (laporan pemilik 24 Okt 2026). Versi terkunci di
// package.json (devDependency) dan masuk ke nama folder, jadi cache panjang aman. Hanya woff2 (semua browser modern).
const FA_VER = JSON.parse(readFileSync(resolve(root, "node_modules/@fortawesome/fontawesome-free/package.json"), "utf8")).version;
const faDir = resolve(outDir, `vendor/fa-${FA_VER}`);
if (!out.includes(`href="vendor/fa-${FA_VER}/css/all.min.css"`) || /cdnjs\.cloudflare\.com\/ajax\/libs\/font-awesome/.test(out)) {
	console.error(`ERROR: Index.html harus memuat ikon dari vendor/fa-${FA_VER}/css/all.min.css (versi package.json), bukan CDN.`);
	process.exit(1);
}
mkdirSync(resolve(faDir, "css"), { recursive: true });
mkdirSync(resolve(faDir, "webfonts"), { recursive: true });
copyFileSync(resolve(root, "node_modules/@fortawesome/fontawesome-free/css/all.min.css"), resolve(faDir, "css/all.min.css"));
for (const f of readdirSync(resolve(root, "node_modules/@fortawesome/fontawesome-free/webfonts"))) {
	if (f.endsWith(".woff2")) copyFileSync(resolve(root, "node_modules/@fortawesome/fontawesome-free/webfonts", f), resolve(faDir, "webfonts", f));
}
// Font, kalender (flatpickr) & animasi (anime.js) juga DARI SERVER PANEL (dulu fonts.googleapis.com, cdn.jsdelivr.net,
// cdnjs.cloudflare.com). CSS CDN menahan tampilan pertama dan skrip `defer` menahan DOMContentLoaded -- semua awal panel
// (layar login, pulihkan sesi) menunggu CDN: CDN lambat 8 dtk = panel muncul 8 dtk (laporan pemilik 25 Okt 2026 "refresh
// loadingnya lama"). Versi terkunci di package.json dan masuk ke nama folder (cache panjang aman).
const pkgVer = (name) => JSON.parse(readFileSync(resolve(root, "node_modules", name, "package.json"), "utf8")).version;
const VENDOR = {
	fp: `vendor/flatpickr-${pkgVer("flatpickr")}`,
	anime: `vendor/anime-${pkgVer("animejs")}`,
	font: `vendor/jakarta-${pkgVer("@fontsource/plus-jakarta-sans")}`,
	// Stiker KD Chat "Hapus latar": model pemotong orang (MediaPipe Selfie Segmentation, Apache-2.0) + wasm ±6 MB,
	// diunduh browser HANYA saat tombolnya diklik. Tidak ada foto yang dikirim ke server mana pun.
	selfie: `vendor/selfie-${pkgVer("@mediapipe/selfie_segmentation")}`,
};
const wantRefs = [`${VENDOR.fp}/flatpickr.min.css`, `${VENDOR.fp}/dark.css`, `${VENDOR.fp}/flatpickr.min.js`, `${VENDOR.anime}/anime.min.js`, `${VENDOR.font}/font.css`];
const cdnRef = out.match(/<(?:link|script)\b[^>]*(?:href|src)="https?:\/\/(?:cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com|unpkg\.com|fonts\.googleapis\.com|fonts\.gstatic\.com)[^"]*"/);
const missing = wantRefs.filter((r) => !out.includes(`"${r}"`));
if (cdnRef || missing.length) {
	console.error(`ERROR: Index.html harus memuat aset dari server panel (${missing.join(", ") || "-"}), bukan CDN: ${cdnRef ? cdnRef[0] : "-"}`);
	process.exit(1);
}
mkdirSync(resolve(outDir, VENDOR.fp), { recursive: true });
copyFileSync(resolve(root, "node_modules/flatpickr/dist/flatpickr.min.css"), resolve(outDir, VENDOR.fp, "flatpickr.min.css"));
copyFileSync(resolve(root, "node_modules/flatpickr/dist/themes/dark.css"), resolve(outDir, VENDOR.fp, "dark.css"));
copyFileSync(resolve(root, "node_modules/flatpickr/dist/flatpickr.min.js"), resolve(outDir, VENDOR.fp, "flatpickr.min.js"));
{
	if (!out.includes("__SELFIE_DIR__")) { console.error("ERROR: Chat.html harus memuat model Hapus latar dari __SELFIE_DIR__ (server panel)."); process.exit(1); }
	out = out.replace(/__SELFIE_DIR__/g, VENDOR.selfie);
	const src = resolve(root, "node_modules/@mediapipe/selfie_segmentation");
	mkdirSync(resolve(outDir, VENDOR.selfie), { recursive: true });
	for (const f of readdirSync(src)) if (/^selfie_segmentation(\.js|\.binarypb|\.tflite|_solution_(simd_)?wasm_bin\.(js|wasm|data))$/.test(f)) copyFileSync(resolve(src, f), resolve(outDir, VENDOR.selfie, f));
}
mkdirSync(resolve(outDir, VENDOR.anime), { recursive: true });
copyFileSync(resolve(root, "node_modules/animejs/lib/anime.min.js"), resolve(outDir, VENDOR.anime, "anime.min.js"));
{
	// Bobot 300-800 seperti tautan Google Fonts lama; hanya woff2 (fallback woff dibuang), file per subset dimuat browser bila perlu.
	const fsDir = resolve(root, "node_modules/@fontsource/plus-jakarta-sans");
	mkdirSync(resolve(outDir, VENDOR.font, "files"), { recursive: true });
	let css = "";
	for (const w of [300, 400, 500, 600, 700, 800]) css += readFileSync(resolve(fsDir, `${w}.css`), "utf8").replace(/,\s*url\([^)]*\.woff\) format\('woff'\)/g, "") + "\n";
	for (const f of css.match(/[\w-]+\.woff2/g) ?? []) copyFileSync(resolve(fsDir, "files", f), resolve(outDir, VENDOR.font, "files", f));
	writeFileSync(resolve(outDir, VENDOR.font, "font.css"), css, "utf8");
}
// Cache aset statis (dulu: validasi ulang tiap kunjungan). Logo/ikon jarang berubah -> 1 hari; skrip bot Live Chat selalu segar.
writeFileSync(
	resolve(outDir, "_headers"),
	[
		// Header keamanan semua halaman/aset: panel tidak boleh dimuat di dalam frame situs lain (clickjacking), tipe file tidak
		// ditebak browser, alamat panel tidak bocor ke situs lain lewat Referer, HTTPS dipaksa, kamera/lokasi/pembayaran mati
		// (mikrofon hanya untuk pesan suara KD Chat).
		"/*",
		"  X-Frame-Options: DENY",
		"  Content-Security-Policy: frame-ancestors 'none'; base-uri 'self'; object-src 'none'; form-action 'self'",
		"  X-Content-Type-Options: nosniff",
		"  Referrer-Policy: strict-origin-when-cross-origin",
		"  Strict-Transport-Security: max-age=31536000",
		"  Permissions-Policy: camera=(), geolocation=(), payment=(), usb=(), microphone=(self)",
		"/vendor/*", "  Cache-Control: public, max-age=2592000, immutable", "/*.svg", "  Cache-Control: public, max-age=86400", "/logo.png", "  Cache-Control: public, max-age=86400", "/favicon.png", "  Cache-Control: public, max-age=86400", "/app-*.png", "  Cache-Control: public, max-age=86400", "/sw.js", "  Cache-Control: no-cache", "/version.json", "  Cache-Control: no-store", "/daylivechat-autobot.js", "  Cache-Control: no-cache", "/backup-tools.js", "  Cache-Control: no-cache", "/kd-agent.mjs", "  Cache-Control: no-cache", "  Content-Disposition: attachment; filename=kd-agent.mjs", "/kd-agent.cmd", "  Cache-Control: no-cache", "  Content-Disposition: attachment; filename=kd-agent.cmd", "/kd-agent-version.json", "  Cache-Control: no-store", ""].join("\n"),
	"utf8",
);
// Bot Live Chat untuk BOOKMARKLET (tanpa Tampermonkey, tanpa file di laptop): kode yang sama dengan userscript,
// dilengkapi shim GM_getValue/GM_setValue berbasis localStorage & penjaga agar tidak dimuat dua kali.
{
	const shim = `if(typeof window.GM_getValue==="undefined"){window.GM_getValue=function(k,d){try{var v=localStorage.getItem("gm_"+k);return v===null?d:v}catch(e){return d}};window.GM_setValue=function(k,v){try{localStorage.setItem("gm_"+k,v)}catch(e){}};}`;
	const body = readFileSync(resolve(root, "userscripts", "daylivechat-autobot.user.js"), "utf8");
	// Dimuat lagi (bookmark diklik ulang) -> cukup buka/tutup panel kecil bot, jangan jalankan dua bot.
	const wrapped = `(function(){var f=document.getElementById("dgb-fab");if(window.__dgbLoaded||f){if(f)f.click();return;}window.__dgbLoaded=1;\n${shim}\n${body}\n})();`;
	writeFileSync(resolve(outDir, "daylivechat-autobot.js"), wrapped, "utf8");
}
// Alat kunci & uji backup (Admin > Backup): kode yang sama persis dengan server/runner, dimuat hanya saat dipakai.
buildSync({ entryPoints: [resolve(root, "src/browser/backup-tools.ts")], outfile: resolve(outDir, "backup-tools.js"), bundle: true, minify: true, format: "iife", globalName: "KDBackup", target: "es2022" });
// AGEN LAPTOP (Jalur Kedua Auto Prediksi lewat laptop kantor, runner/laptop-agent.ts): dibundel MANDIRI untuk Node (tanpa npm install;
// @libsql di-stub karena agen tak menyentuh database) dan disajikan dari server panel sendiri. Sidik jari agen dihitung dari isi
// bundel -> perubahan UI saja tidak memaksa agen memperbarui diri; perubahan logika Auto Prediksi langsung ikut ke laptop.
{
	const wr = readFileSync(resolve(root, "wrangler.jsonc"), "utf8");
	const panelUrl = (wr.match(/"PUBLIC_URL"\s*:\s*"([^"]+)"/) || [])[1] || "";
	if (!/^https:\/\//.test(panelUrl)) {
		console.error("ERROR: vars.PUBLIC_URL (https://...) tidak ditemukan di wrangler.jsonc (dipakai agen laptop).");
		process.exit(1);
	}
	const res = buildSync({
		entryPoints: [resolve(root, "runner/laptop-agent.ts")],
		bundle: true,
		platform: "node",
		format: "esm",
		target: "node18",
		write: false,
		alias: { "@libsql/client/web": resolve(root, "runner/libsql-stub.mjs") },
		external: ["cloudflare:sockets"],
		define: { __KD_PANEL_URL__: JSON.stringify(panelUrl) },
		logLevel: "error",
	});
	const code = res.outputFiles[0].text;
	if (code.includes("cloudflare:sockets")) {
		console.error("ERROR: bundel agen laptop menarik cloudflare:sockets (tidak ada di Node). Periksa impor runner/laptop-agent.ts.");
		process.exit(1);
	}
	const agentBuild = createHash("sha256").update(code).digest("hex").slice(0, 12);
	writeFileSync(resolve(outDir, "kd-agent.mjs"), `globalThis.__KD_AGENT_BUILD__ = ${JSON.stringify(agentBuild)};\n${code}`, "utf8");
	writeFileSync(resolve(outDir, "kd-agent-version.json"), JSON.stringify({ v: agentBuild }), "utf8");
	// Peluncur Windows: cek Node, perbarui agen dari panel (gagal unduh = pakai versi lama), jalankan, hidup lagi bila berhenti.
	// kd-agent.cmd versi 2: klik dua kali = popup kunci (kosong = kunci lama) lalu agen jalan TERSEMBUNYI (--bg); jendela menutup
	// sendiri setelah tersambung. Bagian :loop (dijalankan tersembunyi) yang memperbarui agen & memulai ulang bila berhenti.
	const dl = [
		"if exist kd-agent.new.mjs (",
		"  node --check kd-agent.new.mjs >nul 2>nul",
		"  if errorlevel 1 del /q kd-agent.new.mjs",
		")",
		"if exist kd-agent.new.mjs move /y kd-agent.new.mjs kd-agent.mjs >nul",
		"if exist kd-agent.mjs goto %NEXT%",
		`curl -fsS --max-time 90 -o kd-agent.new.mjs "${panelUrl}/kd-agent.mjs" 2>nul`,
		"if exist kd-agent.new.mjs (",
		"  node --check kd-agent.new.mjs >nul 2>nul",
		"  if errorlevel 1 del /q kd-agent.new.mjs",
		")",
		"if not exist kd-agent.new.mjs " + `curl -fsS --max-time 90 --doh-url https://1.1.1.1/dns-query -o kd-agent.new.mjs "${panelUrl}/kd-agent.mjs" 2>nul`,
		"if exist kd-agent.new.mjs (",
		"  node --check kd-agent.new.mjs >nul 2>nul",
		"  if errorlevel 1 del /q kd-agent.new.mjs",
		")",
		"if exist kd-agent.new.mjs move /y kd-agent.new.mjs kd-agent.mjs >nul",
	];
	const cmd = [
		"@echo off",
		"setlocal",
		"title KD Agen Laptop",
		'cd /d "%~dp0"',
		"set KD_AGENT_CMD=2",
		'set "KD_AGENT_CMD_PATH=%~f0"',
		"where node >nul 2>nul",
		"if errorlevel 1 (",
		'  if /i "%~1"=="--bg" exit /b 1',
		"  echo Node.js belum terpasang. Unduh versi LTS di https://nodejs.org lalu pasang, kemudian jalankan file ini lagi.",
		"  pause",
		"  exit /b 1",
		")",
		'if /i "%~1"=="--bg" goto loop',
		":setup",
		"set NEXT=runsetup",
		...dl,
		"if not exist kd-agent.mjs (",
		"  echo.",
		"  echo Laptop tidak bisa mengunduh agen otomatis ^(internet kantor memblokir alamat panel^).",
		"  echo Buka panel di Chrome: Auto Prediksi ^> Jalur Kedua ^> klik 'Unduh kd-agent.mjs',",
		"  echo lalu simpan file itu di folder ini:  %~dp0",
		"  echo Setelah file ada, tekan sembarang tombol.",
		"  pause >nul",
		"  goto setup",
		")",
		":runsetup",
		"node kd-agent.mjs --setup %*",
		"exit /b %errorlevel%",
		":loop",
		"set NEXT=runbg",
		...dl,
		"if not exist kd-agent.mjs (",
		"  ping -n 61 127.0.0.1 >nul",
		"  goto loop",
		")",
		":runbg",
		"node kd-agent.mjs --bg",
		"if errorlevel 3 goto loop",
		"if errorlevel 2 exit /b 2",
		"rem jeda 10 dtk (ping, bukan timeout: tetap jalan di jendela tersembunyi)",
		"ping -n 11 127.0.0.1 >nul",
		"goto loop",
		"",
	].join("\r\n");
	writeFileSync(resolve(outDir, "kd-agent.cmd"), cmd, "utf8");
	console.log("OK -> public/kd-agent.mjs (" + code.length + " bytes, versi " + agentBuild + ")");
}
// Sidik jari versi: panel yang terbuka membandingkan miliknya dengan /version.json (file statis, tidak memakai kuota Worker) lalu memuat
// ulang sendiri bila beda. Dihitung dari ISI halaman: deploy yang hanya mengubah server tidak memaksa refresh (logika server langsung berlaku).
if (!out.includes('content="__KD_BUILD__"')) {
	console.error('ERROR: <meta name="kd-build" content="__KD_BUILD__"> hilang dari Index.html (dipakai update otomatis).');
	process.exit(1);
}
const build = createHash("sha256").update(out).digest("hex").slice(0, 12);
out = out.replace('content="__KD_BUILD__"', `content="${build}"`);
writeFileSync(resolve(outDir, "version.json"), JSON.stringify({ v: build }), "utf8");
writeFileSync(resolve(outDir, "index.html"), out, "utf8");
console.log("OK -> public/index.html (" + out.length + " bytes)");
