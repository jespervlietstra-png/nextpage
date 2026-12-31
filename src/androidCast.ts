// Wi-Fi speakers in the Android app. It offers the same interface as the Windows
// program (electron/preload.cjs), so the player code is shared. The app finds and
// controls the speaker and runs the little web server it fetches the book from
// (android/…/Speakers.java); the page holds the files, so the server asks the page
// for each piece. For a Sonos and an .m4b the page serves a stream that starts at
// the wanted moment (aacView.ts).

import { openAacView, type AacView } from './aacView'
import { inAndroidApp, onAndroidMessage, postBytesToAndroid, postToAndroid } from './androidBridge'

interface Item {
  token: string
  file: Blob
  view: AacView | null
}

/** The speaker interface of the Windows program, implemented by the Android app; undefined elsewhere. */
export function androidSpeakers() {
  if (!inAndroidApp) return undefined

  let nextRequest = 1
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>()
  let onDevices: (list: unknown[]) => void = () => {}
  let onStatus: (status: unknown) => void = () => {}
  let item: Item | null = null
  /** The audiobook index from the last load, kept for the next jump or chapter. */
  let viewCache: { key: string; view: AacView | null } | null = null

  const request = (op: string, args: object = {}) =>
    new Promise<any>((resolve, reject) => {
      const req = nextRequest++
      pending.set(req, { resolve, reject })
      postToAndroid({ ...args, type: 'cast', op, req })
    })

  const readRaw = async (file: Blob, start: number, end: number) => new Uint8Array(await file.slice(start, end).arrayBuffer())

  onAndroidMessage(async m => {
    if (m.cast === 'reply') {
      const p = pending.get(m.req)
      pending.delete(m.req)
      if (m.ok) p?.resolve(m.result)
      else p?.reject(new Error(m.error || 'The speaker didn’t answer'))
    } else if (m.cast === 'devices') {
      onDevices(m.list)
    } else if (m.cast === 'status') {
      onStatus(m.status)
    } else if (m.ask) {
      // The app's web server needs part of the book (or its stream) for the speaker.
      const answer = (data: object) => postToAndroid({ type: 'castAnswer', id: m.id, ...data })
      const it = item
      if (!it || it.token !== m.token) return answer({ error: 'gone' })
      try {
        if (m.ask === 'cue') {
          if (!it.view) return answer({ error: 'not a stream' })
          const at = it.view.sampleAt(m.time)
          answer({ index: at.index, base: at.time, size: it.view.sizeFrom(at.index) })
        } else if (m.ask === 'size') {
          answer({ size: it.view ? it.view.sizeFrom(m.from) : it.file.size })
        } else if (m.ask === 'read') {
          const bytes = m.from >= 0 && it.view ? await it.view.read(m.from, m.start, m.end) : await readRaw(it.file, m.start, m.end)
          if (m.binary) {
            // [id: 4 bytes][the data]
            const out = new Uint8Array(4 + bytes.length)
            new DataView(out.buffer).setUint32(0, m.id)
            out.set(bytes, 4)
            postBytesToAndroid(out.buffer)
          } else {
            let text = ''
            for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
            answer({ b64: btoa(text) })
          }
        }
      } catch (e) {
        answer({ error: (e as Error).message || 'unreadable' })
      }
    }
  })

  return {
    version: 1,
    scan: () => request('scan'),
    /** Test versions of the app only: a (pretend) speaker at a known address. */
    add: (location: string) => request('add', { location }),
    onDevices: (callback: (list: unknown[]) => void) => void (onDevices = callback),
    onStatus: (callback: (status: unknown) => void) => void (onStatus = callback),
    async open(id: string) {
      item = null
      await request('open', { id })
    },
    async load(file: Blob, info: { ext: string; title: string; author: string; time: number; duration: number }) {
      const token = crypto.randomUUID()
      const it: Item = { token, file, view: null }
      item = it
      // A Sonos can't jump around in a long audiobook file, so it gets a stream
      // that starts at the right moment instead.
      const { sonos } = await request('kind')
      if (sonos && ['m4b', 'm4a', 'mp4'].includes(info.ext)) {
        const key = `${file.size}|${info.duration}|${info.title}`
        if (viewCache?.key !== key) {
          const view = await openAacView((a, b) => readRaw(file, a, b), file.size).catch(() => null)
          viewCache = { key, view }
        }
        if (item !== it) return // moved on meanwhile
        it.view = viewCache.view
      }
      await request('load', { ...info, token, size: file.size, mime: file.type, streamed: !!it.view })
    },
    command: (name: string, value?: number) => request('command', { name, value }),
    async close() {
      item = null
      await request('close')
    },
  }
}
