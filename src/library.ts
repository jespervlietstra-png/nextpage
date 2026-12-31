import { getBook, putBook } from './db'
import type { Book, Chapter, FileEntry, Track } from './types'

const AUDIO = /\.(mp3|m4b|m4a|aac|ogg|oga|opus|flac|wav)$/i
const IMAGE = /\.(jpe?g|png|webp)$/i
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

export const compareNames = (a: string, b: string) => collator.compare(a, b)

const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)
const stem = (path: string) => baseName(path).replace(/\.[^.]+$/, '')

/** Walk a folder picked with the File System Access API (Chrome/Edge on desktop). */
export async function entriesFromHandle(
  root: FileSystemDirectoryHandle,
  options: { keyPrefix?: string; download?: boolean } = {},
): Promise<FileEntry[]> {
  const out: FileEntry[] = []
  async function walk(dir: FileSystemDirectoryHandle, prefix: string) {
    for await (const [name, handle] of dir.entries()) {
      if (handle.kind === 'directory') {
        await walk(handle as FileSystemDirectoryHandle, prefix + name + '/')
      } else if (AUDIO.test(name) || IMAGE.test(name)) {
        const path = prefix + name
        out.push({
          path,
          key: (options.keyPrefix ?? '') + path,
          download: options.download ? path.split('/')[0] : undefined,
          getFile: () => (handle as FileSystemFileHandle).getFile(),
        })
      }
    }
  }
  await walk(root, '')
  return out
}

export const keyOf = (entry: FileEntry) => entry.key ?? entry.path

/** Files from an <input type="file" webkitdirectory>, for browsers without folder handles. */
export function entriesFromFiles(files: Iterable<File>): FileEntry[] {
  const out: FileEntry[] = []
  for (const file of files) {
    if (!AUDIO.test(file.name) && !IMAGE.test(file.name)) continue
    const rel = file.webkitRelativePath || file.name
    // Drop the picked folder's own name so paths are relative to it.
    const path = rel.includes('/') ? rel.slice(rel.indexOf('/') + 1) : rel
    out.push({ path, getFile: async () => file })
  }
  return out
}

interface Draft {
  title: string
  author: string
  audio: FileEntry[]
  cover?: FileEntry
}

function pickCover(images: FileEntry[]): FileEntry | undefined {
  return images.find(i => /cover|folder|front/i.test(baseName(i.path))) ?? images[0]
}

/**
 * Turn a flat file list into books:
 * - a folder of audio files is one book (title = folder, author = parent folder)
 * - an .m4b file is always its own book
 * - loose files in the library root are each their own book
 */
function groupIntoBooks(entries: FileEntry[]): Draft[] {
  const dirs = new Map<string, FileEntry[]>()
  for (const e of entries) {
    const i = e.path.lastIndexOf('/')
    const dir = i < 0 ? '' : e.path.slice(0, i)
    let list = dirs.get(dir)
    if (!list) dirs.set(dir, (list = []))
    list.push(e)
  }

  const drafts: Draft[] = []
  for (const [dir, list] of dirs) {
    const audio = list.filter(e => AUDIO.test(e.path)).sort((a, b) => compareNames(a.path, b.path))
    if (!audio.length) continue
    const images = list.filter(e => IMAGE.test(e.path))
    const segs = dir ? dir.split('/') : []

    const grouped = dir ? audio.filter(e => !/\.m4b$/i.test(e.path)) : []
    const singles = audio.filter(e => !grouped.includes(e))

    if (grouped.length) {
      drafts.push({
        title: segs[segs.length - 1],
        author: segs[segs.length - 2] ?? '',
        audio: grouped,
        cover: pickCover(images),
      })
    }
    const alone = singles.length === 1 && !grouped.length && dir !== ''
    for (const s of singles) {
      drafts.push({
        title: stem(s.path),
        // "Author/Book/book.m4b" vs "Author/book.m4b"
        author: (alone && segs.length > 1 ? segs[segs.length - 2] : segs[segs.length - 1]) ?? '',
        audio: [s],
        cover: images.find(i => stem(i.path) === stem(s.path)) ?? (alone ? pickCover(images) : undefined),
      })
    }
  }
  return drafts
}

/**
 * Identify a book by its content rather than its name or location: the first
 * 256 KB of the first file plus the file count and total size. Renaming or
 * moving the book keeps the id, and the same files on another device match.
 */
async function fingerprint(files: File[]): Promise<string> {
  const head = new Uint8Array(await files[0].slice(0, 262144).arrayBuffer())
  const total = files.reduce((n, f) => n + f.size, 0)
  const tail = new TextEncoder().encode(`|${files.length}|${total}`)
  const buf = new Uint8Array(head.length + tail.length)
  buf.set(head)
  buf.set(tail, head.length)
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buf))
  return Array.from(digest.slice(0, 16), b => b.toString(16).padStart(2, '0')).join('')
}

