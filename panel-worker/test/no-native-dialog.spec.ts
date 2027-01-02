import { readdirSync, readFileSync } from "node:fs";
import { expect, it } from "vitest";

// Perintah pemilik: tidak ada lagi kotak putih bawaan browser. Pakai kdAsk() (ui-src/Scripts.html).
// Pengecualian: skrip yang ditempel di situs LAIN (Motion/Mozart/DayLiveChat) -- kdAsk tidak ada di sana.
it("panel tidak memakai confirm()/prompt()/alert() bawaan browser", () => {
	const bad: string[] = [];
	for (const f of readdirSync("ui-src").filter((x) => x.endsWith(".html")))
		readFileSync("ui-src/" + f, "utf8").split("\n").forEach((l, i) => {
			if (/^\s*(\/\/|\/?\*)/.test(l)) return;
			if (/(^|[^.\w])(window\.)?confirm\(/.test(l) || /(^|[^.\w])(window\.)?prompt\((?!'Tanggal (MULAI|AKHIR))/.test(l) || (f !== "Scripts.html" && /(^|[^.\w])(window\.)?alert\(/.test(l))) bad.push(`${f}:${i + 1}`);
		});
	expect(bad).toEqual([]);
});
