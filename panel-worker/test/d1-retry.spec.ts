import { describe, expect, it } from "vitest";
import { isTransientD1Error, withD1ReadRetry } from "../src/lib/d1-retry";
import { fakeEnv } from "./helpers/fake-env";

// D1 sesekali menjawab galat sementara ("Network connection lost", "D1 DB is overloaded"). Query BACA diulang otomatis;
// TULIS tidak pernah diulang (bisa sudah tereksekusi -> ganda); galat permanen langsung dilempar.

function flaky(real: ReturnType<typeof fakeEnv>["env"]["DB"], failMsg: string, failTimes: number) {
	let calls = 0;
	const counts = { read: 0, write: 0 };
	const db = {
		prepare: (sql: string) => {
			const st = real.prepare(sql);
			const wrap = (s: typeof st): unknown => ({
				bind: (...a: unknown[]) => wrap(s.bind(...a)),
				first: async (...a: unknown[]) => { counts.read++; if (calls++ < failTimes) throw new Error(failMsg); return (s.first as (...x: unknown[]) => Promise<unknown>)(...a); },
				all: async () => { counts.read++; if (calls++ < failTimes) throw new Error(failMsg); return s.all(); },
				raw: async () => { counts.read++; return []; },
				run: async () => { counts.write++; if (calls++ < failTimes) throw new Error(failMsg); return s.run(); },
			});
			return wrap(st);
		},
		batch: async (l: unknown[]) => real.batch(l as never),
		exec: async (q: string) => real.exec(q),
	};
	return { db: db as unknown as typeof real, counts };
}

describe("isTransientD1Error", () => {
	it("mengenali galat sementara, bukan galat permanen/kuota", () => {
		expect(isTransientD1Error(new Error("D1_ERROR: Network connection lost."))).toBe(true);
		expect(isTransientD1Error(new Error("D1_ERROR: D1 DB is overloaded. Requests queued for too long."))).toBe(true);
		expect(isTransientD1Error(new Error("D1 DB storage operation exceeded timeout which caused object to be reset."))).toBe(true);
		expect(isTransientD1Error(new Error("D1_ERROR: no such table: users"))).toBe(false);
		expect(isTransientD1Error(new Error("D1_ERROR: near \"SELEC\": syntax error"))).toBe(false);
		expect(isTransientD1Error(new Error("D1_ERROR: UNIQUE constraint failed: users.username"))).toBe(false);
		expect(isTransientD1Error(new Error("Exceeded daily quota limit"))).toBe(false);
	});
});

describe("withD1ReadRetry", () => {
	it("baca yang gagal sementara diulang sampai berhasil", async () => {
		const { env, db } = fakeEnv();
		db.prepare(`INSERT INTO users (username, username_lc, password_hash) VALUES ('A','a','x')`).run();
		const f = flaky(env.DB, "D1_ERROR: Network connection lost.", 2);
		const e2 = withD1ReadRetry({ ...env, DB: f.db } as never);
		const row = await e2.DB.prepare(`SELECT username FROM users WHERE username_lc = ?`).bind("a").first<{ username: string }>();
		expect(row?.username).toBe("A");
		expect(f.counts.read).toBe(3); // 2 gagal + 1 berhasil
	});

	it("menyerah setelah 3 percobaan dan melempar galat aslinya", async () => {
		const { env } = fakeEnv();
		const f = flaky(env.DB, "D1_ERROR: D1 DB is overloaded.", 99);
		const e2 = withD1ReadRetry({ ...env, DB: f.db } as never);
		await expect(e2.DB.prepare(`SELECT 1`).all()).rejects.toThrow(/overloaded/);
		expect(f.counts.read).toBe(3);
	});

	it("galat permanen TIDAK diulang", async () => {
		const { env } = fakeEnv();
		const f = flaky(env.DB, "D1_ERROR: no such table: nope", 99);
		const e2 = withD1ReadRetry({ ...env, DB: f.db } as never);
		await expect(e2.DB.prepare(`SELECT 1`).first()).rejects.toThrow(/no such table/);
		expect(f.counts.read).toBe(1);
	});

	it("TULIS (run) tidak pernah diulang walau galatnya sementara", async () => {
		const { env } = fakeEnv();
		const f = flaky(env.DB, "D1_ERROR: Network connection lost.", 99);
		const e2 = withD1ReadRetry({ ...env, DB: f.db } as never);
		await expect(e2.DB.prepare(`INSERT INTO settings (key, value) VALUES ('k','v')`).run()).rejects.toThrow(/connection lost/);
		expect(f.counts.write).toBe(1);
	});

	it("batch() menerima statement yang dibungkus dan menjalankannya", async () => {
		const { env, db } = fakeEnv();
		const e2 = withD1ReadRetry(env);
		await e2.DB.batch([
			e2.DB.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`).bind("a", "1"),
			e2.DB.prepare(`INSERT INTO settings (key, value) VALUES (?, ?)`).bind("b", "2"),
		]);
		expect((db.prepare(`SELECT COUNT(*) c FROM settings WHERE key IN ('a','b')`).get() as { c: number }).c).toBe(2);
	});

	it("binding lain tetap tersedia & dibungkus satu kali saja", () => {
		const { env } = fakeEnv();
		const e2 = withD1ReadRetry(env);
		expect(e2.SESS).toBe(env.SESS);
		expect(withD1ReadRetry(e2).DB).toBe(e2.DB);
	});
});