function probeDuration(file: File): Promise<number> {
  return new Promise(resolve => {
    const audio = new Audio()
    const url = URL.createObjectURL(file)
    const done = (d: number) => {
      clearTimeout(timer)
      audio.removeAttribute('src')
      audio.load()
      URL.revokeObjectURL(url)
      resolve(Number.isFinite(d) && d > 0 ? d : 0)
    }
    const timer = setTimeout(() => done(0), 10000)
    audio.preload = 'metadata'
    audio.onloadedmetadata = () => done(audio.duration)
    audio.onerror = () => done(0)
    audio.src = url
  })
}

/** Bump when the scan starts reading something new, so cached books are read again. */
const SCAN_VERSION = 3

interface Tags {
  author?: string
  cover?: Blob
  chapters?: Chapter[]
  /** Seconds, from the file's own header. */
  duration?: number
  /** False when the file could not be read in time. */
  ok: boolean
}

/** Shrink a cover to thumbnail size; embedded art is often several megabytes. */
async function thumbnail(image: Blob): Promise<Blob> {
  try {
    const bitmap = await createImageBitmap(image)
    const scale = Math.min(1, 480 / Math.max(bitmap.width, bitmap.height))
    const canvas = new OffscreenCanvas(Math.round(bitmap.width * scale), Math.round(bitmap.height * scale))
    canvas.getContext('2d')!.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
    bitmap.close()
    return await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.85 })
  } catch {
    return image
  }
}

const MIME_BY_EXT: Record<string, string> = {
  mp3: 'audio/mpeg',
  m4b: 'audio/mp4',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  wav: 'audio/wav',
}

/**
 * The tag reader asks for hundreds of tiny pieces of a file (a typical .m4b: ~650
 * reads, most under 64 bytes). Each read is cheap on a PC but slow on a phone's
 * storage. This hands it the same file through a reader that fetches 512 KB chunks
 * and answers the small requests from memory: ~15–40 real reads per book.
 */
function chunked(file: File, chunkSize = 512 * 1024, maxChunks = 48): Blob {
  const cache = new Map<number, Promise<Uint8Array>>()
  const chunk = (i: number) => {
    let p = cache.get(i)
    if (p) {
      cache.delete(i)
      cache.set(i, p) // keep the most recently used chunks
      return p
    }
    const start = i * chunkSize
    p = file
      .slice(start, Math.min(file.size, start + chunkSize))
      .arrayBuffer()
      .then(b => new Uint8Array(b))
    cache.set(i, p)
    if (cache.size > maxChunks) cache.delete(cache.keys().next().value!)
    return p
  }
  const read = async (start: number, end: number) => {
    const out = new Uint8Array(Math.max(0, end - start))
    let pos = start
    while (pos < end) {
      const i = Math.floor(pos / chunkSize)
      const c = await chunk(i)
      const from = pos - i * chunkSize
      const n = Math.min(c.length - from, end - pos)
      if (n <= 0) break
      out.set(c.subarray(from, from + n), pos - start)
      pos += n
    }
    return out.buffer
  }
  const ext = file.name.split('.').pop()?.toLowerCase() ?? ''
  // Only size, type and slice().arrayBuffer() are used by the reader.
  return {
    size: file.size,
    type: MIME_BY_EXT[ext] ?? file.type,
    name: file.name,
    slice: (s = 0, e = file.size) => ({ arrayBuffer: () => read(Math.max(0, s), Math.min(file.size, e)) }),
  } as unknown as Blob
}

const DAY = 24 * 60 * 60 * 1000

const timeout = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([promise, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), ms))])

/**
 * Read author, cover, chapters and length from the file's own data (m4b, mp3, flac…).
 * Phones read large files slowly, so the time limit is generous; a book that still
 * fails is marked to be tried again on a later scan.
 */
async function readTags(file: File): Promise<Tags> {
  try {
    const { parseBlob, selectCover } = await import('music-metadata')
    const meta = await timeout(parseBlob(chunked(file), { includeChapters: true, skipPostHeaders: true }), 90000)
    const picture = selectCover(meta.common.picture)
    const chapters = (meta.format.chapters ?? [])
      .map((c, i) => ({ title: c.title?.trim() || `Chapter ${i + 1}`, start: c.start / (c.timeScale ?? 1) }))
      .filter(c => Number.isFinite(c.start) && c.start >= 0)
      .sort((a, b) => a.start - b.start)
    return {
      author: (meta.common.albumartist || meta.common.artist)?.trim() || undefined,
      cover: picture
        ? await thumbnail(new Blob([picture.data as Uint8Array<ArrayBuffer>], { type: picture.format }))
        : undefined,
      chapters: chapters.length > 1 ? chapters : undefined,
      duration: meta.format.duration && meta.format.duration > 0 ? meta.format.duration : undefined,
      ok: true,
    }
  } catch {
    return { ok: false } // unreadable for now: fall back to file and folder names
  }
}

