import { afterAll, describe, expect, it, vi } from "vitest";
import { LiveHub } from "../src/lib/hub";

// Tanda "sedang mengetik": pengirim diambil dari socket (bukan dari isi pesan), dibatasi, dan isi sampah diabaikan.
const sock = (uid: number) => { const got: string[] = []; return { got, deserializeAttachment: () => uid, send: (s: string) => got.push(s) }; };

vi.stubGlobal("WebSocketRequestResponsePair", class {});
afterAll(() => vi.unstubAllGlobals());

describe("LiveHub: sedang mengetik", () => {
	it("hanya ke akun tujuan, identitas tidak bisa dipalsukan, dibatasi", () => {
		const a = sock(1), b = sock(2), c = sock(3), all = [a, b, c];
		const hub = new LiveHub({ getWebSockets: () => all, setWebSocketAutoResponse: () => {} } as never);
		const kirim = (s: unknown, d: string) => hub.webSocketMessage(s as WebSocket, d);
		kirim(a, JSON.stringify({ t: "ty", c: 9, to: [1, 2], u: 3, k: 1, x: "<b>" }));
		expect(b.got.map((x) => JSON.parse(x))).toEqual([{ t: "ty", c: 9, u: 1, k: 1 }]);
		expect([a.got, c.got]).toEqual([[], []]);
		kirim(a, JSON.stringify({ t: "ty", c: 9, to: [2] }));
		expect(b.got).toHaveLength(1);
		for (const d of ["{", "null", JSON.stringify({ t: "msg", to: [2], c: 1 }), JSON.stringify({ t: "ty", c: "1", to: [2] }), "x".repeat(5000)]) kirim(c, d);
		expect(b.got).toHaveLength(1);
	});
});
