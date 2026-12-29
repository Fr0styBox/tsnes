/**
 * Saves to IndexedDB: savestate slots, battery-backed save RAM, and settings.
 * Saves are keyed by the ROM's SHA-256, so they belong to the game, whatever
 * the file is called. Settings and plugins have names as keys.
 *
 * IndexedDB is used because savestates are binary data: ~50 KB on the NES, and
 * more than 8 MB on the N64. localStorage would need them as base64 strings and
 * holds ~5 MB at most.
 *
 * IndexedDB への保存。ステートセーブのスロット、バッテリーバックアップのセーブ
 * 用 RAM、設定を扱う。セーブデータのキーは ROM の SHA-256 なので、ファイル名
 * ではなくゲームに結び付く。設定とプラグインは名前をキーにする。
 *
 * IndexedDB を使うのは、ステートセーブがバイナリデータで、NES では約 50 KB、N64
 * では 8 MB を超えるから。localStorage では base64 の文字列に変換する必要が
 * あり、容量も最大で約 5 MB しかない。
 */

const DB_NAME = "tsnes";
const DB_VERSION = 2; // v2: plugins store / v2 で plugins ストアを追加

/**
 * IndexedDB is the browser's built-in database: named stores holding key ->
 * value pairs. Its API answers through events; these small wrappers turn that
 * into promises.
 *
 * IndexedDB はブラウザに組み込まれたデータベースで、名前付きのストアにキーと値
 * の組を保存する。API はイベントで結果を返すので、以下の小さな関数で Promise に
 * 変換する。
 */
function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    // Runs on the first visit and whenever DB_VERSION goes up: the only
    // moment when stores can be created.
    // 初めてページを開いたときと、DB_VERSION が上がったときに実行される。ストア
    // を作れるのはこのときだけ。
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("states")) db.createObjectStore("states");
      if (!db.objectStoreNames.contains("battery")) db.createObjectStore("battery");
      if (!db.objectStoreNames.contains("settings")) db.createObjectStore("settings");
      if (!db.objectStoreNames.contains("plugins")) db.createObjectStore("plugins");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet<T>(store: string, key: string): Promise<T | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(store, "readonly").objectStore(store).get(key);
    req.onsuccess = () => resolve(req.result as T | undefined);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut(store: string, key: string, value: unknown): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbDelete(store: string, key: string): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).delete(key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGetAll<T>(store: string): Promise<T[]> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(store, "readonly").objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result as T[]);
    req.onerror = () => reject(req.error);
  });
}

/**
 * Fingerprint of a ROM. The same bytes always give the same name, whatever
 * the file is called.
 *
 * ROM の指紋にあたる値。ファイル名が何であっても、内容のバイト列が同じなら必ず
 * 同じ名前になる。
 */
export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/** Under what name the GameCube's own settings are stored (language, stereo),
 *  which games can change. All games share them.
 *  ゲームキューブ本体の設定（言語、ステレオ）を保存する名前。ゲームから変更
 *  でき、すべてのゲームで共有する。 */
export const GAMECUBE_SETTINGS = "gamecubeSettings";

/** And under what name Nintendo's BIOS for the Game Boy Advance is, if the player
 *  has opened one. It never leaves the browser.
 *  プレイヤーが開いた、ゲームボーイアドバンス用の任天堂の BIOS を保存する名前。
 *  ブラウザの外に送ることはない。 */
export const GBA_BIOS = "gbaBios";

export interface PluginRecord {
  name: string;
  /** JavaScript, for a plugin that the user opened. Empty for one of ours.
   *  ユーザーが開いたプラグインの JavaScript。付属のプラグインでは空。 */
  source: string;
  enabled: boolean;
  /** Set for plugins we ship: the file under plugins/ (no .ts). The page has
   *  their code, so they are always up to date.
   *  このアプリに付属するプラグインの場合に設定する。値は plugins/の下のファイル名
   *  （.ts は除く）。コードはページに含まれているので、いつも最新になる。 */
  bundled?: string;
}

/**
 * What the rest of the app uses. Slots are keyed "<rom hash>:<slot>"; slot 0
 * is the automatic snapshot for continuing on a phone.
 *
 * アプリのほかの部分が使う窓口。スロットのキーは"<rom hash>:<slot>"（ROM の
 * ハッシュとスロット番号）。スロット 0 は、スマートフォンで続きから遊ぶための
 * 自動スナップショット。
 */
export const Storage = {
  async saveState(romHash: string, slot: number, data: Uint8Array): Promise<void> {
    await idbPut("states", `${romHash}:${slot}`, data);
  },
  async loadState(romHash: string, slot: number): Promise<Uint8Array | undefined> {
    return idbGet<Uint8Array>("states", `${romHash}:${slot}`);
  },
  async saveBattery(romHash: string, prgRam: Uint8Array): Promise<void> {
    // A copy, because the game keeps writing to the original.
    // コピーを保存する。ゲームが元のデータに書き込み続けるため。
    await idbPut("battery", romHash, prgRam.slice());
  },
  async loadBattery(romHash: string): Promise<Uint8Array | undefined> {
    return idbGet<Uint8Array>("battery", romHash);
  },
  async saveSetting(name: string, value: unknown): Promise<void> {
    await idbPut("settings", name, value);
  },
  async loadSetting<T>(name: string): Promise<T | undefined> {
    return idbGet<T>("settings", name);
  },

  // Which plugins are there, and which of them are on, survives reloads.
  // どのプラグインがあり、どれが有効かは、ページを開き直しても残る。
  async savePlugin(rec: PluginRecord): Promise<void> {
    await idbPut("plugins", rec.name, rec);
  },
  async deletePlugin(name: string): Promise<void> {
    await idbDelete("plugins", name);
  },
  async loadPlugins(): Promise<PluginRecord[]> {
    return idbGetAll("plugins");
  },
};
