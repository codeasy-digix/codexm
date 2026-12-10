import { fitsHistoryWindow, historyWindowBytes, type Transcript } from "./recent-history";

const database = "codexm-recent-history";
const transcripts = "transcripts";
const maxChats = 80;
const maxBytes = 64 * 1024 * 1024;
type SavedTranscript = { scope: string; thread: string; used: number; bytes: number; page: Transcript };

let opening: Promise<IDBDatabase | undefined> | undefined;
function openHistory() {
  return opening ??= new Promise<IDBDatabase | undefined>(resolve => {
    try {
      const request = indexedDB.open(database, 2);
      request.onupgradeneeded = event => {
        if (event.oldVersion === 1) {
          const store = request.transaction!.objectStore(transcripts);
          const scan = store.index("recency").openKeyCursor();
          scan.onsuccess = () => {
            const row = scan.result;
            if (!row) return;
            if ((row.key as number[])[1] > historyWindowBytes) store.delete(row.primaryKey);
            row.continue();
          };
          return;
        }
        const store = request.result.createObjectStore(transcripts, { keyPath: ["scope", "thread"] });
        store.createIndex("scope", "scope");
        store.createIndex("recency", ["used", "bytes"]);
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => { db.close(); opening = undefined; };
        resolve(db);
      };
      request.onerror = request.onblocked = () => resolve(undefined);
    } catch { resolve(undefined); }
  });
}

export async function readBrowserHistory(scope: string, thread: string): Promise<Transcript | undefined> {
  if (!scope) return;
  const db = await openHistory();
  if (!db) return;
  try {
    return await new Promise(resolve => {
      const request = db.transaction(transcripts).objectStore(transcripts).get([scope, thread]);
      request.onsuccess = () => {
        const row: SavedTranscript | undefined = request.result;
        resolve(row?.scope === scope && row.thread === thread && Array.isArray(row.page?.turns) && fitsHistoryWindow(row.page) ? row.page : undefined);
      };
      request.onerror = () => resolve(undefined);
    });
  } catch { /* Use the normal server cache when browser storage is unavailable. */ }
}

export async function saveBrowserHistory(scope: string, thread: string, page: Transcript, bytes: number) {
  if (!scope || bytes > historyWindowBytes || !page.turns.length || !fitsHistoryWindow(page)) return;
  const db = await openHistory();
  if (!db) return;
  try {
    const store = db.transaction(transcripts, "readwrite").objectStore(transcripts);
    store.put({ scope, thread, used: Date.now(), bytes, page } satisfies SavedTranscript);
    // Prune by recency and size without reading or cloning each chat body.
    const scan = store.index("recency").openKeyCursor(null, "prev");
    let size = 0, count = 0;
    scan.onsuccess = () => {
      const cursor = scan.result;
      if (!cursor) return;
      const [, bytes] = cursor.key as [number, number];
      size += bytes;
      if (++count > maxChats || size > maxBytes) store.delete(cursor.primaryKey);
      cursor.continue();
    };
  } catch { /* The in-memory and server caches remain available. */ }
}

export async function forgetBrowserHistory(scope: string, thread?: string) {
  if (!scope) return;
  const db = await openHistory();
  if (!db) return;
  try {
    await new Promise<void>(resolve => {
      const transaction = db.transaction(transcripts, "readwrite");
      transaction.oncomplete = transaction.onabort = transaction.onerror = () => resolve();
      const store = transaction.objectStore(transcripts);
      if (thread) store.delete([scope, thread]);
      else {
        const scan = store.index("scope").openKeyCursor(scope);
        scan.onsuccess = () => {
          const cursor = scan.result;
          if (!cursor) return;
          store.delete(cursor.primaryKey);
          cursor.continue();
        };
      }
    });
  } catch { /* A later login uses a different storage scope. */ }
}
