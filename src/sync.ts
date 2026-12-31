import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import type { Progress } from './types'

/** Where progress is kept in the account. Kept small so it can be swapped or faked. */
export interface Remote {
  fetchAll(): Promise<Progress[]>
  upsert(rows: Progress[]): Promise<void>
}

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined
const key = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined

/** null when the project has no Supabase settings; the app then stays local-only. */
export const supabase: SupabaseClient | null = url && key ? createClient(url, key) : null

export function supabaseRemote(
  client: SupabaseClient,
  userId: string,
  titleOf: (bookId: string) => string | undefined,
): Remote {
  return {
    async fetchAll() {
      const { data, error } = await client.from('progress').select('*')
      if (error) throw error
      return (data ?? []).map(r => ({
        bookId: r.book_id,
        trackIndex: r.track_index,
        time: r.track_time,
        position: r.book_position,
        duration: r.duration,
        finished: r.finished,
        updatedAt: Number(r.updated_at),
      }))
    },
    async upsert(rows) {
      const { error } = await client.from('progress').upsert(
        rows.map(p => ({
          user_id: userId,
          book_id: p.bookId,
          title: titleOf(p.bookId) ?? null,
          track_index: p.trackIndex,
          track_time: p.time,
          book_position: p.position,
          duration: p.duration,
          finished: p.finished,
          updated_at: Math.round(p.updatedAt),
        })),
        { onConflict: 'user_id,book_id' },
      )
      if (error) throw error
    },
  }
}

export type SyncState = 'off' | 'synced' | 'syncing' | 'error'

interface LocalStore {
  all(): Iterable<Progress>
  get(bookId: string): Progress | undefined
  /** Take over a newer position from the account. */
  apply(p: Progress): Promise<void>
  /** True while this book is playing here; its position must not be yanked away. */
  isBusy(bookId: string): boolean
  /**
   * The account's record for a book that was held (see Sync.hold) and is playing
   * here. Resolves true when this device took that place over.
   */
  missed?(p: Progress): Promise<boolean>
}

const PUSH_DELAY_MS = 15000

/**
 * Keeps local progress and the account in step. Per book, the record with the
 * newest timestamp wins. Anything that could not be sent stays local and is
 * sent on the next pull, because a pull also pushes every newer local record.
 */
export class Sync {
  state: SyncState = 'off'
  onState: (state: SyncState) => void = () => {}

  private remote: Remote | null = null
  private dirty = new Map<string, Progress>()
  private flushTimer = 0
  private lastPull = 0
  private pulling: Promise<void> | null = null
  /** Books whose place here isn't sent until a pull has succeeded. */
  private held = new Set<string>()

  constructor(private local: LocalStore) {}

  get active() {
    return this.remote !== null
  }

  setRemote(remote: Remote | null) {
    this.remote = remote
    this.dirty.clear()
    this.held.clear()
    this.lastPull = 0
    this.setState(remote ? 'syncing' : 'off')
    if (remote) void this.pull()
  }

  /** Note a changed position; it is sent within 15 seconds. */
  queue(p: Progress) {
    if (!this.remote) return
    this.dirty.set(p.bookId, p)
    if (!this.flushTimer) this.flushTimer = window.setTimeout(() => void this.flush(), PUSH_DELAY_MS)
  }

  /**
   * This book started playing before the account's latest positions arrived
   * (no network yet). Its place here may be an old one, so it isn't sent until a
   * pull has shown whether another device got further.
   */
  hold(bookId: string) {
    if (this.remote) this.held.add(bookId)
  }

  /** Send queued positions now. */
  async flush() {
    clearTimeout(this.flushTimer)
    this.flushTimer = 0
    const remote = this.remote
    if (!remote) return
    const rows = [...this.dirty.values()].filter(r => !this.held.has(r.bookId))
    if (!rows.length) return
    for (const r of rows) this.dirty.delete(r.bookId)
    try {
      await remote.upsert(rows)
      if (this.remote === remote) this.setState('synced')
    } catch {
      // Keep them for the next attempt, unless something newer was queued meanwhile.
      for (const r of rows) if (!this.dirty.has(r.bookId)) this.dirty.set(r.bookId, r)
      this.setState('error')
    }
  }

  /** Fetch the account's positions, adopt the newer ones, send ours that are newer. */
  pull(): Promise<void> {
    return (this.pulling ??= this.doPull().finally(() => (this.pulling = null)))
  }

  pullIfStale(maxAgeMs: number): Promise<void> {
    return Date.now() - this.lastPull > maxAgeMs ? this.pull() : Promise.resolve()
  }

  private async doPull() {
    const remote = this.remote
    if (!remote) return
    try {
      const rows = await remote.fetchAll()
      if (this.remote !== remote) return
      this.lastPull = Date.now()
      const theirs = new Map(rows.map(r => [r.bookId, r]))
      const takenOver = new Set<string>()

      for (const r of rows) {
        if (this.local.isBusy(r.bookId)) {
          if (this.held.has(r.bookId) && (await this.local.missed?.(r))) takenOver.add(r.bookId)
          continue
        }
        const mine = this.local.get(r.bookId)
        if (!mine || r.updatedAt > mine.updatedAt) await this.local.apply(r)
      }
      if (this.remote !== remote) return
      this.held.clear()
      for (const mine of this.local.all()) {
        if (takenOver.has(mine.bookId)) continue
        const r = theirs.get(mine.bookId)
        if (!r || mine.updatedAt > r.updatedAt) this.dirty.set(mine.bookId, mine)
      }
      if (this.dirty.size) await this.flush()
      else this.setState('synced')
    } catch {
      this.setState('error')
    }
  }

  private setState(state: SyncState) {
    this.state = state
    this.onState(state)
  }
}
