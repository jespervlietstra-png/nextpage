import type { RealtimeChannel, SupabaseClient } from '@supabase/supabase-js'

/**
 * Sends books straight from one of the user's devices to another over WebRTC.
 * The account is only used so the devices can find each other and agree on a
 * connection (a few small messages); the audio itself never touches a server.
 */

export interface SharedBook {
  id: string
  title: string
  author: string
  /** Bytes, all files together. */
  size: number
  duration: number
}

export interface Device {
  id: string
  name: string
  books: SharedBook[]
  /** App version on that device; missing on versions from before this was added. */
  version?: string
}

export interface Activity {
  bookId: string
  title: string
  direction: 'send' | 'receive'
  /** Name of the device at the other end. */
  peer: string
  /** 0..1 */
  fraction: number
  state: 'active' | 'done' | 'error'
  error?: string
}

/** What a device is playing, shared so the others can show it and control it. */
export interface NowPlaying {
  bookId: string
  title: string
  author: string
  trackIndex: number
  /** Seconds into the current file. */
  time: number
  /** Seconds into the whole book. */
  position: number
  playing: boolean
  rate: number
  /** When playback last started on that device (its own clock); the latest one keeps playing. */
  since: number
  /** The speaker or TV it plays on, when not on the device itself. */
  output: string | null
}

/** A Wi-Fi speaker or TV a device can play on (only the Windows program has them). */
export interface Speaker {
  id: string
  name: string
  kind: string
  icon: string
}

export interface DeviceNow {
  /** Null when nothing is open, or while the device only shows what another one plays. */
  now: NowPlaying | null
  speakers: Speaker[]
}

/** Remote control of another device's playback. */
export type Command =
  | { cmd: 'play' | 'pause' | 'scan' }
  | { cmd: 'seek'; position: number }
  | { cmd: 'rate'; rate: number }
  | { cmd: 'output'; output: string }
  /** Start playing this book here, from this position (optionally on one of this device's speakers). */
  | { cmd: 'take'; bookId: string; position: number; playing: boolean; output?: string }

/** Where an arriving book's files are written. */
export interface IncomingBook {
  file(name: string, size: number): Promise<{ write(data: ArrayBuffer): void; close(): Promise<void> }>
  /** Throw the partial book away. */
  abort(): Promise<void>
}

export interface TransferHost {
  deviceId: string
  deviceName: string
  /** Books on this device that can be sent. */
  books(): SharedBook[]
  /** The files of a local book, in order (audio first), or null if it isn't here. */
  filesOf(bookId: string): Promise<{ name: string; file: File }[] | null>
  /** Open storage for a book that is about to arrive. */
  receive(book: { title: string; files: number }): Promise<IncomingBook>
  onDevices(devices: Device[]): void
  onActivity(activity: Activity): void
  /** Connection to the account's device channel: 'connecting', 'connected' or an error text. */
  onStatus?(status: string): void
  /** What this device plays, for a device that just came online. */
  nowState?(): DeviceNow
  /** Another device reports what it plays. */
  onNow?(from: string, name: string, state: DeviceNow): void
  /** Another device presses a button of this one. */
  onCommand?(from: string, command: Command): void
}

type Signal =
  | { t: 'hello'; from: string }
  | { t: 'library'; from: string; name: string; books: SharedBook[]; version?: string }
  | { t: 'offer'; from: string; to: string; id: string; bookId: string; sdp: string }
  | { t: 'answer'; from: string; to: string; id: string; sdp: string }
  | { t: 'refuse'; from: string; to: string; id: string; reason: string }
  | { t: 'now'; from: string; name: string; state: DeviceNow }
  | { t: 'cmd'; from: string; to: string; command: Command }

type Control =
  | { t: 'meta'; title: string; total: number; files: number }
  | { t: 'file'; name: string; size: number }
  | { t: 'end' }
  | { t: 'done' }
  | { t: 'error'; message: string }

