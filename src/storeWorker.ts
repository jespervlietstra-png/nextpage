// Writes files into the app's private storage (the origin private file system).
// Runs in a worker because the fast, widely supported way to write there
// (a "sync access handle", the only one older iPhones have) only exists in workers.
//
// Two ways to use it:
// - { op: 'copy', root, path, file }: copy a whole File (adding books from the phone).
// - open / write / close / abort: write a file that arrives in pieces (a download).

type Job =
  | { op: 'copy'; root: string; path: string; file: File }
  | { op: 'open'; root: string; path: string }
  | { op: 'write'; data: ArrayBuffer }
  | { op: 'close'; size: number }
  | { op: 'abort' }

const ctx = self as unknown as {
  postMessage(message: unknown): void
  onmessage: ((event: MessageEvent<Job>) => void) | null
}

const CHUNK = 8 * 1024 * 1024

async function fileHandle(root: string, path: string) {
  const parts = path.split('/').filter(Boolean)
  let dir = await (await navigator.storage.getDirectory()).getDirectoryHandle(root, { create: true })
  for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create: true })
  const name = parts[parts.length - 1]
  return { dir, name, handle: await dir.getFileHandle(name, { create: true }) }
}

const errorText = (err: unknown) => {
  const e = err as Error
  return e?.name === 'QuotaExceededError' ? 'Not enough storage space' : e?.message || String(err)
}

// The file being written in pieces, if any.
let stream: { dir: FileSystemDirectoryHandle; name: string; access: any; at: number; failed: boolean } | null = null

async function handle(job: Job) {
  if (job.op === 'copy') {
    let target: Awaited<ReturnType<typeof fileHandle>> | null = null
    try {
      target = await fileHandle(job.root, job.path)
      const access = await (target.handle as any).createSyncAccessHandle()
      try {
        access.truncate(0)
        let at = 0
        while (at < job.file.size) {
          const buf = new Uint8Array(await job.file.slice(at, at + CHUNK).arrayBuffer())
          const written: number = access.write(buf, { at })
          if (written !== buf.byteLength) throw new Error('Not enough storage space')
          at += written
          ctx.postMessage({ type: 'progress', bytes: at })
        }
        access.flush()
        // Only report success once the stored copy is exactly as large as the original.
        if (access.getSize() !== job.file.size) throw new Error('The copy is incomplete')
      } finally {
        access.close()
      }
      ctx.postMessage({ type: 'done' })
    } catch (err) {
      await target?.dir.removeEntry(target.name).catch(() => {}) // no half-written books
      ctx.postMessage({ type: 'error', message: errorText(err) })
    }
    return
  }

  if (job.op === 'open') {
    try {
      const target = await fileHandle(job.root, job.path)
      const access = await (target.handle as any).createSyncAccessHandle()
      access.truncate(0)
      stream = { dir: target.dir, name: target.name, access, at: 0, failed: false }
      ctx.postMessage({ type: 'opened' })
    } catch (err) {
      ctx.postMessage({ type: 'error', message: errorText(err) })
    }
    return
  }

  if (job.op === 'write') {
    if (!stream || stream.failed) return
    try {
      const buf = new Uint8Array(job.data)
      const written: number = stream.access.write(buf, { at: stream.at })
      if (written !== buf.byteLength) throw new Error('Not enough storage space')
      stream.at += written
    } catch (err) {
      stream.failed = true
      ctx.postMessage({ type: 'error', message: errorText(err) })
    }
    return
  }

  if (job.op === 'close') {
    if (!stream) return
    const s = stream
    stream = null
    try {
      if (s.failed) throw new Error('Writing failed')
      s.access.flush()
      if (s.access.getSize() !== job.size) throw new Error('The download is incomplete')
      s.access.close()
      ctx.postMessage({ type: 'closed' })
    } catch (err) {
      try {
        s.access.close()
      } catch {}
      await s.dir.removeEntry(s.name).catch(() => {})
      ctx.postMessage({ type: 'error', message: errorText(err) })
    }
    return
  }

  if (job.op === 'abort') {
    if (stream) {
      try {
        stream.access.close()
      } catch {}
      await stream.dir.removeEntry(stream.name).catch(() => {})
      stream = null
    }
    ctx.postMessage({ type: 'aborted' })
  }
}

// Handle messages strictly in order: a write must never overtake the open before it.
let queue: Promise<void> = Promise.resolve()
ctx.onmessage = event => {
  queue = queue.then(() => handle(event.data))
}
