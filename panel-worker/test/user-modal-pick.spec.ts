import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { KB_FAQ, selectKnowledge } from "../src/lib/assistant-kb";

const html: string = String(readFileSync("ui-src/Index.html", "utf8"));
const js: string = String(readFileSync("ui-src/Scripts.html", "utf8"));

describe("Modal user: website dipilih (bukan diketik) & Akses Menu rapi", () => {
	it("#editWebsite hanya input tersembunyi, pilihan lewat chip", () => {
		expect(html).toMatch(/<input type="hidden" id="editWebsite">/);
		expect(html).not.toMatch(/id="editWebsite" class=/);
		expect(html).toContain('id="editWebsitePick"');
		expect(js).toContain("function openUserSitePicker(");
		// nilai yang dikirim ke server tetap daftar koma dari #editWebsite (logika server tidak berubah)
		expect(js).toMatch(/websites:document\.getElementById\('editWebsite'\)\.value\.trim\(\)/);
	});
	it("kode website lama milik akun tidak hilang dari pilihan", () => {
		expect(js).toMatch(/userSitePicked\.forEach\(extra\)/);
	});
	it("Akses Menu punya penghitung & tombol per grup, terkunci untuk ADMIN/BOT", () => {
		expect(html).toContain('id="editMenusCount"');
		expect(js).toContain("data-gall");
		expect(js).toMatch(/#editMenuAccess \.up-gall/);
	});
	it.each([
		["website xo tidak muncul di pilihan edit user", "website-user-tidak-ada"],
		["kenapa tidak bisa ketik website di user", "website-user-tidak-ada"],
		["chip website belum terdaftar itu apa", "website-user-tidak-ada"],
	])("KB: %s", (q, id) => {
		expect(selectKnowledge(q)).toContain(KB_FAQ.find((f) => f.id === id)!.a);
	});
});

describe("Desain v2", () => {
	it("KB menjelaskan tampilan baru", () => {
		expect(selectKnowledge("tampilan panel berubah setelah update")).toContain(KB_FAQ.find((f) => f.id === "tampilan-panel-baru")!.a);
	});
	it("tidak memakai glow/backdrop-filter di lapisan desain v2", () => {
		const css = String(readFileSync("ui-src/Redesign.css", "utf8"));
		const v2 = css.slice(css.lastIndexOf("/*", css.indexOf("DESAIN v2"))).replace(/\/\*[\s\S]*?\*\//g, "");
		expect(v2).not.toMatch(/backdrop-filter|text-shadow|drop-shadow|box-shadow:\s*0 0 [1-9]/);
	});
});
