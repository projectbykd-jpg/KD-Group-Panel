import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { OIDC_JOBS, resetOidcCache, verifyGithubOidc } from "../src/lib/gh-oidc";
import { fakeEnv } from "./helpers/fake-env";

// Kunci RSA buatan tes berperan sebagai kunci GitHub; fetch JWKS diganti tiruan yang mengembalikan kunci publiknya.
let priv: CryptoKey, pubJwk: JsonWebKey, other: CryptoKey;
const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
async function sign(claims: Record<string, unknown>, key = priv, kid = "k1"): Promise<string> {
	const h = enc({ alg: "RS256", kid, typ: "JWT" }), p = enc(claims);
	const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(h + "." + p));
	return h + "." + p + "." + Buffer.from(sig).toString("base64url");
}
const now = () => Math.floor(Date.now() / 1000);
const good = (over: Record<string, unknown> = {}) => ({
	iss: "https://token.actions.githubusercontent.com",
	aud: "kd-agent-panel",
	repository: "projectbykd-jpg/KD-Group-Panel",
	ref: "refs/heads/main",
	workflow_ref: "projectbykd-jpg/KD-Group-Panel/.github/workflows/autoinput-proxy.yml@refs/heads/main",
	event_name: "workflow_dispatch",
	iat: now() - 5,
	nbf: now() - 5,
	exp: now() + 300,
	...over,
});
let calls = 0;
const jwksFetch = (async () => {
	calls++;
	return new Response(JSON.stringify({ keys: [{ ...pubJwk, kid: "k1", alg: "RS256", use: "sig" }] }));
}) as unknown as typeof fetch;

beforeAll(async () => {
	const gen = () => crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]) as Promise<CryptoKeyPair>;
	const a = await gen();
	priv = a.privateKey;
	pubJwk = (await crypto.subtle.exportKey("jwk", a.publicKey)) as JsonWebKey;
	other = (await gen()).privateKey;
});
beforeEach(() => {
	resetOidcCache();
	calls = 0;
});

describe("OIDC GitHub Actions untuk job yang membawa PHPSESSID + proxy", () => {
	const env = () => fakeEnv().env;

	it("semua job rahasia wajib OIDC; job biasa tidak", async () => {
		expect(Object.keys(OIDC_JOBS).sort()).toEqual(["aiproxy_done", "aiproxy_next", "totoproxy_done", "totoproxy_next", "totoproxy_users"]);
		expect(await verifyGithubOidc(env(), "", "autopost", jwksFetch)).toBe("");
		expect(await verifyGithubOidc(env(), "", "aiproxy_next", jwksFetch)).toMatch(/tidak ada/);
	});

	it("token asli dari workflow yang benar di branch main -> lolos; kunci publik disimpan (1 unduhan)", async () => {
		const e = env();
		expect(await verifyGithubOidc(e, await sign(good()), "aiproxy_next", jwksFetch)).toBe("");
		expect(await verifyGithubOidc(e, await sign(good()), "aiproxy_done", jwksFetch)).toBe("");
		const toto = await sign(good({ workflow_ref: "projectbykd-jpg/KD-Group-Panel/.github/workflows/totomacau-proxy.yml@refs/heads/main", event_name: "schedule" }));
		expect(await verifyGithubOidc(e, toto, "totoproxy_next", jwksFetch)).toBe("");
		expect(calls).toBe(1);
	});

	it("menolak: tanda tangan palsu, repo/fork lain, branch lain, workflow lain, pull request, audience salah, kedaluwarsa", async () => {
		const e = env();
		const cases: [string, string][] = [
			[await sign(good(), other), "tanda tangan"],
			[await sign(good({ repository: "penyerang/KD-Group-Panel", workflow_ref: "penyerang/KD-Group-Panel/.github/workflows/autoinput-proxy.yml@refs/heads/main" })), "bukan dari repo panel"],
			[await sign(good({ ref: "refs/heads/claude/x", workflow_ref: "projectbykd-jpg/KD-Group-Panel/.github/workflows/autoinput-proxy.yml@refs/heads/claude/x" })), "branch main"],
			[await sign(good({ workflow_ref: "projectbykd-jpg/KD-Group-Panel/.github/workflows/check.yml@refs/heads/main" })), "bukan dari workflow"],
			[await sign(good({ event_name: "pull_request" })), "pemicu"],
			[await sign(good({ aud: "https://github.com/projectbykd-jpg" })), "audience"],
			[await sign(good({ exp: now() - 120 })), "kedaluwarsa"],
			[await sign(good(), priv, "kunci-asing"), "tidak dikenal"],
			["a.b.c", "rusak"],
		];
		for (const [jwt, why] of cases) expect(await verifyGithubOidc(e, jwt, "aiproxy_next", jwksFetch), why).toMatch(new RegExp(why));
		// token sah untuk Auto Prediksi tidak bisa dipakai menarik data Toto Macau
		expect(await verifyGithubOidc(e, await sign(good()), "totoproxy_next", jwksFetch)).toMatch(/totomacau-proxy.yml/);
	});

	it("/__cron menolak job rahasia yang hanya membawa CRON_KEY (kunci bocor saja tidak cukup)", async () => {
		const worker = (await import("../src/index")).default as unknown as { fetch: (r: Request, e: Env, c: unknown) => Promise<Response> };
		const e = { ...env(), CRON_KEY: "kunci-cron-uji-panjang-sekali-123456" } as unknown as Env;
		const res = await worker.fetch(new Request("https://panel.test/__cron?key=kunci-cron-uji-panjang-sekali-123456&job=aiproxy_next&user=Rudi"), e, { waitUntil: () => {}, passThroughOnException: () => {} });
		expect(res.status).toBe(403);
		expect(JSON.stringify(await res.json())).not.toMatch(/phpsessid|pass/i);
	});
});

describe("runner & workflow memakai OIDC", () => {
	it("kedua runner proxy mengirim x-gh-oidc; workflow-nya punya id-token: write; workflow lain tanpa izin tulis berlebih", async () => {
		const { readFileSync, readdirSync } = await import("node:fs");
		const { join } = await import("node:path");
		for (const f of ["autoinput-proxy.ts", "totomacau-proxy.ts"]) {
			const s = readFileSync(join(process.cwd(), "runner", f), "utf8");
			expect(s, f).toMatch(/"x-gh-oidc": await oidcToken\(\)/);
			expect(s, f).toMatch(/audience", "kd-agent-panel"/);
			expect(s, f).toMatch(/::add-mask::/);
		}
		const dir = join(process.cwd(), "..", ".github", "workflows");
		for (const f of readdirSync(dir).filter((x) => x.endsWith(".yml"))) {
			const y = readFileSync(join(dir, f), "utf8");
			expect(y, f + ": wajib blok permissions").toMatch(/^permissions:/m);
			expect(y, f + ": tanpa izin tulis kode").not.toMatch(/contents: write/);
			expect(/id-token: write/.test(y), f).toBe(Object.values(OIDC_JOBS).includes(f));
		}
	});
});
