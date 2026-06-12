/**
 * IndexedDB persistence: savestate slots, battery-backed save RAM, and
 * settings. Everything is keyed by the ROM's SHA-256 so saves follow
 * the game, not the filename.
 *
 * (IndexedDB because savestates are ~50 KB binary blobs — localStorage
 * would mean base64 strings and a ~5 MB ceiling.)
 */

const DB_NAME = "tsnes";
const DB_VERSION = 1;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("states")) db.createObjectStore("states");
      if (!db.objectStoreNames.contains("battery")) db.createObjectStore("battery");
      if (!db.objectStoreNames.contains("settings")) db.createObjectStore("settings");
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

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
  );
  return [...new Uint8Array(digest)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export const Storage = {
  async saveState(romHash: string, slot: number, data: Uint8Array): Promise<void> {
    await idbPut("states", `${romHash}:${slot}`, data);
  },
  async loadState(romHash: string, slot: number): Promise<Uint8Array | undefined> {
    return idbGet<Uint8Array>("states", `${romHash}:${slot}`);
  },
  async saveBattery(romHash: string, prgRam: Uint8Array): Promise<void> {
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
};
