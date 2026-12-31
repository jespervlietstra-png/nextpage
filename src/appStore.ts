import { entriesFromHandle } from './library'
import type { FileEntry } from './types'

/**
 * Books added to the app are copied into the browser's private storage for this
 * app. They need no folder and no permission prompts, and play offline. Their
 * track paths start with APP_PREFIX so they never mix with folder files.
 */

let ROOT = 'library'
export const APP_PREFIX = 'app:'

/** Dev only: lets two tabs on one PC act as two devices with separate storage. */
export function useStorageRoot(name: string) {
  ROOT = name
}

export const appStorageSupported = () =>
  typeof navigator.storage?.getDirectory === 'function' && typeof Worker !== 'undefined'

async function rootDir(): Promise<FileSystemDirectoryHandle | null> {
  try {
    return await (await navigator.storage.getDirectory()).getDirectoryHandle(ROOT, { create: true })
  } catch {
    return null
  }
}

/** The files of every book stored in the app. */
export async function storedEntries(): Promise<FileEntry[]> {
  if (!appStorageSupported()) return []
  const dir = await rootDir()
  if (!dir) return []
  try {
    return await entriesFromHandle(dir, { keyPrefix: APP_PREFIX, download: true })
  } catch {
    return []
  }
}

/** Bytes the app may still store on this device. */
export async function freeSpace(): Promise<number> {
  try {
    const { quota, usage } = await navigator.storage.estimate()
    return quota === undefined ? Infinity : quota - (usage ?? 0)
  } catch {
    return Infinity
  }
}

/** Ask the browser not to clear the app's storage when space runs low. */
export async function askToKeep(): Promise<boolean> {
  try {
    if (await navigator.storage.persisted?.()) return true
    return (await navigator.storage.persist?.()) ?? false
  } catch {
    return false
  }
}

/** Copy files into the app, one at a time. Rejects on the first failure. */
export async function storeFiles(
  items: { path: string; file: File }[],
  onProgress: (done: number, total: number) => void,
): Promise<void> {
  const worker = new Worker(new URL('./storeWorker.ts', import.meta.url), { type: 'module' })
  const total = items.reduce((n, i) => n + i.file.size, 0)
  let before = 0
  try {
    for (const item of items) {
      await new Promise<void>((resolve, reject) => {
        worker.onmessage = e => {
          const m = e.data as { type: string; bytes?: number; message?: string }
          if (m.type === 'progress') onProgress(before + (m.bytes ?? 0), total)
          else if (m.type === 'done') resolve()
          else if (m.type === 'error') reject(new Error(m.message))
        }
        worker.onerror = e => reject(new Error(e.message || 'Copying failed'))
        worker.postMessage({ op: 'copy', root: ROOT, path: item.path, file: item.file })
      })
      before += item.file.size
      onProgress(before, total)
    }
  } finally {
    worker.terminate()
  }
}

export interface StoredWriter {
  /** Append data. Returns immediately; problems surface in close(). */
  write(data: ArrayBuffer): void
  /** Finish the file; rejects unless exactly `size` bytes were stored. */
  close(size: number): Promise<void>
  /** Stop and delete the partial file. */
  abort(): Promise<void>
}

/** Write a file that arrives in pieces (a download) into the app's storage. */
export async function openStoredWriter(path: string): Promise<StoredWriter> {
  const worker = new Worker(new URL('./storeWorker.ts', import.meta.url), { type: 'module' })
  let failure: string | null = null
  let waiter: { want: string; resolve: () => void; reject: (e: Error) => void } | null = null
  worker.onmessage = e => {
    const m = e.data as { type: string; message?: string }
    if (m.type === 'error') {
      failure = m.message ?? 'Writing failed'
      waiter?.reject(new Error(failure))
      waiter = null
    } else if (waiter && m.type === waiter.want) {
      waiter.resolve()
      waiter = null
    }
  }
  const wait = (want: string) =>
    new Promise<void>((resolve, reject) => {
      if (failure) reject(new Error(failure))
      else waiter = { want, resolve, reject }
    })

  const opened = wait('opened')
  worker.postMessage({ op: 'open', root: ROOT, path })
  try {
    await opened
  } catch (e) {
    worker.terminate()
    throw e
  }
  return {
    write(data) {
      if (!failure) worker.postMessage({ op: 'write', data }, [data])
    },
    async close(size) {
      const closed = wait('closed')
      worker.postMessage({ op: 'close', size })
      try {
        await closed
      } finally {
        worker.terminate()
      }
    },
    async abort() {
      const aborted = wait('aborted').catch(() => {})
      worker.postMessage({ op: 'abort' })
      await aborted
      worker.terminate()
    },
  }
}

/** Delete stored files (paths without APP_PREFIX) and any folders they leave empty. */
export async function removeStored(paths: string[]) {
  const root = await rootDir()
  if (!root) return
  for (const path of paths) {
    const parts = path.split('/').filter(Boolean)
    const chain: FileSystemDirectoryHandle[] = [root]
    try {
      for (const part of parts.slice(0, -1)) chain.push(await chain[chain.length - 1].getDirectoryHandle(part))
      await chain[chain.length - 1].removeEntry(parts[parts.length - 1])
    } catch {
      continue // already gone
    }
    for (let i = chain.length - 1; i > 0; i--) {
      let empty = true
      for await (const _ of chain[i].keys()) {
        empty = false
        break
      }
      if (!empty) break
      await chain[i - 1].removeEntry(parts[i - 1]).catch(() => {})
    }
  }
}
