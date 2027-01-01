import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Sidebar pernah kedip tiap refresh: syncSidebarAfterLogin() menampilkan SEMUA menu (dipanggil ulang 120/500 ms)
// lalu Tutup Menu / Akses Menu menyembunyikannya lagi. Jalankan fungsi aslinya dengan DOM tiruan.
const src = readFileSync(new URL("../ui-src/Scripts.html", import.meta.url), "utf8");
const body = (name: string) => {
	const i = src.indexOf(`function ${name}(`);
	return src.slice(i, src.indexOf("\n    }\n", i) + 7);
};

describe("sidebar tidak kedip saat refresh", () => {
	it("syncSidebarAfterLogin berakhir dengan hak akses diterapkan, bukan semua menu tampil", () => {
		const el = (kids: unknown[] = []) => ({ hidden: false, style: { setProperty() {} }, querySelectorAll: () => kids });
		const result = el(), prediction = el(), utama = el([result, prediction]);
		const nav = { querySelector: (q: string) => (q.includes("utama") ? utama : el()) };
		const document = { querySelector: () => nav, getElementById: () => el() };
		const applyMenuAccess = () => { prediction.hidden = true; }; // "prediction" ditutup admin
		prediction.hidden = true;
		new Function("document", "currentProfile", "applyMenuAccess", `${body("syncSidebarAfterLogin")}; syncSidebarAfterLogin();`)(document, { role: "OPERATOR" }, applyMenuAccess);
		expect([result.hidden, prediction.hidden]).toEqual([false, true]);
	});
	it("status Tutup Menu dipasang sebelum sidebar digambar pertama kali", () => {
		const f = body("applyAuthenticatedSession");
		expect(f.indexOf("setClosedMenusState(")).toBeGreaterThan(0);
		expect(f.indexOf("setClosedMenusState(")).toBeLessThan(f.indexOf("applyProfileUI()"));
	});
});
