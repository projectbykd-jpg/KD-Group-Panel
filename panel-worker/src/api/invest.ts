// Port endpoint publik Invest.gs (investGetConfig / investSaveConfig / investTestSession /
// investStartScan / investContinueScan / investResetScan / investGetStatus / investGetWarnings).
import { ghToken, investTurboRepo } from "../lib/integrations";
import { requireSession } from "./auth";
import { logActivity } from "../lib/activity";
import { tsNow } from "../lib/time";
import {
	INVEST_PASARAN,
	InvestSessionExpired,
	InvestBlocked,
	INVEST_BLOCKED_SERVER_HINT,
	investConfigForClient,
	investFetch,
	investGetState,
	investGetWarningsList,
	investLoadConfig,
	investSaveConfig as investSaveConfigDb,
	investSetState,
	investWarningCount,
} from "../lib/invest";
import { investAgentTestRequest, investAgentTestResult, investUsesAgent } from "../lib/invest-scan";
import { getProxy } from "../lib/auto-input";
import { agentStatus } from "./auto-input";

/** Info Jalur Invest untuk menu: viaAgent dicentang? Jalur Kedua akun = Laptop kantor? agen online? */
async function investJalur(env: Env, user: string, viaAgent: boolean) {
	const px = await getProxy(env, user).catch(() => null);
	const agentMode = px?.via === "agent";
	const ag = agentMode ? await agentStatus(env, user).catch(() => null) : null;
	return { viaAgent, agentMode, active: viaAgent && agentMode, online: !!ag?.online, hasKey: !!ag?.hasKey, ip: ag?.ip ?? "" };
}

async function investUser(env: Env, token: string): Promise<string> {
	const s = await requireSession(env, token, { ignoreMaintenance: true, menu: "invest" });
	return s.username;
}

export async function investGetConfig(env: Env, token: string) {
	const user = await investUser(env, token);
	// Tiga query Turso ini tidak saling bergantung -> jalan barengan. Turso
	// diakses lewat HTTP, jadi tiap round-trip berurutan menambah jeda nyata.
	const [cfg, state, warningCount] = await Promise.all([
		investLoadConfig(env, user),
		investGetState(env, user),
		investWarningCount(env, user),
	]);
	return {
		success: true,
		config: investConfigForClient(cfg),
		jalur: await investJalur(env, user, cfg.VIA_AGENT),
		state,
		warningCount,
	};
}

export async function investSaveConfig(env: Env, token: string, data: Record<string, unknown>) {
	const user = await investUser(env, token);
	const cfg = await investSaveConfigDb(env, user, data ?? {});
	try {
		await logActivity(
			env,
			user,
			"INVEST SIMPAN SETTING",
			`BASE_URL: ${cfg.BASE_URL} | jalur: ${cfg.VIA_AGENT ? "laptop kantor" : "server panel"} | PHPSESSID ${cfg.PHPSESSID ? "terisi (" + cfg.PHPSESSID.length + " char)" : "kosong"}` +
				` | limit 2D/3D/4D: ${cfg.LIMIT_2D}/${cfg.LIMIT_3D}/${cfg.LIMIT_4D}`,
			"BERHASIL",
			"",
		);
	} catch {
		/* abaikan */
	}
	return { success: true, config: investConfigForClient(cfg), jalur: await investJalur(env, user, cfg.VIA_AGENT) };
}

export async function investTestSession(env: Env, token: string) {
	const user = await investUser(env, token);
	const cfg0 = await investLoadConfig(env, user);
	if (await investUsesAgent(env, user, cfg0)) {
		// Lewat agen laptop kantor: server TIDAK menyentuh admin (sesi terikat IP). Agen mengambil permintaan ini saat poll berikutnya.
		if (!cfg0.PHPSESSID && !cfg0.COOKIE_EXTRA) return { success: false, message: "PHPSESSID kosong — isi & simpan dulu di menu INVEST." };
		const nonce = await investAgentTestRequest(env, user);
		const until = Date.now() + 28_000;
		while (Date.now() < until) {
			await new Promise((r) => setTimeout(r, 2000));
			const res = await investAgentTestResult(env, user, nonce);
			if (res) return { success: res.ok, message: (res.ok ? "Lewat laptop kantor: " : "Lewat laptop kantor — ") + res.message };
		}
		return { success: false, message: "Agen laptop kantor belum menjawab dalam 28 detik — pastikan agen ONLINE (menu Auto Prediksi › Jalur Kedua › Cek agen), lalu coba lagi." };
	}
	try {
		const html = await investFetch(await investLoadConfig(env, user), "agentoverview.php");
		return { success: true, message: `Session valid (${html.length} bytes diterima).` };
	} catch (e) {
		const expired = e instanceof InvestSessionExpired;
		if (e instanceof InvestBlocked) return { success: false, message: `${e.message} ${INVEST_BLOCKED_SERVER_HINT}` };
		return {
			success: false,
			message: expired
				? "Session sudah tidak valid / expired. Ambil PHPSESSID baru dari browser lalu simpan."
				: e instanceof Error
					? e.message
					: String(e),
		};
	}
}