const RTC_CONFIG: RTCConfiguration = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] }
const CHUNK = 64 * 1024
const BUFFER_HIGH = 4 * 1024 * 1024
const BUFFER_LOW = 1024 * 1024
const MAX_SHARED_BOOKS = 300

/** Wait until the connection has collected its network addresses, so one message carries them all. */
function iceGathered(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise(resolve => {
    const timer = setTimeout(resolve, 3000)
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState === 'complete') {
        clearTimeout(timer)
        resolve()
      }
    })
  })
}

export class Transfer {
  private channel: RealtimeChannel | null = null
  private devices = new Map<string, Device>()
  private answers = new Map<string, (signal: Signal) => void>()
  private connections = new Set<RTCPeerConnection>()

  constructor(
    private client: SupabaseClient,
    private userId: string,
    private host: TransferHost,
  ) {}

  async start() {
    await this.client.realtime.setAuth()
    // Private channel: the database only lets this user's own sessions join it.
    const channel = this.client.channel(`transfer:${this.userId}`, {
      config: { private: true, broadcast: { self: false }, presence: { key: this.host.deviceId } },
    })
    this.channel = channel
    channel.on('broadcast', { event: 'signal' }, ({ payload }) => void this.onSignal(payload as Signal))
    channel.on('presence', { event: 'sync' }, () => {
      // Forget devices that went offline.
      const online = new Set(Object.keys(channel.presenceState()))
      let changed = false
      for (const id of this.devices.keys()) {
        if (!online.has(id)) {
          this.devices.delete(id)
          changed = true
        }
      }
      if (changed) this.emitDevices()
    })
    this.host.onStatus?.('connecting')
    channel.subscribe((status, err) => {
      if (status !== 'SUBSCRIBED') {
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT')
          this.host.onStatus?.(`can't connect (${err?.message || status.toLowerCase()})`)
        else if (status === 'CLOSED') this.host.onStatus?.('disconnected')
        return
      }
      this.host.onStatus?.('connected')
      void channel.track({ name: this.host.deviceName })
      this.signal({ t: 'hello', from: this.host.deviceId })
      this.announce()
      this.shareNow()
    })
  }

  /** Tell the other devices what plays here. Call again whenever it changes. */
  shareNow(state = this.host.nowState?.()) {
    if (state) this.signal({ t: 'now', from: this.host.deviceId, name: this.host.deviceName, state })
  }

  /** Press a button of another device. */
  command(to: string, command: Command) {
    this.signal({ t: 'cmd', from: this.host.deviceId, to, command })
  }

  stop() {
    for (const pc of this.connections) pc.close()
    this.connections.clear()
    if (this.channel) void this.client.removeChannel(this.channel)
    this.channel = null
    this.devices.clear()
    this.emitDevices()
  }

  /** Tell the other devices which books are here. Call again when the library changes. */
  announce() {
    this.signal({
      t: 'library',
      from: this.host.deviceId,
      name: this.host.deviceName,
      books: this.host.books().slice(0, MAX_SHARED_BOOKS),
      version: __APP_VERSION__,
    })
  }

  private signal(signal: Signal) {
    void this.channel?.send({ type: 'broadcast', event: 'signal', payload: signal })
  }

  private emitDevices() {
    this.host.onDevices([...this.devices.values()])
  }

  private async onSignal(signal: Signal) {
    if (signal.from === this.host.deviceId) return
    if (signal.t === 'hello') {
      this.announce()
      this.shareNow()
    } else if (signal.t === 'library') {
      this.devices.set(signal.from, { id: signal.from, name: signal.name, books: signal.books, version: signal.version })
      this.emitDevices()
    } else if (signal.t === 'now') {
      this.host.onNow?.(signal.from, signal.name, signal.state)
    } else if (signal.to !== this.host.deviceId) {
      return
    } else if (signal.t === 'cmd') {
      this.host.onCommand?.(signal.from, signal.command)
    } else if (signal.t === 'offer') {
      await this.serve(signal)
    } else {
      this.answers.get(signal.id)?.(signal)
    }
  }

