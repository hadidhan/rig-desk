// Recent models kept in IndexedDB on this device, so a model opened once reopens offline.
export interface RecentItem { id: string; name: string; date: number; size: number; blob?: Blob; }

const DB = 'rigdesk', STORE = 'recent', MAX = 6;

function open(): Promise<IDBDatabase> {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}

function tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return open().then((db) => new Promise<T>((res, rej) => {
    const t = db.transaction(STORE, mode);
    const req = fn(t.objectStore(STORE));
    t.oncomplete = () => { res(req.result); db.close(); };
    t.onerror = () => { rej(t.error); db.close(); };
  }));
}

export async function listRecent(): Promise<RecentItem[]> {
  try {
    const all = (await tx('readonly', (s) => s.getAll())) as RecentItem[];
    return all.map(({ blob, ...rest }) => rest).sort((a, b) => b.date - a.date);
  } catch { return []; }
}

export async function getRecent(id: string): Promise<RecentItem | undefined> {
  try { return (await tx('readonly', (s) => s.get(id))) as RecentItem; } catch { return undefined; }
}

export async function saveRecent(name: string, blob: Blob): Promise<void> {
  try {
    if (blob.size > 200 * 1024 * 1024) return;
    const items = await listRecent();
    for (const old of items.filter((i) => i.name === name)) await tx('readwrite', (s) => s.delete(old.id));
    await tx('readwrite', (s) => s.put({ id: `${Date.now()}`, name, date: Date.now(), size: blob.size, blob }));
    const rest = (await listRecent()).slice(MAX);
    for (const r of rest) await tx('readwrite', (s) => s.delete(r.id));
    if (navigator.storage?.persist) navigator.storage.persist().catch(() => {});
  } catch { /* storage may be unavailable */ }
}

export async function deleteRecent(id: string) {
  try { await tx('readwrite', (s) => s.delete(id)); } catch { /* ignore */ }
}
