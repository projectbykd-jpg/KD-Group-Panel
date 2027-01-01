// Pemulihan di komputer: npx tsx scripts/backup-restore.mts <file.kdbak> <kunci.json> <folder-hasil>
// Menulis satu file .sqlite + satu .sql per database. TIDAK menyentuh database produksi.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openBackup } from "../src/lib/backup-crypt";
import { toSql } from "../src/lib/backup-dump";

const [file, keyFile, out] = process.argv.slice(2);
if (!out) { console.error("Pakai: npx tsx scripts/backup-restore.mts <file.kdbak> <kunci.json> <folder-hasil>"); process.exit(1); }
const sql: Record<string, { now: string[]; after: string[] }> = {};
const r = await openBackup(readFileSync(file), JSON.parse(readFileSync(keyFile, "utf8")).jwk, (b) => {
	if (b.kind === "end") return;
	const t = (sql[b.db] ??= { now: [], after: [] }), s = toSql(b);
	t.now.push(...s.now); t.after.push(...s.after);
});
mkdirSync(out, { recursive: true });
for (const [db, s] of Object.entries(sql)) {
	const all = [...s.now, ...s.after];
	writeFileSync(join(out, db + ".sql"), all.join("\n") + "\n", { mode: 0o600 });
	const d = new DatabaseSync(join(out, db + ".sqlite"));
	d.exec("PRAGMA foreign_keys = OFF; BEGIN"); for (const x of all) d.exec(x); d.exec("COMMIT"); d.close();
}
console.log(`Utuh. Backup ${r.header.at} WIB, ${Object.values(r.counts).reduce((a, b) => a + b, 0)} baris.${r.missing.length ? " Tidak ikut: " + r.missing.join(", ") : ""}`);
