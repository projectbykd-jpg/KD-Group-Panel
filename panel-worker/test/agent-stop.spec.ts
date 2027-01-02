import { beforeEach, describe, expect, it, vi } from "vitest";

const turso = vi.hoisted(() => ({ current: null as null | { d1: unknown; raw: import("node:sqlite").DatabaseSync } }));
vi.mock("../src/lib/turso", async (orig) => ({ ...(await orig<typeof import("../src/lib/turso")>()), getTurso: () => turso.current!.d1, tursoGeneration: () => 0 }));

import { readFileSync } from "node:fs";
import { agentLapNext, agentPoll, agentWhoami } from "../src/api/agent";
import { adminAgentStop, adminListAgents } from "../src/api/admin";
import { autoInputAgentKeyCreate, autoInputAgentStart, autoInputAgentStop, autoInputGetState, autoInputSaveProxy, autoInputTestProxy } from "../src/api/auto-input";
import { checkLogin } from "../src/api/auth";
import { resetAutoInputTablesFlag } from "../src/lib/auto-input";
import { hashPassword } from "../src/lib/crypto";
import { KB_FAQ, selectKnowledge } from "../src/lib/assistant-kb";
import { fakeD1, fakeEnv } from "./helpers/fake-env";

let env: Env;
let op: string;
let admin: string;

beforeEach(async () => {
	turso.current = fakeD1([]);
	resetAutoInputTablesFlag();
	const ctx = fakeEnv();
	env = ctx.env;
	for (const [name, role] of [["Op", "OPERATOR"], ["Boss", "ADMIN"]]) {
		ctx.db.prepare(`INSERT INTO users (username, username_lc, password_hash, role, status, websites) VALUES (?, ?, ?, ?, 'AKTIF', 'HUGO')`).run(name, name.toLowerCase(), await hashPassword("pw"), role);
	}
	op = ((await checkLogin(env, "Op", "pw", "")) as { sessionToken: string }).sessionToken;
	admin = ((await checkLogin(env, "Boss", "pw", "")) as { sessionToken: string }).sessionToken;
});
const newKey = async () => ((await autoInputAgentKeyCreate(env, op)) as { key: string }).key;

describe("Matikan agen laptop dari panel", () => {
	it("admin mematikan -> semua endpoint agen menolak dengan code 'stopped'; izinkan -> jalan lagi", async () => {
		const key = await newKey();
		expect((await agentPoll(env, key, "1.2.3.4", "v")).ok).toBe(true);
		const r = await adminAgentStop(env, admin, "Op", true);
		expect(r.success).toBe(true);
		for (const res of [await agentPoll(env, key, "1.2.3.4", "v"), await agentWhoami(env, key, "1.2.3.4", "v"), await agentLapNext(env, key, "1.2.3.4", "v")]) {
			expect(res).toMatchObject({ ok: false, code: "stopped" });
			expect(String((res as { message: string }).message)).toMatch(/DIMATIKAN dari panel oleh Boss/);
		}
		const list = (await adminListAgents(env, admin)) as { agents: { username: string; state: string; stopBy: string }[] };
		expect(list.agents.find((a) => a.username === "Op")).toMatchObject({ state: "DIMATIKAN", stopBy: "Boss" });
		const st = (await autoInputGetState(env, op)) as unknown as { agent: { stopAt: string; online: boolean } };
		expect(st.agent.stopAt).not.toBe("");
		expect(st.agent.online).toBe(false);
		await autoInputSaveProxy(env, op, { enabled: true, via: "agent", host: "", port: "", user: "", pass: "" });
		expect((await autoInputTestProxy(env, op)).message).toMatch(/DIMATIKAN/);
		expect((await adminAgentStop(env, admin, "Op", false)).success).toBe(true);
		expect((await agentPoll(env, key, "1.2.3.4", "v")).ok).toBe(true);
	});

	it("operator tidak bisa menghidupkan agen yang dimatikan admin; membuat kunci baru juga tidak", async () => {
		await newKey();
		await adminAgentStop(env, admin, "Op", true);
		const r = await autoInputAgentStart(env, op);
		expect(r.success).toBe(false);
		expect(r.message).toMatch(/dimatikan oleh admin Boss/);
		const k2 = await newKey();
		expect(await agentPoll(env, k2, "1.2.3.4", "v")).toMatchObject({ ok: false, code: "stopped" });
	});

	it("operator bisa mematikan & menghidupkan agennya sendiri", async () => {
		const key = await newKey();
		expect((await autoInputAgentStop(env, op)).success).toBe(true);
		expect(await agentPoll(env, key, "1.2.3.4", "v")).toMatchObject({ ok: false, code: "stopped" });
		const r = await autoInputAgentStart(env, op);
		expect(r.success).toBe(true);
		expect(r.message).toMatch(/kd-agent\.cmd/);
		expect((await agentPoll(env, key, "1.2.3.4", "v")).ok).toBe(true);
	});

	it("MATIKAN SEMUA (target kosong) mematikan semua agen; hanya admin", async () => {
		await newKey();
		expect((await adminAgentStop(env, admin, "", true)).changed).toBe(1);
		await expect(adminAgentStop(env, op, "", true)).rejects.toThrow();
		await expect(adminListAgents(env, op)).rejects.toThrow();
	});

	it("agen laptop menutup diri total (exit 2) saat menerima code stopped", () => {
		const src = String(readFileSync("runner/laptop-agent.ts", "utf8"));
		expect(src).toMatch(/j\.code === "stopped"\) stoppedKeys\.set/);
		expect(src).toMatch(/function agentStoppedExit[\s\S]{0,400}process\.exit\(2\)/);
		// kd-agent.cmd: kode 2 = berhenti (tidak kembali ke :loop)
		expect(String(readFileSync("scripts/build-ui.mjs", "utf8"))).toMatch(/"if errorlevel 2 exit \/b 2"/);
	});

	it.each(["cara matikan cmd agen di laptop dari panel", "agen laptop dimatikan gimana nyalakan lagi", "matikan semua agen"])("KB: %s", (q) => {
		expect(selectKnowledge(q)).toContain(KB_FAQ.find((f) => f.id === "agen-laptop-matikan")!.a);
	});
});
