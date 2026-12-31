// An audiobook file (.m4b / .m4a) offered as a plain AAC stream that can start at any
// moment. The same as electron/aacview.cjs (the Windows program's copy), for the
// Android app, where the page does this work.
//
// Network speakers are bad at jumping around inside these files: a 13-hour book has
// an index of several megabytes, and a Sonos gives up before it has read it. So
// instead of asking the speaker to jump, the app reads the index itself and hands
// the speaker a stream that simply begins where playback should start. The sound
// is not re-encoded: each piece of audio gets a 7-byte label (ADTS) and goes out as is.

const MAX_INDEX = 96 * 1024 * 1024
const RUN = 768 * 1024

export interface AacView {
  /** The sample playing at this time, and the exact time it starts. */
  sampleAt(seconds: number): { index: number; time: number }
  /** Size in bytes of the stream that begins at sample `from`. */
  sizeFrom(from: number): number
  /** Bytes [start, end) of the stream that begins at sample `from`. */
  read(from: number, start: number, end: number): Promise<Uint8Array>
}

type Read = (start: number, end: number) => Promise<Uint8Array>

const u32 = (b: Uint8Array, p: number) => ((b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3]) >>> 0
const u64 = (b: Uint8Array, p: number) => u32(b, p) * 2 ** 32 + u32(b, p + 4)
const text = (b: Uint8Array, start: number, end: number) => String.fromCharCode(...b.subarray(start, end))

/** The view, or null when the file isn't AAC in an MP4 container. */
export async function openAacView(read: Read, size: number): Promise<AacView | null> {
  // Find the index ("moov") among the file's top-level parts.
  let moov: Uint8Array | null = null
  for (let pos = 0; pos + 8 <= size; ) {
    const head = await read(pos, Math.min(size, pos + 16))
    let length = u32(head, 0)
    const type = text(head, 4, 8)
    let headLength = 8
    if (length === 1) {
      length = u64(head, 8)
      headLength = 16
    } else if (length === 0) length = size - pos
    if (length < headLength) return null
    if (type === 'moov') {
      if (length > MAX_INDEX) return null
      moov = await readAll(read, pos + headLength, pos + length)
      break
    }
    pos += length
  }
  if (!moov) return null
  const m = moov

  /** The parts directly inside m[start..end), as {type, start, end} of their contents. */
  const parts = (start = 0, end = m.length) => {
    const out: { type: string; start: number; end: number }[] = []
    for (let p = start; p + 8 <= end; ) {
      let length = u32(m, p)
      let head = 8
      if (length === 1) {
        length = u64(m, p + 8)
        head = 16
      } else if (length === 0) length = end - p
      if (length < head || p + length > end) break
      out.push({ type: text(m, p + 4, p + 8), start: p + head, end: p + length })
      p += length
    }
    return out
  }
  const inside = (box: { start: number; end: number }, type: string) => parts(box.start, box.end).find(b => b.type === type)

  for (const trak of parts().filter(b => b.type === 'trak')) {
    const mdia = inside(trak, 'mdia')
    const hdlr = mdia && inside(mdia, 'hdlr')
    if (!mdia || !hdlr || text(m, hdlr.start + 8, hdlr.start + 12) !== 'soun') continue
    const mdhd = inside(mdia, 'mdhd')
    const minf = inside(mdia, 'minf')
    const stbl = minf && inside(minf, 'stbl')
    if (!mdhd || !stbl) continue
    const table = (type: string) => inside(stbl, type)
    const [stsd, stts, stsc, stsz] = ['stsd', 'stts', 'stsc', 'stsz'].map(table)
    const stco = table('stco')
    const co64 = table('co64')
    if (!stsd || !stts || !stsc || !stsz || !(stco || co64)) continue

    const timescale = u32(m, mdhd.start + (m[mdhd.start] === 1 ? 20 : 12))
    const config = aacConfig(m.subarray(stsd.start, stsd.end))
    if (!config || !timescale) return null

    // Sizes of every piece of audio ("sample").
    const uniform = u32(m, stsz.start + 4)
    const count = u32(m, stsz.start + 8)
    const sizeIn = uniform ? () => uniform : (i: number) => u32(m, stsz.start + 12 + i * 4)

    // Where each sample sits in the file: samples lie back to back inside chunks.
    const chunks = (stco || co64)!
    const chunkCount = u32(m, chunks.start + 4)
    const chunkAt = stco ? (c: number) => u32(m, stco.start + 8 + c * 4) : (c: number) => u64(m, co64!.start + 8 + c * 8)
    const runs = u32(m, stsc.start + 4)
    const offset = new Float64Array(count)
    /** cum[i]: bytes of stream before sample i (each sample plus its 7-byte label). */
    const cum = new Float64Array(count + 1)
    let sample = 0
    for (let r = 0; r < runs && sample < count; r++) {
      const first = u32(m, stsc.start + 8 + r * 12) - 1
      const perChunk = u32(m, stsc.start + 12 + r * 12)
      const next = r + 1 < runs ? u32(m, stsc.start + 8 + (r + 1) * 12) - 1 : chunkCount
      for (let c = first; c < next && sample < count; c++) {
        let at = chunkAt(c)
        for (let k = 0; k < perChunk && sample < count; k++, sample++) {
          const length = sizeIn(sample)
          if (length + 7 > 8191) return null // doesn't fit a label
          offset[sample] = at
          cum[sample + 1] = cum[sample] + length + 7
          at += length
        }
      }
    }
    if (sample < count) return null

    // How long each sample lasts.
    const spans: [number, number][] = []
    for (let i = 0, n = u32(m, stts.start + 4); i < n; i++) {
      spans.push([u32(m, stts.start + 8 + i * 8), u32(m, stts.start + 12 + i * 8)])
    }
    const sizeOf = (i: number) => cum[i + 1] - cum[i] - 7

    const sampleAt = (seconds: number) => {
      let ticks = Math.max(0, seconds) * timescale
      let index = 0
      let start = 0
      for (const [n, delta] of spans) {
        const steps = Math.min(n, Math.floor(ticks / delta))
        index += steps
        start += steps * delta
        ticks -= steps * delta
        if (steps < n) break
      }
      index = Math.min(index, count - 1)
      return { index, time: start / timescale }
    }

    const label2 = ((config.profile - 1) << 6) | (config.rate << 2) | (config.channels >> 2)

    async function readStream(from: number, start: number, end: number) {
      const a = cum[from] + start
      const b = Math.min(cum[from] + end, cum[count])
      if (a >= b) return new Uint8Array(0)
      // First sample that reaches past a.
      let lo = from
      let hi = count - 1
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (cum[mid + 1] > a) hi = mid
        else lo = mid + 1
      }
      const out: Uint8Array[] = []
      for (let i = lo; i < count && cum[i] < b; ) {
        // As many samples as lie back to back in the file, read in one go.
        let j = i
        while (j + 1 < count && cum[j + 1] < b && offset[j + 1] === offset[j] + sizeOf(j) && offset[j + 1] - offset[i] < RUN) j++
        const source = await read(offset[i], offset[j] + sizeOf(j))
        const framed = new Uint8Array(cum[j + 1] - cum[i])
        let w = 0
        let r = 0
        for (let k = i; k <= j; k++) {
          const length = sizeOf(k)
          const total = length + 7
          framed[w] = 0xff
          framed[w + 1] = 0xf1
          framed[w + 2] = label2
          framed[w + 3] = ((config!.channels & 3) << 6) | (total >> 11)
          framed[w + 4] = (total >> 3) & 0xff
          framed[w + 5] = ((total & 7) << 5) | 0x1f
          framed[w + 6] = 0xfc
          framed.set(source.subarray(r, r + length), w + 7)
          w += total
          r += length
        }
        out.push(framed.subarray(Math.max(0, a - cum[i]), Math.min(framed.length, b - cum[i])))
        i = j + 1
      }
      return concat(out)
    }

    return { sampleAt, sizeFrom: from => cum[count] - cum[from], read: readStream }
  }
  return null
}

