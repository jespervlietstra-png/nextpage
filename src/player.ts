import type { Book, Progress } from './types'

const SAVE_INTERVAL_MS = 5000

const AUDIO_TYPES: Record<string, string> = {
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
 * Phones label files by their own idea of the type (an .m4b is often "audio/x-m4b",
 * which Android's player may refuse). Relabel by extension; this wraps the same
 * file data, nothing is copied.
 */
function asPlayable(file: File, path: string): Blob {
  const type = AUDIO_TYPES[path.split('.').pop()?.toLowerCase() ?? '']
  return type && file.type !== type ? new Blob([file], { type }) : file
}

/** What a speaker or TV on the network reports about its playback. */
export interface RemoteStatus {
  state: 'playing' | 'paused' | 'buffering' | 'ended' | 'closed'
  /** Seconds into the current file. */
  time: number
  /** 0..1 */
  volume?: number
  rate?: number
}

/** A speaker or TV on the network that plays the files instead of this device. */
export interface Remote {
  load(file: Blob, info: { ext: string; title: string; author: string; time: number; duration: number }): Promise<void>
  play(): Promise<void>
  pause(): Promise<void>
  seek(time: number): Promise<void>
  setRate(rate: number): void
}

/** Plays a book that may span several files as one continuous timeline. */
export class Player {
  readonly audio = new Audio()
  book: Book | null = null
  trackIndex = 0

  /** Called whenever something the UI shows may have changed. */
  onChange: () => void = () => {}
  /** Called with the position to persist. */
  onProgress: (p: Progress) => void = () => {}
  onError: (message: string) => void = () => {}

  /** Set while a speaker or TV on the network plays instead of this device. */
  remote: Remote | null = null
  /**
   * The remote's last known state. It reports about once a second, so while it
   * plays the time is worked out from `time` at moment `at`. Reports are ignored
   * until `hold`, just after a command, because they may still describe the old state.
   */
  private r = { time: 0, at: 0, playing: false, rate: 1, hold: 0 }

  private url = ''
  private rate = 1
  private lastSave = 0
  private loadToken = 0
  /** True while changing books, so the old book's pause isn't saved under the new one. */
  private switching = false
  /**
   * Where the audio element still has to jump to, in seconds. An iPhone ignores a jump
   * made before it can seek in the file, so it's repeated until it has really happened.
   * Until then this counts as the position, so the start is never saved as the place.
   */
  private wanted: number | null = null
  private jump = { tries: 0, last: 0, since: 0 }

  constructor(private getFile: (path: string) => Promise<File>) {
    const a = this.audio
    a.preload = 'auto'
    for (const name of ['loadeddata', 'canplay', 'durationchange', 'progress', 'playing', 'seeked', 'timeupdate']) {
      a.addEventListener(name, () => this.settle())
    }
    a.addEventListener('timeupdate', () => {
      this.onChange()
      if (!a.paused && Date.now() - this.lastSave > SAVE_INTERVAL_MS) this.save()
    })
    a.addEventListener('play', () => {
      this.jump.since = performance.now()
      this.onChange()
    })
    a.addEventListener('pause', () => {
      this.onChange()
      if (!a.ended && !this.switching) this.save()
    })
    a.addEventListener('ended', () => void this.onEnded())
  }

  get playing() {
    return this.remote ? this.r.playing : !this.audio.paused
  }

  /** Seconds into the current file. */
  get trackTime() {
    return this.time
  }

  /** Whether a report from the remote would be ignored right now (just after a command). */
  get remoteHeld() {
    return performance.now() < this.r.hold
  }

  /** Seconds into the current file. */
  private get time() {
    if (!this.remote) return this.wanted ?? (this.audio.currentTime || 0)
    const r = this.r
    if (!r.playing) return r.time
    const max = this.book?.tracks[this.trackIndex]?.duration ?? Infinity
    return Math.min(max, r.time + ((performance.now() - r.at) / 1000) * r.rate)
  }

  private jumpTo(time: number) {
    this.wanted = time
    this.jump = { tries: 0, last: 0, since: performance.now() }
    this.settle()
  }

  /** Carry out the wanted jump as soon as the file allows it, and check that it worked. */
  private settle() {
    const a = this.audio
    const time = this.wanted
    if (time === null || this.remote || a.readyState < 1 || a.seeking) return
    if (this.jump.tries && Math.abs(a.currentTime - time) < 1.5) {
      this.wanted = null
      this.onChange()
      return
    }
    const now = performance.now()
    if (!a.paused && now - this.jump.since > 10000) {
      // Keep the place rather than playing on from the wrong one; play tries again.
      a.pause()
      this.onError('This device couldn’t jump to your place in the book. Press play to try again.')
      return
    }
    if (this.jump.tries && now - this.jump.last < 300) return
    for (let i = 0; i < a.seekable.length; i++) {
      if (time < a.seekable.start(i) - 1 || time > a.seekable.end(i) + 1) continue
      this.jump.tries++
      this.jump.last = now
      a.currentTime = time
      return
    }
  }

  /**
   * Move playback to a speaker or TV, or back to this device with null. Keeps the
   * position, and keeps playing if it was (unless resume is false).
   */
  async setRemote(remote: Remote | null, resume = true) {
    if (remote === this.remote) return
    const time = this.time
    const wasPlaying = this.playing
    this.switching = true
    try {
      if (this.remote) await this.remote.pause().catch(() => {})
      else this.audio.pause()
      this.remote = remote
      this.r = { time, at: performance.now(), playing: false, rate: 1, hold: 0 }
      if (this.book) {
        await this.loadTrack(this.trackIndex, time)
        if (wasPlaying && resume) await this.start()
      }
    } finally {
      this.switching = false
      this.onChange()
    }
  }

  /**
   * Take in what the speaker or TV reports. `force` applies it even just after a
   * command (for a report known to be newer than the command).
   */
  remoteStatus(s: RemoteStatus, force = false) {
    if (!this.remote || s.state === 'closed') return
    const r = this.r
    const now = performance.now()
    if (s.state === 'ended') {
      if (now < r.hold) return // the previous file ending, reported late
      r.time = this.book?.tracks[this.trackIndex]?.duration ?? r.time
      r.playing = false
      void this.onEnded()
      return
    }
    const was = r.playing
    const predicted = this.time
    if (s.rate) r.rate = s.rate
    if (now >= r.hold || force) {
      r.playing = s.state === 'playing' || (s.state === 'buffering' && was)
      // Whole seconds are all some speakers report: keep the smoother own count while it agrees.
      const agrees = was && s.state === 'playing' && Math.abs(s.time - predicted) < 1.5
      if (!agrees) r.time = s.time
      else r.time = predicted
      r.at = now
    }
    this.onChange()
    if (r.playing && Date.now() - this.lastSave > SAVE_INTERVAL_MS) this.save()
    else if (was && !r.playing && !this.switching) this.save()
  }

  /** Start playing; throws when it can't. */
  private async start() {
    if (!this.remote) return this.audio.play()
    await this.remote.play()
    const now = performance.now()
    this.r = { ...this.r, time: this.time, at: now, playing: true, hold: now + 2500 }
    this.onChange()
  }

  private get offset() {
    let sum = 0
    for (let i = 0; i < this.trackIndex; i++) sum += this.book!.tracks[i].duration
    return sum
  }

  /** Seconds into the whole book. */
  get position() {
    return this.book ? this.offset + this.time : 0
  }

  get duration() {
    return this.book?.duration ?? 0
  }

  async open(book: Book, progress?: Progress) {
    const prev = this.book ? { book: this.book, index: this.trackIndex, time: this.time } : null
    // Keep the old book's place, saved under its own id, before switching.
    if (this.playing) this.save()
    this.switching = true
    if (this.remote) {
      this.r = { ...this.r, time: this.time, playing: false }
      await this.remote.pause().catch(() => {})
    } else this.audio.pause()
    this.book = book
    const resume = progress && !progress.finished && progress.trackIndex < book.tracks.length
    try {
      await this.loadTrack(resume ? progress.trackIndex : 0, resume ? progress.time : 0)
    } catch (e) {
      // Couldn't open it: put the previous book back so the player and screen agree.
      this.book = prev?.book ?? null
      if (prev) {
        await this.loadTrack(prev.index, prev.time).catch(() => {})
      } else {
        this.wanted = null
        this.audio.removeAttribute('src')
        this.audio.load()
      }
      throw e
    } finally {
      this.switching = false
    }
  }

  private async loadTrack(index: number, time: number) {
    const book = this.book!
    const track = book.tracks[index]
    const token = ++this.loadToken
    const file = await this.getFile(track.path)
    if (token !== this.loadToken) return // superseded by a newer load

    if (this.remote) {
      this.wanted = null
      this.trackIndex = index
      const now = performance.now()
      this.r = { ...this.r, time, at: now, playing: false, hold: now + 2500 }
      await this.remote.load(asPlayable(file, track.path), {
        ext: track.path.split('.').pop()?.toLowerCase() ?? '',
        title: book.title,
        author: book.author,
        time,
        duration: track.duration,
      })
      this.remote.setRate(this.rate)
      this.onChange()
      return
    }

    const a = this.audio
    if (this.url) URL.revokeObjectURL(this.url)
    this.url = URL.createObjectURL(asPlayable(file, track.path))
    this.trackIndex = index
    this.wanted = null // meant for the previous file
    a.src = this.url
    if (time > 0) this.wanted = time
    a.defaultPlaybackRate = a.playbackRate = this.rate

    await new Promise<void>((resolve, reject) => {
      const ok = () => (cleanup(), resolve())
      const fail = () => {
        cleanup()
        const err = a.error
        const detail = err ? ` (error ${err.code}${err.message ? `: ${err.message}` : ''})` : ''
        reject(new Error(`Can't play “${track.name}”${detail}`))
      }
      const cleanup = () => {
        a.removeEventListener('loadedmetadata', ok)
        a.removeEventListener('error', fail)
      }
      a.addEventListener('loadedmetadata', ok)
      a.addEventListener('error', fail)
    })

    // The real duration is known now; correct the scanned estimate if it was off.
    if (Number.isFinite(a.duration) && Math.abs(a.duration - track.duration) > 1) {
      track.duration = a.duration
      book.duration = book.tracks.reduce((n, t) => n + t.duration, 0)
    }
    if (token !== this.loadToken) return
    if (time > 0) {
      const length = Number.isFinite(a.duration) ? a.duration : track.duration || Infinity
      this.jumpTo(Math.min(time, Math.max(0, length - 1)))
    }
    this.onChange()
  }

  private async onEnded() {
    const book = this.book
    if (!book) return
    if (this.trackIndex < book.tracks.length - 1) {
      try {
        await this.loadTrack(this.trackIndex + 1, 0)
        await this.start()
      } catch (e) {
        this.onError((e as Error).message)
      }
    } else {
      this.save(true)
      this.onChange()
    }
  }

  async play() {
    try {
      await this.start()
    } catch (e) {
      if ((e as Error).name !== 'AbortError') this.onError((e as Error).message)
    }
  }

  pause() {
    if (!this.remote) return this.audio.pause()
    if (!this.r.playing) return
    const now = performance.now()
    this.r = { ...this.r, time: this.time, at: now, playing: false, hold: now + 2000 }
    void this.remote.pause().catch(e => this.onError((e as Error).message))
    this.save()
    this.onChange()
  }

  /** Put the current file at this many seconds. */
  private async setTime(time: number) {
    if (!this.remote) {
      this.jumpTo(time)
      return
    }
    const now = performance.now()
    this.r = { ...this.r, time, at: now, hold: now + 2500 }
    await this.remote.seek(time)
  }

  /** Jump to a position in the whole book, switching file when needed. */
  async seek(position: number) {
    const book = this.book
    if (!book) return
    let pos = Math.max(0, Math.min(position, Math.max(0, book.duration - 1)))
    let index = 0
    while (index < book.tracks.length - 1 && pos >= book.tracks[index].duration) {
      pos -= book.tracks[index].duration
      index++
    }
    try {
      if (index === this.trackIndex) {
        await this.setTime(pos)
      } else {
        const wasPlaying = this.playing
        await this.loadTrack(index, pos)
        if (wasPlaying) await this.start()
      }
    } catch (e) {
      this.onError((e as Error).message)
    }
    this.save()
    this.onChange()
  }

  /** Move to a position that came from elsewhere (sync), without recording it as new progress. */
  async goto(trackIndex: number, time: number) {
    if (!this.book || trackIndex >= this.book.tracks.length) return
    try {
      if (trackIndex === this.trackIndex) await this.setTime(time)
      else await this.loadTrack(trackIndex, time)
    } catch (e) {
      this.onError((e as Error).message)
    }
    this.onChange()
  }

  skip(seconds: number) {
    return this.seek(this.position + seconds)
  }

  setRate(rate: number) {
    this.rate = rate
    this.audio.defaultPlaybackRate = this.audio.playbackRate = rate
    this.remote?.setRate(rate)
  }

  save(finished = false) {
    if (!this.book) return
    this.lastSave = Date.now()
    this.onProgress({
      bookId: this.book.id,
      trackIndex: this.trackIndex,
      time: this.time,
      position: this.position,
      duration: this.book.duration,
      updatedAt: Date.now(),
      finished,
    })
  }
}
