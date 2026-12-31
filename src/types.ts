/** A file from whatever source the platform offers (folder handle, file input, later Capacitor). */
export interface FileEntry {
  /** Path relative to the library root, with forward slashes. Titles and grouping come from it. */
  path: string
  /** Unique id when the same path can exist in two places (folder and downloads); defaults to path. */
  key?: string
  /** Set for books downloaded into the app's own storage: the name of their storage folder. */
  download?: string
  getFile(): Promise<File>
}

export interface Track {
  path: string
  name: string
  size: number
  /** Seconds; 0 when it could not be read. */
  duration: number
}

export interface Chapter {
  title: string
  /** Seconds into the whole book. */
  start: number
}

export interface Book {
  /** Fingerprint of the audio itself, so the same book gets the same id on every device. */
  id: string
  title: string
  author: string
  tracks: Track[]
  duration: number
  /** An image file next to the audio, if there was one. */
  coverPath?: string
  /** The cover as a small saved picture: the image next to the audio, or else the embedded one. */
  cover?: Blob
  /** Chapters embedded in a single-file book. Multi-file books use their files as chapters. */
  chapters?: Chapter[]
  /** Reading the details failed (timeout, unreadable file): try again later. */
  retry?: boolean
  /** When that failure happened; a failed book is retried at most once a day. */
  failedAt?: number
  /** Storage folder name when the book was downloaded from another device into the app. */
  download?: string
  /** Version of the scan that produced this record; older cached records are re-read. */
  v?: number
}

/** The record that will be synced to the account later. */
export interface Progress {
  bookId: string
  trackIndex: number
  /** Seconds into the current track. */
  time: number
  /** Seconds into the whole book. */
  position: number
  duration: number
  updatedAt: number
  finished: boolean
}
