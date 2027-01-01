// Port getLivePanelData / getCurrentUserProfile dari V6Core.gs.
import { publicProfile, requireSession } from "./auth";
import { getActivitySummary, getDashboardData, normalizeDashOptions } from "../lib/dash";
import { adminListActiveSessions } from "./admin";
import { isMenuClosed } from "../lib/menus";

export async function getCurrentUserProfile(env: Env, token: string) {
	const session = await requireSession(env, token);
	return publicProfile(session.profile, String(token ?? ""), session.maintenance);
}

// Tab yang dibuka sebelum fitur update otomatis ada tidak mengirim versinya (`v`) dan tidak bisa memuat ulang sendiri. Satu-satunya layar
// kunci yang dikenal kode lama adalah overlay maintenance -> dipakai untuk memaksa mereka menekan F5. ADMIN tidak pernah melihat overlay itu.
const OLD_TAB_MESSAGE = "BUKAN MAINTENANCE: halaman ini masih versi lama. Tekan F5 (di HP: muat ulang halaman) sekali untuk memakai versi terbaru. Tidak perlu login lagi.";

export async function getLivePanelData(
	env: Env,
	token: string,
	opts: { activity?: unknown; sessions?: boolean; v?: unknown },
) {
	let session;
	try {
		session = await requireSession(env, token, { ignoreMaintenance: true });
	} catch (e) {
		return { success: false, message: e instanceof Error ? e.message : String(e) };
	}
	opts = opts ?? {};

	const out: {
		success: true;
		ts: number;
		maintenance: typeof session.maintenance;
		menus: unknown;
		activity?: unknown;
		summary?: { stats: unknown; role: string };
		sessions?: unknown;
		errors: Record<string, string>;
	} = {
		success: true,
		ts: Date.now(),
		maintenance: !opts.v && !session.maintenance.enabled && session.profile.role !== "ADMIN" ? { ...session.maintenance, enabled: true, message: OLD_TAB_MESSAGE } : session.maintenance,
		// Akses Menu terbaru akun ini (null = semua) -> sidebar user ikut berubah tanpa login ulang saat admin mengubahnya.
		menus: session.profile.role === "ADMIN" ? null : session.profile.menus,
		errors: {},
	};

	if (opts.activity && isMenuClosed(session.maintenance.closedMenus, "activity")) {
		out.errors.activity = "Menu Aktivitas sedang ditutup oleh admin." + (session.maintenance.closedMessage ? " " + session.maintenance.closedMessage : "");
	} else if (opts.activity) {
		try {
			// Auto-refresh: jangan hitung ulang filterOptions (5 full-scan D1).
			const o = normalizeDashOptions(opts.activity);
			o.facets = (opts.activity as { facets?: unknown })?.facets === true;
			out.activity = await getDashboardData(env, session.profile, o);
		} catch (e) {
			out.errors.activity = e instanceof Error ? e.message : String(e);
		}
	}

	if (out.activity && (out.activity as { stats?: unknown }).stats) {
		const a = out.activity as { stats: unknown; role?: string };
		out.summary = { stats: a.stats, role: a.role ?? "" };
	} else {
		try {
			const head = await getActivitySummary(env, session.profile);
			out.summary = { stats: head.stats, role: head.role };
		} catch (e) {
			out.errors.summary = e instanceof Error ? e.message : String(e);
		}
	}

	if (opts.sessions) {
		try {
			out.sessions = await adminListActiveSessions(env, token);
		} catch (e) {
			out.errors.sessions = e instanceof Error ? e.message : String(e);
		}
	}

	return out;
}
