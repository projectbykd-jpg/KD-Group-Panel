import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

const turso = vi.hoisted(() => ({ current: null as null | { d1: unknown; raw: import("node:sqlite").DatabaseSync } }));
vi.mock("../src/lib/turso", () => ({ getTurso: () => turso.current!.d1, tursoGeneration: () => 0 }));

import { checkLogin } from "../src/api/auth";
import { getPhotos, photoIcon, photoPrune, photoRequest, removePhoto, resetPhotoFlag, setMyPhoto } from "../src/api/photo";
import { KB_FAQ, selectKnowledge } from "../src/lib/assistant-kb";
import { hashPassword } from "../src/lib/crypto";
import { resetSysCache } from "../src/lib/settings";
import { fakeEnv, fakeTurso } from "./helpers/fake-env";

type Any = Record<string, any>; // eslint-disable-line
const b64 = (a: number[], pad = 50) => btoa(String.fromCharCode(...a, ...new Array(pad).fill(7)));
const JPG = "data:image/jpeg;base64," + b64([0xff, 0xd8, 0xff, 0xe0]);
const WEBP = "data:image/webp;base64," + b64([...new TextEncoder().encode("RIFF"), 1, 2, 3, 4, ...new TextEncoder().encode("WEBP")]);

describe("foto profil", () => {
	let ctx: ReturnType<typeof fakeEnv>, pokes: string[];
	const tok: Record<string, string> = {}, id: Record<string, number> = {};
	const get = (url: string) => photoRequest(new Request("https://panel.test" + url), ctx.env);
	beforeEach(async () => {
		ctx = fakeEnv(); turso.current = fakeTurso(); resetPhotoFlag(); resetSysCache(); pokes = [];
		Object.assign(ctx.env as unknown as Any, { HUB: { idFromName: (x: string) => x, get: () => ({ fetch: async (_: string, i: { body: string }) => { pokes.push(JSON.parse(i.body).t); return Response.json({ sent: 1 }); } }) } });
		for (const [u, r] of [["Boss", "ADMIN"], ["Ani", "OPERATOR"], ["Budi", "BOT"]] as const) {
			ctx.db.prepare(`INSERT INTO users (username, username_lc, password_hash, role, status) VALUES (?, ?, ?, ?, 'AKTIF')`).run(u, u.toLowerCase(), await hashPassword("pw-123"), r);
			id[u] = Number((ctx.db.prepare(`SELECT id FROM users WHERE username = ?`).get(u) as { id: number }).id);
			tok[u] = ((await checkLogin(ctx.env, u, "pw-123", "")) as { sessionToken: string }).sessionToken;
		}
	});

	it("pasang, tampil ke akun lain, ganti = alamat lama mati, semua panel diberi tahu", async () => {
		const a = (await setMyPhoto(ctx.env, tok.Ani, JPG)) as Any;
		expect(a).toMatchObject({ success: true });
		expect(await getPhotos(ctx.env, tok.Budi)).toMatchObject({ me: id.Budi, can: true, photos: [{ id: id.Ani, name: "Ani", url: a.url }] });
		const r = await get(a.url);
		expect([r.status, r.headers.get("content-type"), r.headers.get("x-content-type-options")]).toEqual([200, "image/jpeg", "nosniff"]);
		expect([...new Uint8Array(await r.arrayBuffer())].slice(0, 3)).toEqual([0xff, 0xd8, 0xff]);
		const b = (await setMyPhoto(ctx.env, tok.Ani, WEBP)) as Any;
		expect((await get(a.url)).status).toBe(404);
		expect((await get(b.url)).headers.get("content-type")).toBe("image/webp");
		expect(await photoIcon(ctx.env, id.Ani)).toBe(b.url);
		expect(pokes).toEqual(["av", "av"]);
	});

	it("menolak selain JPEG/WebP kecil, termasuk SVG/HTML yang menyamar", async () => {
		for (const bad of [null, 5, "", "x", "data:image/svg+xml;base64," + btoa("<svg onload=alert(1)>"), "data:image/jpeg;base64," + btoa("<html><script>"), "data:image/jpeg;base64,", JPG + "\n", "data:image/jpeg;base64," + b64([0xff, 0xd8, 0xff], 999).slice(0, 1332).repeat(130), "https://jahat.com/a.jpg"])
			expect(await setMyPhoto(ctx.env, tok.Ani, bad), String(bad).slice(0, 40)).toMatchObject({ success: false });
		expect(pokes).toHaveLength(0);
		for (const u of ["/chat/av", "/chat/av?v=1", "/chat/av?v=" + "0".repeat(32)]) expect((await get(u)).status).toBe(404);
		await expect(setMyPhoto(ctx.env, "dg_palsu", JPG)).rejects.toThrow(/Sesi/);
		await expect(getPhotos(ctx.env, "dg_palsu")).rejects.toThrow(/Sesi/);
	});

	it("hanya pemilik atau admin yang bisa menghapus; sakelar admin; akun terhapus dibersihkan", async () => {
		await setMyPhoto(ctx.env, tok.Ani, JPG); await setMyPhoto(ctx.env, tok.Budi, JPG);
		expect(await removePhoto(ctx.env, tok.Budi, id.Ani)).toMatchObject({ success: false });
		expect(await removePhoto(ctx.env, tok.Boss, id.Ani)).toMatchObject({ success: true });
		expect(((await getPhotos(ctx.env, tok.Ani)) as Any).photos.map((p: Any) => p.name)).toEqual(["Budi"]);
		expect(await removePhoto(ctx.env, tok.Budi, 0)).toMatchObject({ success: true });
		ctx.db.prepare(`INSERT OR REPLACE INTO settings (key, value) VALUES ('sys_photo_enabled', '0')`).run(); resetSysCache();
		expect(await setMyPhoto(ctx.env, tok.Ani, JPG)).toMatchObject({ success: false });
		expect(await getPhotos(ctx.env, tok.Ani)).toMatchObject({ can: false });
		expect(await setMyPhoto(ctx.env, tok.Boss, JPG)).toMatchObject({ success: true });
		turso.current!.raw.prepare(`INSERT INTO user_photo VALUES (9999, 'x', 'image/jpeg', '', 0)`).run();
		await photoPrune(ctx.env);
		expect(turso.current!.raw.prepare(`SELECT uid FROM user_photo`).all().map((r) => (r as Any).uid)).toEqual([id.Boss]);
	});
});

describe("suara & asisten", () => {
	it("suara bawaan ada di daftar dan notifikasi OS disenyapkan hanya bila panel berbunyi", () => {
		const snd = String(readFileSync("ui-src/Sound.html", "utf8")), sw = String(readFileSync("ui-src/sw.js", "utf8"));
		expect(snd).toMatch(/tiga: \['Tiga Nada/);
		expect(snd.match(/\|\| 'tiga'/g)!.length).toBeGreaterThanOrEqual(3);
		expect(sw).toContain("silent: r[1]");
	});
	it.each([["cara ganti foto profil gimana", "foto-profil"], ["bisa custom suara notif ga", "suara-notifikasi"], ["mau suara iphone", "suara-notifikasi"]])("%s", (q, f) => expect(selectKnowledge(q)).toContain(KB_FAQ.find((x) => x.id === f)!.a));
});