// Repo tempat workflow invest-turbo.yml hidup -- sama seperti news-turbo.yml,
// jalan sebagai plain fetch (bukan Playwright), jadi cukup di repo panel ini
// sendiri (Day-Group-Panel), tidak perlu daygroup-scraper.
const GH_HEADERS = (ghToken: string) => ({
	Authorization: `Bearer ${ghToken}`,
	Accept: "application/vnd.github+json",
	"User-Agent": "daygroup-panel",
	"X-GitHub-Api-Version": "2022-11-28",
});

/**
 * Pemicu workflow GitHub Actions "invest-turbo.yml" -- alternatif dari cron
 * Cloudflare (`* * * * *`) & live-polling ctx.waitUntil yang sudah ada.
 * TIDAK menggantikan keduanya (tetap jalan sbg jaring pengaman kalau tombol
 * GitHub gagal/GH_TOKEN belum di-set) -- workflow-nya sendiri cuma nge-loop
 * manggil endpoint /__cron?job=investuser yang PAKAI lock per-user yang SAMA
 * (env.SESS) dgn investPumpUser Cloudflare, jadi tidak pernah race walau
 * jalan bersamaan. Gagal memicu = non-fatal (dicatat, tidak bikin
 * investStartScan/investContinueScan gagal -- scan tetap jalan pelan-pelan
 * lewat cron/live-poll seperti sebelum fitur ini ada).
 */
async function dispatchInvestTurbo(env: Env, user: string): Promise<void> {
	if (!ghToken(env)) return; // belum dikonfigurasi -> diam-diam andalkan cron/live-poll
	try {
		const resp = await fetch(`https://api.github.com/repos/${investTurboRepo(env)}/actions/workflows/invest-turbo.yml/dispatches`, {
			method: "POST",
			headers: GH_HEADERS(ghToken(env)),
			body: JSON.stringify({ ref: "main", inputs: { user } }),
		});
		if (resp.status !== 204) {
			console.error("dispatchInvestTurbo gagal:", resp.status, await resp.text());
		}
	} catch (e) {
		console.error("dispatchInvestTurbo error:", e instanceof Error ? e.message : e);
	}
}

export async function investStartScan(env: Env, token: string) {
	const user = await investUser(env, token);
	const cfg = await investLoadConfig(env, user);
	if (!cfg.PHPSESSID && !cfg.COOKIE_EXTRA) {
		return { success: false, message: "PHPSESSID belum diisi. Simpan dulu sesinya." };
	}
	const cur = await investGetState(env, user);
	if (cur.state === "running") {
		return { success: false, message: "Scan kamu sedang berjalan. Tunggu selesai atau klik RESET." };
	}
	const state = await investSetState(env, user, {
		state: "running",
		cursor: 0,
		total: INVEST_PASARAN.length,
		startedAt: tsNow(),
		finishedAt: "",
		warningCount: 0,
		message: "Scan dijadwalkan…",
	});
	const viaAgent = await investUsesAgent(env, user, cfg);
	if (!viaAgent) await dispatchInvestTurbo(env, user); // lewat agen: runner GitHub/Worker tidak menyentuh admin
	try {
		await logActivity(
			env,
			user,
			"INVEST SCAN MULAI",
			`Scan invest dijadwalkan (${INVEST_PASARAN.length} pasaran).`,
			"INFO",
			"",
		);
	} catch {
		/* abaikan */
	}
	return { success: true, message: viaAgent ? "Scan dijadwalkan — dikerjakan agen laptop kantor (IP kantor)." : "Scan dijadwalkan — worker akan memprosesnya di latar belakang.", state };
}

export async function investContinueScan(env: Env, token: string) {
	const user = await investUser(env, token);
	const cur = await investGetState(env, user);
	if (cur.state === "running") return { success: false, message: "Scan kamu sedang berjalan." };
	const state = await investSetState(env, user, { state: "running", message: "Melanjutkan scan…" });
	const viaAgent = await investUsesAgent(env, user);
	if (!viaAgent) await dispatchInvestTurbo(env, user);
	try {
		await logActivity(
			env,
			user,
			"INVEST SCAN LANJUT",
			cur.cursor != null ? `Lanjut dari pasaran ${cur.cursor}` : "Lanjut scan",
			"INFO",
			"",
		);
	} catch {
		/* abaikan */
	}
	return { success: true, message: viaAgent ? "Scan dilanjutkan — dikerjakan agen laptop kantor." : "Scan dilanjutkan — worker akan memprosesnya di latar belakang.", state };
}

export async function investResetScan(env: Env, token: string) {
	const user = await investUser(env, token);
	await investSetState(env, user, {
		state: "idle",
		cursor: 0,
		message: "Scan di-reset. Hasil lama tetap ada sampai scan berikutnya.",
	});
	try {
		await logActivity(env, user, "INVEST SCAN RESET", "Scan invest di-reset", "INFO", "");
	} catch {
		/* abaikan */
	}
	return { success: true, message: "Scan di-reset." };
}

export async function investGetStatus(env: Env, token: string) {
	const user = await investUser(env, token);
	// Endpoint ini di-poll tiap beberapa detik selama scan jalan -> dua query
	// Turso-nya dibuat barengan, bukan berurutan.
	const [st, warningCount] = await Promise.all([investGetState(env, user), investWarningCount(env, user)]);
	return { ...st, success: true, warningCount };
}

export async function investGetWarnings(env: Env, token: string) {
	const user = await investUser(env, token);
	const [users, state] = await Promise.all([investGetWarningsList(env, user), investGetState(env, user)]);
	return { success: true, users, state, warningCount: users.length };
}