function concat(parts: Uint8Array[]) {
  if (parts.length === 1) return parts[0]
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

async function readAll(read: Read, start: number, end: number) {
  const out: Uint8Array[] = []
  for (let pos = start; pos < end; pos += 1024 * 1024) out.push(await read(pos, Math.min(end, pos + 1024 * 1024)))
  return concat(out)
}

/** From the track's description: is it AAC, and with which settings? */
function aacConfig(stsd: Uint8Array) {
  if (text(stsd, 12, 16) !== 'mp4a') return null
  let at = -1
  for (let i = 16; i + 4 <= stsd.length; i++) {
    if (stsd[i] === 0x65 && stsd[i + 1] === 0x73 && stsd[i + 2] === 0x64 && stsd[i + 3] === 0x73) {
      at = i // "esds"
      break
    }
  }
  if (at < 0) return null
  let p = at + 8 // past the name and version
  const descriptor = () => {
    const tag = stsd[p++]
    let length = 0
    for (let i = 0; i < 4; i++) {
      const b = stsd[p++]
      length = (length << 7) | (b & 0x7f)
      if (!(b & 0x80)) break
    }
    return { tag, length }
  }
  if (descriptor().tag !== 3) return null
  const flags = stsd[p + 2]
  p += 3
  if (flags & 0x80) p += 2
  if (flags & 0x40) p += 1 + stsd[p]
  if (flags & 0x20) p += 2
  if (descriptor().tag !== 4) return null
  const codec = stsd[p]
  if (codec !== 0x40 && codec !== 0x67) return null // not AAC
  p += 13
  const info = descriptor()
  if (info.tag !== 5 || info.length < 2 || p + 2 > stsd.length) return null
  let type = stsd[p] >> 3
  const rate = ((stsd[p] & 7) << 1) | (stsd[p + 1] >> 7)
  const channels = (stsd[p + 1] >> 3) & 0xf
  // HE-AAC is ordinary AAC with extras a player finds by itself.
  if (type === 5 || type === 29) type = 2
  if (type < 1 || type > 4 || rate > 12 || channels < 1 || channels > 7) return null
  return { profile: type, rate, channels }
}