  private track(pc: RTCPeerConnection) {
    this.connections.add(pc)
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'closed' || pc.connectionState === 'failed') this.connections.delete(pc)
    })
  }

  // ---------- receiving ----------

  /** Fetch a book from another device into this app's storage. Resolves when it is complete. */
  async download(deviceId: string, book: SharedBook): Promise<void> {
    const peer = this.devices.get(deviceId)?.name ?? 'other device'
    const report = (fraction: number, state: Activity['state'], error?: string) =>
      this.host.onActivity({ bookId: book.id, title: book.title, direction: 'receive', peer, fraction, state, error })
    report(0, 'active')

    const pc = new RTCPeerConnection(RTC_CONFIG)
    this.track(pc)
    const id = crypto.randomUUID()
    let incoming: IncomingBook | null = null

    try {
      const dc = pc.createDataChannel('book')
      dc.binaryType = 'arraybuffer'

      const finished = new Promise<void>((resolve, reject) => {
        let sink: Awaited<ReturnType<IncomingBook['file']>> | null = null
        let total = 0
        let received = 0
        let done = false
        let lastReport = 0
        // Messages are handled strictly one after another, since opening and closing files is async.
        let queue: Promise<void> = Promise.resolve()

        const handle = async (data: string | ArrayBuffer) => {
          if (typeof data !== 'string') {
            if (!sink) throw new Error('Unexpected data from the other device')
            sink.write(data)
            received += data.byteLength
            if (received - lastReport > 1024 * 1024 || received === total) {
              lastReport = received
              report(total ? Math.min(1, received / total) : 0, 'active')
            }
            return
          }
          const msg = JSON.parse(data) as Control
          if (msg.t === 'meta') {
            total = msg.total
            incoming = await this.host.receive({ title: msg.title, files: msg.files })
          } else if (msg.t === 'file') {
            if (!incoming) throw new Error('Unexpected file from the other device')
            sink = await incoming.file(msg.name, msg.size)
          } else if (msg.t === 'end') {
            await sink?.close()
            sink = null
          } else if (msg.t === 'done') {
            done = true
            resolve()
          } else if (msg.t === 'error') {
            throw new Error(msg.message)
          }
        }

        dc.onmessage = event => {
          queue = queue.then(() => handle(event.data)).catch(reject)
        }
        const lost = () => {
          if (!done) void queue.then(() => reject(new Error('The connection to the other device was lost')))
        }
        dc.onclose = lost
        pc.addEventListener('connectionstatechange', () => {
          if (pc.connectionState === 'failed') lost()
        })
      })

      await pc.setLocalDescription(await pc.createOffer())
      await iceGathered(pc)
      const answer = await new Promise<Signal>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${peer} did not respond. Is the app open there?`)), 20000)
        this.answers.set(id, signal => {
          clearTimeout(timer)
          resolve(signal)
        })
        this.signal({
          t: 'offer',
          from: this.host.deviceId,
          to: deviceId,
          id,
          bookId: book.id,
          sdp: pc.localDescription!.sdp,
        })
      })
      if (answer.t === 'refuse') throw new Error(answer.reason)
      if (answer.t !== 'answer') throw new Error('Unexpected reply from the other device')
      await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp })

      // A connection that never forms (e.g. very strict networks) shouldn't hang forever.
      const connectTimer = setTimeout(() => {
        if (pc.connectionState !== 'connected') pc.close()
      }, 30000)
      try {
        await Promise.race([
          finished,
          new Promise<never>((_, reject) =>
            pc.addEventListener('connectionstatechange', () => {
              if (pc.connectionState === 'closed' && dc.readyState !== 'open')
                reject(new Error(`Couldn't connect to ${peer}. Are both devices on the same Wi-Fi?`))
            }),
          ),
        ])
      } finally {
        clearTimeout(connectTimer)
      }
      report(1, 'done')
    } catch (e) {
      await (incoming as IncomingBook | null)?.abort()
      report(0, 'error', (e as Error).message)
      throw e
    } finally {
      this.answers.delete(id)
      pc.close()
    }
  }

  // ---------- sending ----------

  private async serve(offer: Extract<Signal, { t: 'offer' }>) {
    const reply = { from: this.host.deviceId, to: offer.from, id: offer.id }
    // Getting the files may first reconnect the folder, which can change the book list.
    let files: { name: string; file: File }[] | null = null
    let reason = `That book is no longer on your ${this.host.deviceName}. Reopen the app there to refresh its library.`
    try {
      files = await this.host.filesOf(offer.bookId)
    } catch (e) {
      reason = (e as Error).message || reason
    }
    const book = this.host.books().find(b => b.id === offer.bookId)
    if (!files || !book) {
      // The sender's app version helps tell old and new behaviour apart.
      this.signal({ t: 'refuse', ...reply, reason: `${reason} (app version there: ${__APP_VERSION__})` })
      return
    }
    const peer = this.devices.get(offer.from)?.name ?? 'other device'
    const report = (fraction: number, state: Activity['state'], error?: string) =>
      this.host.onActivity({ bookId: book.id, title: book.title, direction: 'send', peer, fraction, state, error })

    const pc = new RTCPeerConnection(RTC_CONFIG)
    this.track(pc)
    pc.ondatachannel = ({ channel: dc }) => {
      dc.binaryType = 'arraybuffer'
      const run = () =>
        this.sendFiles(dc, book.title, files, fraction => report(fraction, 'active'))
          .then(() => report(1, 'done'))
          .catch(e => {
            report(0, 'error', (e as Error).message)
            if (dc.readyState === 'open') dc.send(JSON.stringify({ t: 'error', message: 'Sending failed' }))
          })
      if (dc.readyState === 'open') void run()
      else dc.onopen = () => void run()
      // The receiver closes the connection once it has everything.
      dc.onclose = () => pc.close()
    }
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: offer.sdp })
      await pc.setLocalDescription(await pc.createAnswer())
      await iceGathered(pc)
      this.signal({ t: 'answer', ...reply, sdp: pc.localDescription!.sdp })
    } catch {
      pc.close()
      this.signal({ t: 'refuse', ...reply, reason: 'The other device could not set up a connection' })
    }
  }

  private async sendFiles(
    dc: RTCDataChannel,
    title: string,
    files: { name: string; file: File }[],
    onProgress: (fraction: number) => void,
  ) {
    const total = files.reduce((n, f) => n + f.file.size, 0)
    const send = async (data: string | ArrayBuffer) => {
      if (dc.readyState !== 'open') throw new Error('The connection to the other device was lost')
      // Don't read the file faster than the network can take it.
      if (dc.bufferedAmount > BUFFER_HIGH) {
        dc.bufferedAmountLowThreshold = BUFFER_LOW
        await new Promise<void>(resolve => {
          dc.onbufferedamountlow = () => resolve()
          dc.addEventListener('close', () => resolve(), { once: true })
        })
      }
      if (typeof data === 'string') dc.send(data)
      else dc.send(data)
    }
    const control = (c: Control) => send(JSON.stringify(c))

    let sent = 0
    let lastReport = 0
    // `files` counts the audio files only; a cover image may follow them.
    const audio = files.filter(f => /\.(mp3|m4b|m4a|aac|ogg|oga|opus|flac|wav)$/i.test(f.name)).length
    await control({ t: 'meta', title, total, files: audio })
    for (const { name, file } of files) {
      await control({ t: 'file', name, size: file.size })
      for (let offset = 0; offset < file.size; offset += CHUNK) {
        await send(await file.slice(offset, offset + CHUNK).arrayBuffer())
        sent += Math.min(CHUNK, file.size - offset)
        if (sent - lastReport > 1024 * 1024) {
          lastReport = sent
          onProgress(total ? sent / total : 1)
        }
      }
      await control({ t: 'end' })
    }
    await control({ t: 'done' })
  }
}
