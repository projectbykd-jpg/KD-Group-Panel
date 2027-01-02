import { beforeEach, describe, expect, it } from "vitest";
import { chromeMajorFromUa, latestPanelChromeVer } from "../src/lib/sec-guard";
import { adminUserAgent, adminUserAgentFor } from "../src/lib/auto-input";
import { resetSysCache, saveSys } from "../src/lib/settings";
import { fakeEnv } from "./helpers/fake-env";

const UA159 = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36";

describe("User-Agent admin: ikuti versi Chrome browser otomatis", () => {
	let ctx: ReturnType<typeof fakeEnv>;
	beforeEach(() => {
		ctx = fakeEnv();
		resetSysCache();
	});

	it("chromeMajorFromUa membaca versi mayor, menolak yang janggal", () => {
		expect(chromeMajorFromUa(UA159)).toBe(159);
		expect(chromeMajorFromUa("Mozilla/5.0 ... Chrome/128.0 Safari/537.36")).toBe(128);
		expect(chromeMajorFromUa("Mozilla/5.0 (iPhone) Safari/604.1")).toBe(0); // bukan Chrome
		expect(chromeMajorFromUa("Chrome/20.0")).toBe(0); // terlalu lama -> tolak
	});

	const seedBind = async (username: string, ua: string) => {
		// pastikan tabel ada lalu tulis satu baris sesi login panel
		await latestPanelChromeVer(ctx.env, username); // memicu ensure()
		await ctx.env.DB.prepare(
			`INSERT INTO session_bind (token, username, dev_hash, ua_hash, ua, ip, country, asn, as_org, created_at, seen_at)
			 VALUES (?, ?, 'd', 'h', ?, '', '', 0, '', ?, ?)`,
		).bind("tok-" + username, username, ua, Date.now(), Date.now()).run();
	};

	it("auto OFF (bawaan) -> pakai angka sys_admin_chrome_ver, abaikan versi browser", async () => {
		await saveSys(ctx.env, { sys_admin_chrome_ver: 140 });
		await seedBind("Op", UA159);
		expect(await adminUserAgentFor(ctx.env, "Op")).toBe(adminUserAgent(140));
	});

	it("auto ON -> pakai versi Chrome dari sesi login panel user", async () => {
		await saveSys(ctx.env, { sys_admin_chrome_ver: 128, sys_admin_chrome_auto: 1 });
		await seedBind("Op", UA159);
		expect(await adminUserAgentFor(ctx.env, "Op")).toBe(adminUserAgent(159));
	});

	it("auto ON tapi versi tak terbaca (bukan Chrome / belum ada sesi) -> jatuh ke angka tetap", async () => {
		await saveSys(ctx.env, { sys_admin_chrome_ver: 133, sys_admin_chrome_auto: 1 });
		expect(await adminUserAgentFor(ctx.env, "NoSession")).toBe(adminUserAgent(133));
		await seedBind("Safari", "Mozilla/5.0 (iPhone) Safari/604.1");
		expect(await adminUserAgentFor(ctx.env, "Safari")).toBe(adminUserAgent(133));
	});
});
