import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const turso = vi.hoisted(() => ({ current: null as null | { d1: unknown; raw: import("node:sqlite").DatabaseSync } }));
vi.mock("../src/lib/turso", () => ({ getTurso: () => turso.current!.d1, tursoGeneration: () => 0 }));

import { checkLogin, logout } from "../src/api/auth";
import { adminSendBroadcast, resetBroadcastFlag } from "../src/api/broadcast";
import { chatOpenDm, chatSend, resetChatFlag } from "../src/api/chat";
import { KB_FAQ, selectKnowledge } from "../src/lib/assistant-kb";
import { hashPassword } from "../src/lib/crypto";
import { resetSysCache } from "../src/lib/settings";
import { b64u, deliverPush, encryptPush, pushHostOk, pushInfo, pushSubscribe, pushTest, pushUnsubscribe, resetPushFlag, unb64u } from "../src/lib/webpush";
import { fakeEnv, fakeTurso } from "./helpers/fake-env";

type Any = Record<string, any>; // eslint-disable-line
const EC = { name: "ECDH", namedCurve: "P-256" };
/** Sisi browser: buka kiriman terenkripsi seperti yang dilakukan Chrome/Firefox. */
async function open(body: Uint8Array, priv: CryptoKey, pub: Uint8Array, auth: Uint8Array): Promise<string> {
	const hk = async (salt: Uint8Array, ikm: Uint8Array, info: Uint8Array, len: number) => new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource }, await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"]), len * 8));
	const t = (s: string) => new TextEncoder().encode(s), salt = body.slice(0, 16), srv = body.slice(21, 86);
	const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: await crypto.subtle.importKey("raw", srv, EC, false, []) } as never, priv, 256));
	const ikm = await hk(auth, shared, new Uint8Array([...t("WebPush: info\0"), ...pub, ...srv]), 32);
	const key = await crypto.subtle.importKey("raw", await hk(salt, ikm, t("Content-Encoding: aes128gcm\0"), 16) as BufferSource, "AES-GCM", false, ["decrypt"]);
	const out = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: (await hk(salt, ikm, t("Content-Encoding: nonce\0"), 12)) as BufferSource }, key, body.slice(86)));
	expect(out.at(-1)).toBe(2);
	return new TextDecoder().decode(out.slice(0, -1));
}
async function browser(name: string) {
	const pair = (await crypto.subtle.generateKey(EC, true, ["deriveBits"])) as CryptoKeyPair, pub = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer), auth = crypto.getRandomValues(new Uint8Array(16));
	return { endpoint: "https://fcm.googleapis.com/fcm/send/" + name, sub: { endpoint: "https://fcm.googleapis.com/fcm/send/" + name, keys: { p256dh: b64u(pub), auth: b64u(auth) } }, read: async (b: Uint8Array) => JSON.parse(await open(b, pair.privateKey, pub, auth)) as Any };
}

