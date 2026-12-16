const DB_NAME = "agent-console-mobile";
const DB_VERSION = 1;
const SETTINGS_KEY = "agent-console.mobile.settings.v1";
const KEY_ID = "credential-key";
const CREDS_STORE = "credentials";
const CACHE_STORE = "cache";
const KEYS_STORE = "keys";

let dbPromise = null;

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("IndexedDB 不可用"));
      return;
    }
    let req;
    try {
      req = indexedDB.open(DB_NAME, DB_VERSION);
    } catch (err) {
      reject(err);
      return;
    }
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const name of [KEYS_STORE, CREDS_STORE, CACHE_STORE]) {
        if (!db.objectStoreNames.contains(name)) db.createObjectStore(name);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB 打开失败"));
    req.onblocked = () => reject(new Error("IndexedDB 被占用"));
  });
}

function getDb() {
  if (!dbPromise) {
    dbPromise = openDb().catch((err) => {
      dbPromise = null;
      throw err;
    });
  }
  return dbPromise;
}

function requestToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB 请求失败"));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("IndexedDB 事务失败"));
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB 事务中止"));
  });
}

export function secureStorageAvailable() {
  return (
    typeof indexedDB !== "undefined" &&
    typeof TextEncoder !== "undefined" &&
    typeof TextDecoder !== "undefined" &&
    Boolean(globalThis.crypto && globalThis.crypto.subtle) &&
    globalThis.isSecureContext !== false
  );
}

async function readKey(db) {
  const tx = db.transaction(KEYS_STORE, "readonly");
  const done = txDone(tx);
  const key = await requestToPromise(tx.objectStore(KEYS_STORE).get(KEY_ID));
  await done;
  return key ?? null;
}

async function createKey(db) {
  const key = await globalThis.crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
  const tx = db.transaction(KEYS_STORE, "readwrite");
  tx.objectStore(KEYS_STORE).put(key, KEY_ID);
  await txDone(tx);
  return key;
}

export async function saveCredentials(baseUrl, creds) {
  if (!baseUrl) throw new Error("缺少网关地址");
  if (!secureStorageAvailable()) throw new Error("当前环境不支持加密存储");
  const db = await getDb();
  let key = await readKey(db);
  if (!key) key = await createKey(db);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(creds));
  const cipher = await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);
  const tx = db.transaction(CREDS_STORE, "readwrite");
  tx.objectStore(CREDS_STORE).put(
    {
      iv,
      data: new Uint8Array(cipher),
      savedAt: Date.now(),
    },
    baseUrl,
  );
  await txDone(tx);
  return true;
}

export async function loadCredentials(baseUrl) {
  if (!baseUrl) return null;
  if (!secureStorageAvailable()) return null;
  try {
    const db = await getDb();
    const key = await readKey(db);
    if (!key) return null;
    const tx = db.transaction(CREDS_STORE, "readonly");
    const done = txDone(tx);
    const record = await requestToPromise(tx.objectStore(CREDS_STORE).get(baseUrl));
    await done;
    if (!record || !record.iv || !record.data) return null;
    const iv = record.iv instanceof Uint8Array ? record.iv : new Uint8Array(record.iv);
    const data = record.data instanceof Uint8Array ? record.data : new Uint8Array(record.data);
    const plain = await globalThis.crypto.subtle.decrypt({ name: "AES-GCM", iv }, key, data);
    const parsed = JSON.parse(new TextDecoder().decode(plain));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export async function clearCredentials(baseUrl) {
  try {
    const db = await getDb();
    const tx = db.transaction(CREDS_STORE, "readwrite");
    const store = tx.objectStore(CREDS_STORE);
    if (baseUrl) store.delete(baseUrl);
    else store.clear();
    await txDone(tx);
    return true;
  } catch {
    return false;
  }
}

export async function clearAllCredentials() {
  return clearCredentials();
}

export function createCacheAdapter(baseUrl) {
  return {
    async load() {
      try {
        const db = await getDb();
        const tx = db.transaction(CACHE_STORE, "readonly");
        const done = txDone(tx);
        const record = await requestToPromise(tx.objectStore(CACHE_STORE).get(baseUrl));
        await done;
        return record ?? null;
      } catch {
        return null;
      }
    },
    async save(data) {
      try {
        const db = await getDb();
        const tx = db.transaction(CACHE_STORE, "readwrite");
        tx.objectStore(CACHE_STORE).put(data, baseUrl);
        await txDone(tx);
      } catch {
        // 缓存写入为尽力而为
      }
    },
    async clear() {
      try {
        const db = await getDb();
        const tx = db.transaction(CACHE_STORE, "readwrite");
        tx.objectStore(CACHE_STORE).delete(baseUrl);
        await txDone(tx);
      } catch {
        // ignore
      }
    },
  };
}

export function loadSettings() {
  const defaults = {
    mode: "",
    cloudUrl: "",
    localUrl: "",
    clientName: "",
    clientId: "",
  };
  try {
    if (typeof localStorage === "undefined") return defaults;
    const raw = localStorage.getItem(SETTINGS_KEY);
    if (!raw) return defaults;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return defaults;
    return {
      mode: parsed.mode === "local" || parsed.mode === "cloud" ? parsed.mode : "",
      cloudUrl: typeof parsed.cloudUrl === "string" ? parsed.cloudUrl : "",
      localUrl: typeof parsed.localUrl === "string" ? parsed.localUrl : "",
      clientName: typeof parsed.clientName === "string" ? parsed.clientName : "",
      clientId: typeof parsed.clientId === "string" ? parsed.clientId : "",
    };
  } catch {
    return defaults;
  }
}

export function saveSettings(settings) {
  try {
    if (typeof localStorage === "undefined") return;
    const safe = {
      mode: settings?.mode === "local" || settings?.mode === "cloud" ? settings.mode : "",
      cloudUrl: typeof settings?.cloudUrl === "string" ? settings.cloudUrl : "",
      localUrl: typeof settings?.localUrl === "string" ? settings.localUrl : "",
      clientName: typeof settings?.clientName === "string" ? settings.clientName : "",
      clientId: typeof settings?.clientId === "string" ? settings.clientId : "",
    };
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(safe));
  } catch {
    // ignore
  }
}

export function generateClientId() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") {
    return `cli_web_${c.randomUUID().replace(/-/g, "").slice(0, 12)}`;
  }
  return `cli_web_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}
