// Playing on Wi-Fi speakers and TVs, for the Windows app.
//
// Two kinds of device are found on the home network:
//  - UPnP renderers (Sonos / IKEA Symfonisk and most network speakers), via SSDP
//  - Google Cast devices (Chromecast, Android TVs), via mDNS
// Either way the device fetches the audio itself, so this file also runs a small
// web server on the home network that hands out the book being played. The file's
// bytes come from the app's page (which holds the folder access), asked for in pieces.
const dgram = require('node:dgram')
const http = require('node:http')
const os = require('node:os')
const { openAacView } = require('./aacview.cjs')

const AVT = 'urn:schemas-upnp-org:service:AVTransport:1'
const RC = 'urn:schemas-upnp-org:service:RenderingControl:1'
const CHUNK = 512 * 1024
const POLL_MS = 1000

const xmlEsc = s => String(s).replace(/[<>&"']/g, c => `&#${c.charCodeAt(0)};`)
const xmlUnesc = s =>
  s.replace(/&(lt|gt|amp|quot|apos);/g, (_m, n) => ({ lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" })[n])
const tag = (xml, name) => {
  const m = new RegExp(`<(?:\\w+:)?${name}[^>]*>([\\s\\S]*?)</(?:\\w+:)?${name}>`).exec(xml)
  return m ? xmlUnesc(m[1].trim()) : undefined
}
const hms = seconds => {
  const s = Math.max(0, Math.floor(seconds))
  const two = n => String(n).padStart(2, '0')
  return `${Math.floor(s / 3600)}:${two(Math.floor((s % 3600) / 60))}:${two(s % 60)}`
}
const fromHms = text => {
  const parts = String(text || '').split(':').map(Number)
  return parts.length === 3 && parts.every(Number.isFinite) ? parts[0] * 3600 + parts[1] * 60 + parts[2] : 0
}

function request(url, options = {}, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { timeout: 6000, ...options }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', d => (text += d))
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    req.on('timeout', () => req.destroy(new Error('The device did not answer')))
    req.on('error', reject)
    req.end(body)
  })
}

/** This PC's address on the network the device is on. */
function localAddressFor(ip) {
  return new Promise(resolve => {
    const fallback = () =>
      Object.values(os.networkInterfaces())
        .flat()
        .find(i => i.family === 'IPv4' && !i.internal)?.address ?? '127.0.0.1'
    const s = dgram.createSocket('udp4')
    s.on('error', () => resolve(fallback()))
    s.connect(9, ip, () => {
      const { address } = s.address()
      s.close()
      resolve(address || fallback())
    })
  })
}

// ---------- UPnP (Sonos, IKEA Symfonisk, network speakers) ----------

class UpnpSession {
  constructor(device, emit) {
    this.device = device
    this.emit = emit
    this.url = ''
    this.base = 0
    this.recue = false
    this.wanted = false
    this.duration = 0
    this.pendingSeek = null
    this.wasPlaying = false
    this.lastTime = 0
    this.polls = 0
    this.volume = undefined
  }

  async soap(service, action, args = {}) {
    const type = service === 'rc' ? RC : AVT
    const control = service === 'rc' ? this.device.rcUrl : this.device.avtUrl
    const fields = Object.entries({ InstanceID: 0, ...args })
      .map(([k, v]) => `<${k}>${xmlEsc(v)}</${k}>`)
      .join('')
    const body =
      '<?xml version="1.0" encoding="utf-8"?>' +
      '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
      `<s:Body><u:${action} xmlns:u="${type}">${fields}</u:${action}></s:Body></s:Envelope>`
    const res = await request(
      control,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'text/xml; charset="utf-8"',
          SOAPACTION: `"${type}#${action}"`,
          'Content-Length': Buffer.byteLength(body),
        },
      },
      body,
    )
    if (res.status !== 200) {
      const code = tag(res.text, 'errorCode')
      throw new Error(`The speaker refused (${action}${code ? `, error ${code}` : ''})`)
    }
    return res.text
  }

  async open() {
    await this.soap('avt', 'GetTransportInfo') // is it there and listening?
    this.timer = setInterval(() => void this.poll(), POLL_MS)
  }

  /** One command at a time: the speaker gets confused by overlapping ones. */
  run(fn) {
    const result = (this.queue || Promise.resolve()).then(fn)
    this.queue = result.catch(() => {})
    return result
  }

  load(source, info) {
    return this.run(async () => {
      this.source = source
      this.info = info
      this.duration = info.duration
      this.wanted = false
      await this.cue(info.time)
    })
  }

  /** Point the speaker at the file, ready to play from this time. */
  async cue(time) {
    this.url = ''
    const { url, base } = this.source.from(time)
    const info = this.info
    // Sonos works out the details itself; other players want a description of the file.
    const meta = this.device.sonos
      ? ''
      : '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
        `<item id="0" parentID="-1" restricted="1"><dc:title>${xmlEsc(info.title)}</dc:title><dc:creator>${xmlEsc(info.author)}</dc:creator>` +
        `<upnp:class>object.item.audioItem.audioBook</upnp:class><res protocolInfo="http-get:*:${xmlEsc(info.type)}:*">${xmlEsc(url)}</res></item></DIDL-Lite>`
    await this.soap('avt', 'SetAVTransportURI', { CurrentURI: url, CurrentURIMetaData: meta })
    this.url = url
    this.base = base
    this.recue = false
    this.wasPlaying = false
    this.lastTime = time
    this.pendingSeek = null
    if (!this.source.streamed && time > 0) {
      // Some players only take a position once they are playing.
      try {
        await this.soap('avt', 'Seek', { Unit: 'REL_TIME', Target: hms(time) })
      } catch {
        this.pendingSeek = time
      }
    }
  }

  play() {
    return this.run(async () => {
      // A stream can't be picked up where it was paused: start a new one from that moment.
      if (this.recue) await this.cue(this.lastTime)
      await this.soap('avt', 'Play', { Speed: 1 })
      this.wanted = true
      for (let i = 0; this.pendingSeek != null && i < 6; i++) {
        await new Promise(r => setTimeout(r, 500))
        try {
          await this.soap('avt', 'Seek', { Unit: 'REL_TIME', Target: hms(this.pendingSeek) })
          this.pendingSeek = null
        } catch {
          /* not ready yet */
        }
      }
    })
  }

  pause() {
    return this.run(async () => {
      this.wanted = false
      await this.poll().catch(() => {}) // the exact moment, to continue from
      if (this.source?.streamed) this.recue = true
      await this.soap('avt', 'Pause').catch(() => this.soap('avt', 'Stop'))
      this.wasPlaying = false
      this.emit({ state: 'paused', time: this.lastTime, volume: this.volume, rate: 1 })
    })
  }

  seek(time) {
    return this.run(async () => {
      if (!this.source.streamed) return this.soap('avt', 'Seek', { Unit: 'REL_TIME', Target: hms(time) })
      // The stream starts wherever it is asked to: a jump is a new stream.
      const resume = this.wanted
      await this.cue(time)
      if (resume) await this.soap('avt', 'Play', { Speed: 1 })
    })
  }

  setVolume(level) {
    this.volume = level
    return this.soap('rc', 'SetVolume', { Channel: 'Master', DesiredVolume: Math.round(level * 100) })
  }

  setRate() {
    /* these players only do normal speed */
  }

  async poll() {
    if (this.polling || !this.url || this.recue) return
    this.polling = true
    const url = this.url
    try {
      const transport = tag(await this.soap('avt', 'GetTransportInfo'), 'CurrentTransportState')
      const info = await this.soap('avt', 'GetPositionInfo')
      const playingUrl = tag(info, 'TrackURI')
      // Something else (the Sonos app, Spotify) started playing on the speaker.
      if (playingUrl && /^https?:|^x-/.test(playingUrl) && !playingUrl.includes(this.token)) {
        return this.emit({ state: 'closed', time: this.lastTime })
      }
      if (this.polls++ % 3 === 0) {
        const v = Number(tag(await this.soap('rc', 'GetVolume', { Channel: 'Master' }), 'CurrentVolume'))
        if (Number.isFinite(v)) this.volume = v / 100
      }
      if (this.url !== url) return // pointed somewhere else meanwhile
      let time = (this.base || 0) + fromHms(tag(info, 'RelTime'))
      let state =
        transport === 'PLAYING' ? 'playing' : transport === 'TRANSITIONING' ? 'buffering' : 'paused'
      if (transport === 'STOPPED' && this.wasPlaying && this.duration && this.lastTime >= this.duration - 5) {
        state = 'ended'
      }
      if (transport === 'STOPPED' || this.recue) time = this.lastTime // stopping resets the speaker's clock
      this.wasPlaying = transport === 'PLAYING' || (transport === 'TRANSITIONING' && this.wasPlaying)
      this.lastTime = time
      this.emit({ state, time, volume: this.volume, rate: 1 })
      this.failures = 0
    } catch {
      if ((this.failures = (this.failures || 0) + 1) >= 5) this.emit({ state: 'closed', time: this.lastTime })
    } finally {
      this.polling = false
    }
  }

  async close(stop) {
    clearInterval(this.timer)
    if (stop && this.url) await this.soap('avt', 'Stop').catch(() => {})
    this.url = ''
  }
}

// ---------- Google Cast (Chromecast, TVs) ----------

class CastSession {
  constructor(device, emit) {
    this.device = device
    this.emit = emit
    this.volume = undefined
  }

  call(target, method, ...args) {
    return new Promise((resolve, reject) =>
      target[method](...args, (err, result) => (err ? reject(new Error(err.message || String(err))) : resolve(result))),
    )
  }

  open() {
    const { Client, DefaultMediaReceiver } = require('castv2-client')
    this.client = new Client()
    return new Promise((resolve, reject) => {
      const fail = err => {
        reject(new Error(err?.message || 'Could not connect to the TV'))
        this.closed()
      }
      this.client.on('error', fail)
      this.client.connect({ host: this.device.host, port: this.device.port }, async () => {
        try {
          this.player = await this.call(this.client, 'launch', DefaultMediaReceiver)
          this.player.on('status', s => this.report(s))
          this.player.on('close', () => this.closed())
          this.client.on('status', s => {
            if (typeof s?.volume?.level === 'number') this.volume = s.volume.muted ? 0 : s.volume.level
          })
          this.timer = setInterval(() => {
            if (this.loaded) this.player.getStatus((_err, s) => s && this.report(s))
          }, POLL_MS)
          resolve()
        } catch (e) {
          fail(e)
        }
      })
    })
  }

  closed() {
    if (this.done) return
    this.done = true
    clearInterval(this.timer)
    this.emit({ state: 'closed', time: this.lastTime || 0 })
    try {
      this.client.close()
    } catch {
      /* already gone */
    }
  }

  report(s) {
    if (this.done || !s) return
    const state =
      s.playerState === 'PLAYING'
        ? 'playing'
        : s.playerState === 'BUFFERING'
          ? 'buffering'
          : s.playerState === 'IDLE' && s.idleReason === 'FINISHED'
            ? 'ended'
            : 'paused'
    if (s.playerState === 'IDLE' && state !== 'ended') return // between files
    this.lastTime = s.currentTime || 0
    this.emit({ state, time: this.lastTime, volume: this.volume, rate: s.playbackRate || 1 })
  }

  async load(source, info) {
    const { url } = source.from(0)
    this.loaded = false
    await this.call(
      this.player,
      'load',
      {
        contentId: url,
        contentType: info.type,
        streamType: 'BUFFERED',
        metadata: { type: 0, metadataType: 0, title: info.title, subtitle: info.author },
      },
      { autoplay: false, currentTime: info.time },
    )
    this.loaded = true
  }

  play() {
    return this.call(this.player, 'play')
  }

  pause() {
    return this.call(this.player, 'pause')
  }

  seek(time) {
    return this.call(this.player, 'seek', time)
  }

  setVolume(level) {
    this.volume = level
    return this.call(this.client, 'setVolume', { level, muted: false })
  }

  setRate(rate) {
    if (!this.loaded) return
    try {
      this.player.media.sessionRequest({ type: 'SET_PLAYBACK_RATE', playbackRate: rate }, () => {})
    } catch {
      /* this TV can't change speed */
    }
  }

  async close(stop) {
    if (this.done) return
    this.done = true
    clearInterval(this.timer)
    if (stop && this.loaded) await this.call(this.player, 'stop').catch(() => {})
    try {
      this.client.close()
    } catch {
      /* already gone */
    }
  }
}

// ---------- finding devices, serving the file, and the app's requests ----------

/**
 * @param ipcMain Electron's ipcMain
 * @param allowed (event) => boolean: whether the request comes from the app's own page
 */
function setupCast(ipcMain, allowed) {
  /** id -> device (with private connection details) */
  const devices = new Map()
  let page = null // the webContents to report to
  let session = null
  let item = null // { token, size, type } the file being served
  let server = null
  let nextRead = 1
  let viewCache = null // the last audiobook's index, kept for the next jump or chapter
  const reads = new Map()

  const publicList = () =>
    [...devices.values()]
      .map(({ id, name, kind, icon }) => ({ id, name, kind, icon }))
      .sort((a, b) => a.name.localeCompare(b.name))
  const tell = (channel, data) => {
    if (page && !page.isDestroyed()) page.send(channel, data)
  }
  const found = device => {
    devices.set(device.id, { ...device, seen: Date.now() })
    tell('cast:devices', publicList())
  }

  // --- SSDP: UPnP players ---
  async function describe(location) {
    const { text } = await request(location)
    if (!text.includes(AVT)) return
    const control = type => {
      for (const m of text.matchAll(/<service>([\s\S]*?)<\/service>/g)) {
        if (m[1].includes(type)) return new URL(tag(m[1], 'controlURL'), location).href
      }
    }
    const avtUrl = control(AVT)
    if (!avtUrl) return
    const maker = tag(text, 'manufacturer') || ''
    const name = tag(text, 'roomName') || tag(text, 'friendlyName') || 'Speaker'
    found({
      id: `upnp:${tag(text, 'UDN') || location}`,
      name,
      kind: 'upnp',
      icon: /tv|television/i.test(`${name} ${tag(text, 'modelName')} ${tag(text, 'modelDescription')}`) ? 'tv' : 'speaker',
      sonos: /sonos/i.test(maker),
      host: new URL(location).hostname,
      avtUrl,
      rcUrl: control(RC),
    })
  }

  function searchUpnp() {
    const described = new Set()
    const query = `M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${AVT}\r\n\r\n`
    for (const iface of Object.values(os.networkInterfaces()).flat()) {
      if (iface.family !== 'IPv4' || iface.internal) continue
      const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true })
      socket.on('error', () => {})
      socket.on('message', msg => {
        const location = /^location:\s*(\S+)/im.exec(msg.toString())?.[1]
        if (!location || described.has(location)) return
        described.add(location)
        describe(location).catch(() => {})
      })
      socket.bind(0, iface.address, () => {
        const send = () => socket.send(query, 1900, '239.255.255.250', () => {})
        send()
        setTimeout(send, 600)
        setTimeout(() => socket.close(), 4500)
      })
    }
  }

  // --- mDNS: Google Cast ---
  let browser = null
  function searchCast() {
    try {
      if (browser) return browser.update()
      const { Bonjour } = require('bonjour-service')
      browser = new Bonjour().find({ type: 'googlecast' }, service => {
        const host = service.addresses?.find(a => /^\d+\.\d+\.\d+\.\d+$/.test(a)) || service.referer?.address
        if (!host) return
        found({
          id: `cast:${service.txt?.id || service.name}`,
          name: service.txt?.fn || service.name,
          kind: 'cast',
          icon: 'tv',
          host,
          port: service.port || 8009,
        })
      })
    } catch {
      /* no Cast search on this PC; speakers still work */
    }
  }

  function scan() {
    // Forget devices that stopped answering a while ago.
    for (const [id, d] of devices) {
      if (Date.now() - d.seen > 180000 && session?.device.id !== id) devices.delete(id)
    }
    searchUpnp()
    searchCast()
  }

  // --- the file, served to the device ---
  function readFromPage(token, start, end) {
    return new Promise((resolve, reject) => {
      const id = nextRead++
      const timer = setTimeout(() => {
        reads.delete(id)
        reject(new Error('timeout'))
      }, 20000)
      reads.set(id, data => {
        clearTimeout(timer)
        reads.delete(id)
        if (data) resolve(Buffer.from(data.buffer ?? data, data.byteOffset ?? 0, data.byteLength))
        else reject(new Error('unreadable'))
      })
      tell('cast:read', { id, token, start, end })
    })
  }

  async function serve(req, res) {
    const [, token, from] = /^\/m\/([\w-]+)\/(?:(\d+)\/)?/.exec(req.url || '') || []
    if (!item || token !== item.token || !['GET', 'HEAD'].includes(req.method) || (from && !item.view)) {
      res.writeHead(404).end()
      return
    }
    // Either the file as it is, or (with a number in the address) the stream starting at that sample.
    const view = from ? item.view : null
    const size = view ? view.sizeFrom(Number(from)) : item.size
    const type = view ? 'audio/aac' : item.type
    const readPart = view ? (a, b) => view.read(Number(from), a, b) : (a, b) => readFromPage(token, a, b)
    let start = 0
    let end = size - 1
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '')
    if (range && (range[1] || range[2])) {
      if (range[1]) {
        start = Number(range[1])
        if (range[2]) end = Math.min(end, Number(range[2]))
      } else start = Math.max(0, size - Number(range[2]))
      if (start > end || start >= size) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}` }).end()
        return
      }
    }
    res.writeHead(range ? 206 : 200, {
      'Content-Type': type,
      'Content-Length': end - start + 1,
      'Accept-Ranges': 'bytes',
      ...(range ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
      'transferMode.dlna.org': 'Streaming',
      'Access-Control-Allow-Origin': '*',
    })
    if (req.method === 'HEAD') return void res.end()
    let gone = false
    res.on('close', () => (gone = true))
    try {
      for (let pos = start; pos <= end && !gone; ) {
        const chunk = await readPart(pos, Math.min(pos + CHUNK, end + 1))
        if (!chunk.length) break
        pos += chunk.length
        if (!res.write(chunk) && !gone) {
          await new Promise(done => {
            res.once('drain', done)
            res.once('close', done)
          })
        }
      }
      res.end()
    } catch {
      res.destroy()
    }
  }

  function startServer() {
    if (server) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const s = http.createServer((req, res) => void serve(req, res))
      s.on('error', reject)
      s.listen(0, '0.0.0.0', () => {
        server = s
        resolve()
      })
    })
  }

  async function closeSession(stop) {
    const old = session
    session = null
    item = null
    if (old) await old.close(stop).catch(() => {})
  }

  // --- requests from the app's page ---
  const handle = (channel, fn) =>
    ipcMain.handle(channel, (event, ...args) => {
      if (!allowed(event)) throw new Error('Not allowed')
      page = event.sender
      return fn(...args)
    })

  handle('cast:scan', () => {
    scan()
    return publicList()
  })

  handle('cast:open', async id => {
    const device = devices.get(id)
    if (!device) throw new Error('That device is no longer on the network')
    await closeSession(true)
    await startServer()
    const mine = new (device.kind === 'cast' ? CastSession : UpnpSession)(device, status => {
      if (session !== mine) return
      if (status.state === 'closed') void closeSession(false)
      tell('cast:status', status)
    })
    session = mine
    try {
      await mine.open()
    } catch (e) {
      if (session === mine) await closeSession(false)
      throw e
    }
  })

  handle('cast:load', async info => {
    if (!session) throw new Error('Not connected to a speaker')
    const types = { mp3: 'audio/mpeg', m4b: 'audio/mp4', m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg' }
    const type = types[info.ext] || info.type || 'audio/mpeg'
    // Speakers judge a file by its name: an audiobook (.m4b) is offered as plain .m4a.
    const ext = info.ext === 'm4b' ? 'm4a' : /^\w{2,5}$/.test(info.ext) ? info.ext : 'mp3'
    const mine = session
    item = { token: info.token, size: info.size, type, view: null }
    mine.token = info.token
    // A Sonos can't jump around in a long audiobook file, so it gets a stream that
    // starts at the right moment instead (see aacview.cjs).
    if (mine.device.sonos && ['m4b', 'm4a', 'mp4'].includes(info.ext)) {
      const key = `${info.size}|${info.duration}|${info.title}`
      if (viewCache?.key !== key) {
        const view = await openAacView((a, b) => readFromPage(item.token, a, b), info.size).catch(() => null)
        viewCache = { key, view }
      }
      if (session !== mine || item.token !== info.token) return // moved on meanwhile
      item.view = viewCache.view
    }
    const address = await localAddressFor(mine.device.host)
    const host = `${address}:${server.address().port}/m/${info.token}`
    const view = item.view
    const source = view
      ? {
          streamed: true,
          from(time) {
            const at = view.sampleAt(time)
            return { url: `aac://${host}/${at.index}/audio.aac`, base: at.time }
          },
        }
      : { streamed: false, from: () => ({ url: `http://${host}/audio.${ext}`, base: 0 }) }
    await mine.load(source, { ...info, type })
  })

  handle('cast:cmd', async (name, value) => {
    if (!session) throw new Error('Not connected to a speaker')
    if (name === 'play') await session.play()
    else if (name === 'pause') await session.pause()
    else if (name === 'seek') await session.seek(Number(value) || 0)
    else if (name === 'volume') await session.setVolume(Math.min(1, Math.max(0, Number(value) || 0)))
    else if (name === 'rate') session.setRate(Number(value) || 1)
  })

  handle('cast:close', () => closeSession(true))

  ipcMain.on('cast:data', (event, id, data) => {
    if (allowed(event)) reads.get(id)?.(data)
  })

  return { stop: () => closeSession(true), devices }
}

module.exports = { setupCast }
