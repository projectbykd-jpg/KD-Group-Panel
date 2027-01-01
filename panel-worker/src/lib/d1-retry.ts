// Percobaan ulang untuk galat SEMENTARA D1 pada query BACA (first/all/raw).
//
// Kenapa: D1 sesekali menjawab "Network connection lost", "D1 DB is overloaded", "storage operation exceeded timeout ...
// object to be reset". Galat itu hilang sendiri bila diulang beberapa ratus milidetik kemudian, tetapi tanpa ulang ia
// langsung jadi "server error" di layar operator -- dan hampir setiap permintaan API membaca D1 (sesi, user, pengaturan).
// Turso sudah punya ulang serupa (turso.ts withTransientRetry); D1 belum.
//
// Hanya BACA yang diulang. run()/batch()/exec() TIDAK: tulis yang putus di tengah jalan bisa sudah tereksekusi, mengulangnya
// berisiko ganda. Galat permanen (salah SQL, tabel tak ada, kuota harian) tidak cocok pola -> langsung dilempar seperti biasa.

const TRANSIENT_RE =
	/network connection lost|connection (?:was )?(?:reset|closed|lost)|d1 db (?:is )?overloaded|requests queued for too long|storage operation exceeded timeout|object to be reset|durable object (?:reset|storage)|internal error while starting|temporarily unavailable|please retry|timed? ?out/i;
const PERMANENT_RE = /quota|daily|limit exceeded|no such (?:table|column)|syntax error|constraint|readonly|too many sql variables/i;

export function isTransientD1Error(e: unknown): boolean {
	const msg = String(e instanceof Error ? e.message : e);
	return TRANSIENT_RE.test(msg) && !PERMANENT_RE.test(msg);
}

const DELAYS_MS = [120, 350];

async function retryRead<T>(fn: () => Promise<T>): Promise<T> {
	for (let i = 0; ; i++) {
		try {
			return await fn();
		} catch (e) {
			if (i >= DELAYS_MS.length || !isTransientD1Error(e)) throw e;
			await new Promise((r) => setTimeout(r, DELAYS_MS[i]));
		}
	}
}

class RetryStmt {
	constructor(readonly real: D1PreparedStatement) {}
	bind(...args: unknown[]): RetryStmt {
		return new RetryStmt(this.real.bind(...args));
	}
	first(...a: unknown[]) {
		return retryRead(() => (this.real.first as (...x: unknown[]) => Promise<unknown>)(...a));
	}
	all(...a: unknown[]) {
		return retryRead(() => (this.real.all as (...x: unknown[]) => Promise<unknown>)(...a));
	}
	raw(...a: unknown[]) {
		return retryRead(() => (this.real.raw as (...x: unknown[]) => Promise<unknown>)(...a));
	}
	run() {
		return this.real.run();
	}
}

const MARK = Symbol.for("kd.d1retry");

export function wrapD1(db: D1Database): D1Database {
	if (!db || (db as unknown as Record<symbol, unknown>)[MARK]) return db;
	const wrapped = {
		[MARK]: true,
		prepare: (sql: string) => new RetryStmt(db.prepare(sql)),
		batch: (stmts: unknown[]) => db.batch(stmts.map((s) => (s instanceof RetryStmt ? s.real : s)) as D1PreparedStatement[]),
		exec: (q: string) => db.exec(q),
		dump: () => (db as unknown as { dump(): Promise<ArrayBuffer> }).dump(),
		withSession: (...a: unknown[]) => (db as unknown as { withSession(...x: unknown[]): unknown }).withSession(...a),
	};
	return wrapped as unknown as D1Database;
}

/** env dengan DB yang membaca-ulang otomatis; binding lain tidak disentuh. */
export function withD1ReadRetry(env: Env): Env {
	if (!env || !env.DB) return env;
	const db = wrapD1(env.DB);
	if (db === env.DB) return env;
	return new Proxy(env, { get: (t, k, r) => (k === "DB" ? db : Reflect.get(t, k, r)) });
}
