// Where the outbox keeps things: IndexedDB on this phone (reports, and the photos that haven't been
// uploaded yet, which are too big for localStorage). `memoryStore` is the same thing in memory, for tests.
import type { QueuedReport } from "./engine";

export interface PhotoRow {
  id: string;
  createdAt: number;
}

export interface OutboxStore {
  listReports(): Promise<QueuedReport[]>;
  getReport(id: string): Promise<QueuedReport | undefined>;
  putReport(report: QueuedReport): Promise<void>;
  deleteReport(id: string): Promise<void>;
  putPhoto(id: string, blob: Blob): Promise<void>;
  getPhoto(id: string): Promise<Blob | undefined>;
  deletePhoto(id: string): Promise<void>;
  listPhotos(): Promise<PhotoRow[]>;
}

export function memoryStore(now: () => number = Date.now): OutboxStore {
  const reports = new Map<string, QueuedReport>();
  const photos = new Map<string, { blob: Blob; createdAt: number }>();
  // Stored copies, like a real database: changing one afterwards must not change what is stored.
  const copy = <T,>(v: T): T => structuredClone(v);
  return {
    listReports: async () => [...reports.values()].map(copy),
    getReport: async (id) => (reports.has(id) ? copy(reports.get(id)!) : undefined),
    putReport: async (r) => void reports.set(r.id, copy(r)),
    deleteReport: async (id) => void reports.delete(id),
    putPhoto: async (id, blob) => void photos.set(id, { blob, createdAt: now() }),
    getPhoto: async (id) => photos.get(id)?.blob,
    deletePhoto: async (id) => void photos.delete(id),
    listPhotos: async () => [...photos.entries()].map(([id, p]) => ({ id, createdAt: p.createdAt })),
  };
}

const DB_NAME = "fixub-outbox";
const REPORTS = "reports";
const PHOTOS = "photos";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") return reject(new Error("IndexedDB is not available"));
    let req: IDBOpenDBRequest;
    try {
      req = indexedDB.open(DB_NAME, 1);
    } catch (err) {
      return reject(err);
    }
    req.onupgradeneeded = () => {
      req.result.createObjectStore(REPORTS, { keyPath: "id" });
      req.result.createObjectStore(PHOTOS, { keyPath: "id" });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error("IndexedDB could not be opened"));
    req.onblocked = () => reject(new Error("IndexedDB is blocked"));
  });
}

/** Opens the database, or rejects when this browser can't keep one (some private modes). */
export async function openIndexedDbStore(): Promise<OutboxStore> {
  const db = await openDb();
  // A write resolves when its transaction has completed, i.e. when it is really saved.
  const run = <T,>(name: string, mode: IDBTransactionMode, work: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> =>
    new Promise((resolve, reject) => {
      const tx = db.transaction(name, mode);
      const req = work(tx.objectStore(name));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
  return {
    listReports: () => run<QueuedReport[]>(REPORTS, "readonly", (s) => s.getAll()),
    getReport: (id) => run<QueuedReport | undefined>(REPORTS, "readonly", (s) => s.get(id)),
    putReport: (r) => run(REPORTS, "readwrite", (s) => s.put(r)).then(() => undefined),
    deleteReport: (id) => run(REPORTS, "readwrite", (s) => s.delete(id)).then(() => undefined),
    putPhoto: (id, blob) => run(PHOTOS, "readwrite", (s) => s.put({ id, blob, createdAt: Date.now() })).then(() => undefined),
    getPhoto: async (id) => (await run<{ blob: Blob } | undefined>(PHOTOS, "readonly", (s) => s.get(id)))?.blob,
    deletePhoto: (id) => run(PHOTOS, "readwrite", (s) => s.delete(id)).then(() => undefined),
    listPhotos: async () => (await run<{ id: string; createdAt: number }[]>(PHOTOS, "readonly", (s) => s.getAll())).map(({ id, createdAt }) => ({ id, createdAt })),
  };
}
