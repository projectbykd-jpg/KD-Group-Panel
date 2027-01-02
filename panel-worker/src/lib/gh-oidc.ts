// Bukti identitas runner GitHub Actions (OIDC) untuk job /__cron yang membawa RAHASIA website.
//
// MASALAH LAMA: job aiproxy_next / totoproxy_next menyerahkan PHPSESSID admin website + user/sandi proxy kepada SIAPA SAJA
// yang memegang CRON_KEY. Padahal CRON_KEY juga tertulis di URL cron-job.org, riwayat browser, tangkapan layar, dsb.
// Satu kebocoran CRON_KEY = orang luar bisa menarik cookie admin semua website + proxy-nya.
//
// SEKARANG job itu juga wajib membawa token OIDC yang DITANDATANGANI GitHub (header x-gh-oidc). Token itu hanya bisa dibuat
// oleh workflow yang BENAR-BENAR jalan di repo panel, di branch main, dari file workflow yang tepat -- tidak bisa dipalsukan
// dari komputer lain, fork, atau pull request. Tanda tangan dicek dengan kunci publik resmi GitHub (JWKS).
// Tidak perlu secret baru: GitHub menerbitkannya otomatis untuk workflow yang punya `permissions: id-token: write`.
import { autoInputProxyRepo, loadIntegrations } from "./integrations";

export const OIDC_AUDIENCE = "kd-agent-panel";
const ISSUER = "https://token.actions.githubusercontent.com";
const JWKS_URL = ISSUER + "/.well-known/jwks";
const JWKS_TTL = 3600_000;

/** Job /__cron yang wajib OIDC -> file workflow yang boleh memanggilnya. */
export const OIDC_JOBS: Record<string, string> = {
	aiproxy_next: "autoinput-proxy.yml",
	aiproxy_done: "autoinput-proxy.yml",
	totoproxy_users: "totomacau-proxy.yml",
	totoproxy_next: "totomacau-proxy.yml",
	totoproxy_done: "totomacau-proxy.yml",
};

type Jwk = JsonWebKey & { kid?: string };
let jwks: { at: number; keys: Jwk[] } | null = null;
export function resetOidcCache(): void {
	jwks = null;
}

async function keysFor(kid: string, fetchFn: typeof fetch): Promise<Jwk | null> {
	const find = () => jwks?.keys.find((k) => k.kid === kid) ?? null;
	if (jwks && Date.now() - jwks.at < JWKS_TTL && find()) return find();
	// kid tak dikenal -> GitHub mungkin baru merotasi kunci: ambil ulang (paling sering sekali per menit).
	if (jwks && !find() && Date.now() - jwks.at < 60_000) return null;
	const r = await fetchFn(JWKS_URL, { headers: { accept: "application/json" } });
	if (!r.ok) throw new Error("JWKS GitHub HTTP " + r.status);
	const j = (await r.json()) as { keys?: Jwk[] };
	jwks = { at: Date.now(), keys: Array.isArray(j.keys) ? j.keys : [] };
	return find();
}

const b64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));
const json64 = (s: string) => JSON.parse(new TextDecoder().decode(b64u(s))) as Record<string, unknown>;

/** "" = token sah untuk job ini; selain itu alasan penolakan (aman ditampilkan: tidak memuat isi token). */
export async function verifyGithubOidc(env: Env, jwt: string, job: string, fetchFn: typeof fetch = fetch): Promise<string> {
	const file = OIDC_JOBS[job];
	if (!file) return "";
	const parts = String(jwt || "").split(".");
	if (parts.length !== 3) return "token OIDC GitHub tidak ada (workflow perlu permissions id-token: write)";
	let head: Record<string, unknown>, claims: Record<string, unknown>;
	try {
		head = json64(parts[0]);
		claims = json64(parts[1]);
	} catch {
		return "token OIDC rusak";
	}
	if (head.alg !== "RS256" || typeof head.kid !== "string") return "algoritma token OIDC tidak diterima";
	let jwk: Jwk | null;
	try {
		jwk = await keysFor(head.kid, fetchFn);
	} catch (e) {
		return "kunci publik GitHub tidak terbaca: " + (e instanceof Error ? e.message : String(e));
	}
	if (!jwk) return "kunci token OIDC tidak dikenal GitHub";
	const key = await crypto.subtle.importKey("jwk", { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
	const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64u(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
	if (!ok) return "tanda tangan token OIDC tidak sah";
	const now = Math.floor(Date.now() / 1000);
	if (claims.iss !== ISSUER) return "penerbit token OIDC salah";
	const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
	if (!aud.includes(OIDC_AUDIENCE)) return "audience token OIDC salah";
	if (!(Number(claims.exp) > now - 30) || Number(claims.nbf ?? claims.iat ?? 0) > now + 60) return "token OIDC kedaluwarsa";
	await loadIntegrations(env);
	const repo = autoInputProxyRepo(env).toLowerCase();
	if (String(claims.repository ?? "").toLowerCase() !== repo) return "token OIDC bukan dari repo panel";
	if (claims.ref !== "refs/heads/main") return "token OIDC bukan dari branch main";
	const wf = String(claims.workflow_ref ?? "").toLowerCase();
	if (wf !== `${repo}/.github/workflows/${file}@refs/heads/main`) return "token OIDC bukan dari workflow " + file;
	if (!["workflow_dispatch", "schedule"].includes(String(claims.event_name))) return "pemicu workflow tidak diizinkan";
	return "";
}