/** Length of one file: from its header when possible (fast), else by asking the audio player. */
async function fileDuration(file: File): Promise<number> {
  try {
    const { parseBlob } = await import('music-metadata')
    const meta = await timeout(parseBlob(chunked(file), { skipCovers: true, skipPostHeaders: true }), 30000)
    if (meta.format.duration && meta.format.duration > 0) return meta.format.duration
  } catch {
    /* fall through to the audio player */
  }
  return probeDuration(file)
}

export interface Library {
  books: Book[]
  files: Map<string, FileEntry>
}

/**
 * Turn the files into books. Books seen before on this device are taken from the
 * saved copy straight away (a quick check of the first 256 KB recognises them);
 * only new books have their files read, one at a time, afterwards. Each finished
 * book is reported through onBook, so the library can show it immediately.
 */
export async function scan(
  entries: FileEntry[],
  onProgress: (done: number, total: number) => void = () => {},
  onBook: (book: Book) => void = () => {},
): Promise<Library> {
  // Books stored in the app and books in the folder are grouped separately, so equal
  // folder names can't merge them. App copies come first: when the same book is in
  // both, the app copy wins because it never needs a permission prompt.
  const drafts = [
    ...groupIntoBooks(entries.filter(e => e.download)),
    ...groupIntoBooks(entries.filter(e => !e.download)),
  ]
  const books = new Map<string, Book>()
  const toRead: { draft: Draft; files: File[]; id: string }[] = []

  // Pass 1: recognise every book; reuse what was saved.
  for (const draft of drafts) {
    let files: File[]
    try {
      files = await Promise.all(draft.audio.map(e => e.getFile()))
    } catch {
      continue // unreadable file: skip this book rather than fail the scan
    }
    const id = await fingerprint(files)
    if (books.has(id) || toRead.some(r => r.id === id)) continue // same book present twice

    const cached = await getBook(id)
    // A book whose reading failed is retried at most once a day, not on every open.
    const settled = !cached?.retry || Date.now() - (cached.failedAt ?? 0) < DAY
    if (cached && cached.v === SCAN_VERSION && settled && cached.tracks.length === files.length) {
      const book: Book = {
        ...cached,
        // Files may have been renamed or moved since: take the current names and places.
        title: draft.title,
        tracks: cached.tracks.map((t, i) => ({ ...t, path: keyOf(draft.audio[i]), name: stem(draft.audio[i].path) })),
        coverPath: draft.cover && keyOf(draft.cover),
        download: draft.audio[0].download,
      }
      books.set(id, book)
      onBook(book)
      if (book.title !== cached.title || book.tracks.some((t, i) => t.path !== cached.tracks[i].path)) {
        await putBook(book)
      }
    } else {
      toRead.push({ draft, files, id })
    }
  }

  // Pass 2: read the books that are new (or failed before), and save them.
  for (let i = 0; i < toRead.length; i++) {
    onProgress(i, toRead.length)
    const { draft, files, id } = toRead[i]
    const single = files.length === 1
    const tags = await readTags(files[0])

    const tracks: Track[] = []
    for (let j = 0; j < files.length; j++) {
      // If the tags couldn't be read, reading the same file again won't help: ask the player.
      const duration =
        j === 0 && tags.duration
          ? tags.duration
          : j === 0 && !tags.ok
            ? await probeDuration(files[j])
            : await fileDuration(files[j])
      tracks.push({ path: keyOf(draft.audio[j]), name: stem(draft.audio[j].path), size: files[j].size, duration })
    }

    // An image next to the audio wins over the embedded picture. Saved as a small
    // copy, so covers show without opening the files again.
    let cover = tags.cover
    if (draft.cover) {
      try {
        cover = await thumbnail(await draft.cover.getFile())
      } catch {
        /* keep the embedded one */
      }
    }

    const book: Book = {
      id,
      // The name the user gave the file (or folder) is the title, so renaming it renames
      // the book. Tags are often wrong about which part of a series a file is.
      title: draft.title,
      author: tags.author || draft.author,
      tracks,
      duration: tracks.reduce((n, t) => n + t.duration, 0),
      coverPath: draft.cover && keyOf(draft.cover),
      cover,
      download: draft.audio[0].download,
      chapters: single ? tags.chapters : undefined,
      v: SCAN_VERSION,
    }
    if (!tags.ok || tracks.some(t => !(t.duration > 0))) {
      book.retry = true
      book.failedAt = Date.now()
    }
    books.set(id, book)
    await putBook(book)
    onBook(book)
  }
  onProgress(toRead.length, toRead.length)

  return {
    books: [...books.values()],
    files: new Map(entries.map(e => [keyOf(e), e])),
  }
}
