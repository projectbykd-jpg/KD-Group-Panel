// Menu Musik: daftar putar SoundCloud (diatur admin di Data Master). Semua akun yang punya menu Musik boleh membaca.
import { requireSession } from "./auth";
import { loadMasterData } from "../lib/master-data";
import { MUSIC_LIST } from "../lib/music";

export async function getMusicList(env: Env, token: string) {
	await requireSession(env, token, { menu: "music" });
	await loadMasterData(env);
	return { success: true, items: MUSIC_LIST.map(([name, url]) => ({ name, url })) };
}