describe("enkripsi", () => {
	it("sama persis dengan contoh resmi RFC 8291", async () => {
		const pub = unb64u("BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8");
		const jwk = { kty: "EC", crv: "P-256", x: b64u(pub.slice(1, 33)), y: b64u(pub.slice(33)), d: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw" };
		const pair = { privateKey: await crypto.subtle.importKey("jwk", jwk, EC, true, ["deriveBits"]), publicKey: await crypto.subtle.importKey("raw", pub, EC, true, []) } as CryptoKeyPair;
		const out = await encryptPush({ endpoint: "", p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4", auth: "BTBZMqHH6r4Tts7J_aSIgg" }, "When I grow up, I want to be a watermelon", { salt: unb64u("DGv6ra1nlYgDCS1FRnbzlw"), pair });
		expect(b64u(out)).toBe("DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN");
	});
	it("hanya alamat layanan push resmi (server tidak bisa disuruh menghubungi alamat lain)", () => {
		for (const u of ["https://fcm.googleapis.com/fcm/send/x", "https://updates.push.services.mozilla.com/wpush/v2/x", "https://web.push.apple.com/x", "https://wns2-sg2p.notify.windows.com/w/?token=x"]) expect(pushHostOk(u), u).toBe(true);
		for (const u of ["http://fcm.googleapis.com/x", "https://fcm.googleapis.com.jahat.com/x", "https://jahat.com/fcm.googleapis.com", "https://a@fcm.googleapis.com/x", "https://fcm.googleapis.com:8443/x", "https://127.0.0.1/x", "https://notify.windows.com.evil.io/", "bukan-url", ""]) expect(pushHostOk(u), u).toBe(false);
	});
});

describe("alur notifikasi", () => {
	let ctx: ReturnType<typeof fakeEnv>, sent: { url: string; body: Uint8Array; h: Headers }[], status: Record<string, number>, jobs: Promise<unknown>[];
	const tok: Record<string, string> = {}, id: Record<string, number> = {};
	const bg = (p: Promise<unknown>) => void jobs.push(p);
	const login = async (u: string) => ((await checkLogin(ctx.env, u, "pw-123", "")) as { sessionToken: string }).sessionToken;
	const setSys = (k: string, v: number) => { ctx.db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)`).run(k, String(v)); resetSysCache(); };
	let n = 0;
	const say = async (who: string, to: string, text: string) => { const c = ((await chatOpenDm(ctx.env, tok[who], id[to])) as Any).id; expect(((await chatSend(ctx.env, tok[who], c, { text, cid: "push-uji-" + ++n }, bg)) as Any).success).toBe(true); await Promise.all(jobs.splice(0)); return c as number; };

	beforeEach(async () => {
		ctx = fakeEnv(); turso.current = fakeTurso(); resetChatFlag(); resetBroadcastFlag(); resetPushFlag(); resetSysCache(); sent = []; status = {}; jobs = [];
		Object.assign(ctx.env as unknown as Any, { PUBLIC_URL: "https://panel.test", HUB: { idFromName: (x: string) => x, get: () => ({ fetch: async (u: string, i: { body: string }) => u.endsWith("/webpush") ? Response.json(await deliverPush(JSON.parse(i.body))) : Response.json({ sent: 1 }) }) } });
		vi.stubGlobal("fetch", async (url: string, i: RequestInit) => { sent.push({ url, body: i.body as Uint8Array, h: new Headers(i.headers) }); return new Response("", { status: status[url] ?? 201 }); });
		for (const [u, r] of [["Boss", "ADMIN"], ["Ani", "OPERATOR"], ["Budi", "BOT"]] as const) {
			ctx.db.prepare(`INSERT INTO users (username, username_lc, password_hash, role, status) VALUES (?, ?, ?, ?, 'AKTIF')`).run(u, u.toLowerCase(), await hashPassword("pw-123"), r);
			id[u] = Number((ctx.db.prepare(`SELECT id FROM users WHERE username = ?`).get(u) as { id: number }).id); tok[u] = await login(u);
		}
	});

	it("chat: sampai ke semua perangkat penerima, bukan pengirim; isi hanya bisa dibuka browser penerima; VAPID sah", async () => {
		const pc = await browser("pc"), hp = await browser("hp"), own = await browser("ani");
		for (const [t, b] of [[tok.Budi, pc], [tok.Budi, hp], [tok.Ani, own]] as const) expect(await pushSubscribe(ctx.env, t, b.sub)).toMatchObject({ success: true });
		const c = await say("Ani", "Budi", "halo\n budi");
		expect(sent.map((x) => x.url).sort()).toEqual([hp.endpoint, pc.endpoint]);
		const m = sent.find((x) => x.url === pc.endpoint)!;
		expect(await pc.read(m.body)).toMatchObject({ title: "Ani", body: "halo budi", tag: "c" + c, open: "c" + c });
		expect(new TextDecoder("latin1").decode(m.body)).not.toContain("budi");
		const [, jwt, k] = /^vapid t=([^,]+), k=(.+)$/.exec(m.h.get("authorization")!)!, [h, p, sig] = jwt.split(".");
		expect(k).toBe(((await pushInfo(ctx.env, tok.Budi)) as Any).key);
		const claim = JSON.parse(new TextDecoder().decode(unb64u(p)));
		expect(claim).toMatchObject({ aud: "https://fcm.googleapis.com", sub: "https://panel.test" });
		expect(claim.exp - Date.now() / 1000).toBeLessThan(86400);
		const key = await crypto.subtle.importKey("raw", unb64u(k), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
		expect(await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, unb64u(sig), new TextEncoder().encode(h + "." + p))).toBe(true);
	});

	it("berhenti setelah logout, sesi dicabut, akun nonaktif, atau dimatikan; login akun lain memindahkan langganan", async () => {
		const pc = await browser("pc");
		await pushSubscribe(ctx.env, tok.Budi, pc.sub);
		await logout(ctx.env, tok.Budi);
		await say("Ani", "Budi", "1");
		expect(sent).toHaveLength(0);
		tok.Budi = await login("Budi");
		await pushSubscribe(ctx.env, tok.Budi, pc.sub);
		await say("Ani", "Budi", "2");
		expect(sent).toHaveLength(1);
		await pushSubscribe(ctx.env, tok.Boss, pc.sub); // komputer yang sama dipakai akun lain
		await say("Ani", "Budi", "3");
		expect(sent).toHaveLength(1);
		await pushUnsubscribe(ctx.env, tok.Ani, pc.endpoint); // bukan miliknya: tidak berpengaruh
		await say("Ani", "Boss", "4");
		expect(sent).toHaveLength(2);
		setSys("sys_push_enabled", 0);
		await say("Ani", "Boss", "5");
		expect(sent).toHaveLength(2);
		expect(await pushInfo(ctx.env, tok.Ani)).toEqual({ success: true, enabled: false });
	});

	it("isi bisa disembunyikan admin; alamat mati dibuang; layanan push rusak tidak menggagalkan pesan", async () => {
		const pc = await browser("pc"), hp = await browser("hp");
		await pushSubscribe(ctx.env, tok.Budi, pc.sub); await pushSubscribe(ctx.env, tok.Budi, hp.sub);
		setSys("sys_push_show_text", 0);
		status[hp.endpoint] = 410; status[pc.endpoint] = 500;
		await say("Ani", "Budi", "rahasia");
		expect(JSON.stringify(await pc.read(sent.find((x) => x.url === pc.endpoint)!.body))).not.toContain("rahasia");
		expect(turso.current!.raw.prepare(`SELECT endpoint FROM push_sub`).all().map((r) => (r as Any).endpoint)).toEqual([pc.endpoint]);
	});

	it("broadcast ke semua akun kecuali pengirim; tes hanya ke perangkat sendiri; data palsu ditolak; maks 10 perangkat", async () => {
		const a = await browser("a"), b = await browser("b"), c = await browser("c");
		await pushSubscribe(ctx.env, tok.Ani, a.sub); await pushSubscribe(ctx.env, tok.Budi, b.sub); await pushSubscribe(ctx.env, tok.Boss, c.sub);
		await adminSendBroadcast(ctx.env, tok.Boss, "Situs maintenance", true, bg); await Promise.all(jobs.splice(0));
		expect(sent.map((x) => x.url).sort()).toEqual([a.endpoint, b.endpoint]);
		expect(await a.read(sent.find((x) => x.url === a.endpoint)!.body)).toMatchObject({ title: "📢 Broadcast PENTING", open: "bc" });
		sent = [];
		expect(await pushTest(ctx.env, tok.Ani, b.endpoint)).toMatchObject({ success: false });
		expect(await pushTest(ctx.env, tok.Ani, a.endpoint)).toMatchObject({ success: true });
		expect(sent).toHaveLength(1);
		for (const bad of [null, { endpoint: "https://jahat.com/x", keys: a.sub.keys }, { endpoint: a.endpoint, keys: { p256dh: "x", auth: "y" } }]) expect(await pushSubscribe(ctx.env, tok.Ani, bad)).toMatchObject({ success: false });
		await expect(pushSubscribe(ctx.env, "dg_palsu", a.sub)).rejects.toThrow(/Sesi/);
		for (let i = 0; i < 12; i++) await pushSubscribe(ctx.env, tok.Ani, (await browser("x" + i)).sub);
		expect(turso.current!.raw.prepare(`SELECT COUNT(*) AS n FROM push_sub WHERE uid = ?`).get(id.Ani)).toMatchObject({ n: 10 });
	});
});

describe("sisi browser & asisten", () => {
	it("service worker tidak menyimpan/menahan halaman (update otomatis tetap jalan) dan izin tidak diminta sendiri", () => {
		const sw = String(readFileSync("ui-src/sw.js", "utf8")), ui = String(readFileSync("ui-src/Notif.html", "utf8"));
		expect(sw).not.toMatch(/addEventListener\('fetch'|caches\./);
		expect(ui.match(/requestPermission/g)).toHaveLength(1);
		expect(ui.slice(ui.indexOf("login: function"))).not.toContain("turnOn");
	});
	it.each([["bisa notif di luar chrome seperti apk ga", "notifikasi-perangkat"], ["kenapa notif tidak muncul di windows", "notifikasi-tidak-muncul"], ["ada apk panel ga", "pasang-aplikasi"]])("%s", (q, f) => expect(selectKnowledge(q)).toContain(KB_FAQ.find((x) => x.id === f)!.a));
});
