// Membaca satu database SQLite (D1 / Turso) per halaman untuk cadangan. Dipakai Worker (D1) dan runner (Turso).
import { b64, type Block, type Cell } from "./backup-crypt";

export type Query = (sql: string, args?: (string | number)[]) => Promise<Record<string, unknown>[]>;
/** Isinya sengaja tidak dicadangkan: token login aktif & penghitung salah password (struktur tabelnya tetap ikut). */
export const SKIP_ROWS = new Set(["sessions", "login_throttle"]);
const q = (n: string) => '"' + n.replace(/"/g, '""') + '"';

export type SchemaItem = { type: string; name: string; sql: string };
export async function readSchema(query: Query): Promise<SchemaItem[]> {
	const rows = await query(`SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL AND type IN ('table','index','trigger','view') ORDER BY CASE type WHEN 'table' THEN 0 ELSE 1 END, name`);
	const own = (n: unknown) => !/^(sqlite_|_cf_|d1_|libsql_|_litestream)/i.test(String(n));
	return rows.filter((r) => own(r.name) && own(r.tbl_name)).map((r) => ({ type: String(r.type), name: String(r.name), sql: String(r.sql) }));
}
export const tablesOf = (items: SchemaItem[]) => items.filter((i) => i.type === "table" && !SKIP_ROWS.has(i.name) && !/^\s*CREATE\s+VIRTUAL/i.test(i.sql));

function cell(v: unknown): Cell {
	if (v === null || v === undefined) return null;
	if (typeof v === "bigint") return v >= BigInt(Number.MIN_SAFE_INTEGER) && v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : { $i: String(v) };
	if (typeof v === "number" || typeof v === "string") return v;
	if (typeof v === "boolean") return v ? 1 : 0;
	if (v instanceof ArrayBuffer) return { $b: b64(new Uint8Array(v)) };
	if (ArrayBuffer.isView(v)) return { $b: b64(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)) };
	if (Array.isArray(v)) return { $b: b64(Uint8Array.from(v as number[])) }; // BLOB dari D1
	throw new Error("Jenis data tidak dikenal.");
}

/** Satu halaman tabel. `after` = penanda halaman sebelumnya ("" = awal); next "" = tabel selesai. */
export async function readPage(query: Query, db: string, t: SchemaItem, after: string, limit: number): Promise<{ block: Block & { kind: "rows" }; next: string }> {
	const noRowid = /WITHOUT\s+ROWID\s*(,|$)/i.test(t.sql.trim());
	const rows = noRowid
		? await query(`SELECT * FROM ${q(t.name)} LIMIT ? OFFSET ?`, [limit, Number(after) || 0])
		: await query(`SELECT rowid AS "_kd_rid", * FROM ${q(t.name)}${after ? " WHERE rowid > ?" : ""} ORDER BY rowid LIMIT ?`, after ? [Number(after), limit] : [limit]);
	const cols = rows.length ? Object.keys(rows[0]).filter((c) => c !== "_kd_rid") : [];
	const next = rows.length < limit ? "" : noRowid ? String((Number(after) || 0) + limit) : String(rows[rows.length - 1]._kd_rid);
	return { block: { kind: "rows", db, table: t.name, cols, rows: rows.map((r) => cols.map((c) => cell(r[c]))) }, next };
}

// ---- SQL pemulihan ----
function literal(v: Cell): string {
	if (v === null) return "NULL";
	if (typeof v === "number") return Number.isFinite(v) ? String(v) : "NULL";
	const hex = (b: Uint8Array) => "X'" + [...b].map((x) => x.toString(16).padStart(2, "0")).join("") + "'";
	if (typeof v === "string") return v.includes("\u0000") ? `CAST(${hex(new TextEncoder().encode(v))} AS TEXT)` : "'" + v.replace(/'/g, "''") + "'";
	return "$i" in v ? (/^-?\d+$/.test(v.$i) ? v.$i : "NULL") : hex(Uint8Array.from(atob(v.$b), (c) => c.charCodeAt(0)));
}
/** Tabel dulu, lalu isi; index/trigger/view dikembalikan di `after` untuk dijalankan paling akhir. */
export function toSql(b: Block): { now: string[]; after: string[] } {
	if (b.kind === "schema") return { now: b.items.filter((i) => i.type === "table").map((i) => i.sql + ";"), after: b.items.filter((i) => i.type !== "table").map((i) => i.sql + ";") };
	if (b.kind === "rows") return { now: b.rows.map((r) => `INSERT INTO ${q(b.table)} (${b.cols.map(q).join(",")}) VALUES (${r.map(literal).join(",")});`), after: [] };
	return { now: [], after: [] };
}
