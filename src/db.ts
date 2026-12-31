import type { Book, Progress } from './types'

let dbPromise: Promise<IDBDatabase> | null = null
let dbName = 'audiobooks'

/** Dev only: a separate database, so a second tab can act as another device. */
export function useDbName(name: string) {
  dbName = name
}

function db(): Promise<IDBDatabase> {
  return (dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open(dbName, 1)
    req.onupgradeneeded = () => {
      const d = req.result
      d.createObjectStore('kv')
      d.createObjectStore('books', { keyPath: 'id' })
      d.createObjectStore('progress', { keyPath: 'bookId' })
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  }))
}

async function run<T>(
  store: string,
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T>,
): Promise<T> {
  const d = await db()
  return new Promise((resolve, reject) => {
    const req = fn(d.transaction(store, mode).objectStore(store))
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
}

export const kvGet = <T>(key: string) => run<T | undefined>('kv', 'readonly', s => s.get(key))
export const kvSet = (key: string, value: unknown) => run('kv', 'readwrite', s => s.put(value, key))

/** Cached book details (mainly track durations, which are slow to read). */
export const getBook = (id: string) => run<Book | undefined>('books', 'readonly', s => s.get(id))
export const putBook = (book: Book) => run('books', 'readwrite', s => s.put(book))

export const getAllProgress = () => run<Progress[]>('progress', 'readonly', s => s.getAll())
export const putProgress = (p: Progress) => run('progress', 'readwrite', s => s.put(p))
