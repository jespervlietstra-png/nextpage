// Development only: a stand-in for Supabase Realtime that links this browser's tabs
// through a BroadcastChannel, so two dev tabs (?device=a, ?device=b) can act as two
// devices without signing in. Only the parts transfer.ts uses are here.

type Handler = (message: { payload: unknown }) => void

export function fakeRealtimeClient() {
  const bus = new BroadcastChannel('nextpage-dev-realtime')
  const channels: FakeChannel[] = []

  class FakeChannel {
    private broadcast = new Map<string, Handler>()
    private presenceSync: (() => void) | null = null
    private others = new Map<string, number>()
    private key: string
    private timer = 0

    constructor(opts: { config?: { presence?: { key?: string } } }) {
      this.key = opts.config?.presence?.key ?? crypto.randomUUID()
      channels.push(this)
    }

    on(type: string, filter: { event: string }, handler: Handler | (() => void)) {
      if (type === 'broadcast') this.broadcast.set(filter.event, handler as Handler)
      else if (type === 'presence' && filter.event === 'sync') this.presenceSync = handler as () => void
      return this
    }

    subscribe(callback: (status: string) => void) {
      setTimeout(() => callback('SUBSCRIBED'), 50)
      return this
    }

    async track() {
      const beat = () => bus.postMessage({ kind: 'presence', key: this.key })
      beat()
      this.timer = window.setInterval(() => {
        beat()
        // Tabs that stopped beating have left.
        let changed = false
        for (const [key, seen] of this.others) if (Date.now() - seen > 3500) changed = this.others.delete(key) || changed
        if (changed) this.presenceSync?.()
      }, 1000)
    }

    presenceState() {
      return Object.fromEntries([[this.key, []], ...[...this.others.keys()].map(k => [k, []])])
    }

    async send(message: { event: string; payload: unknown }) {
      bus.postMessage({ kind: 'broadcast', event: message.event, payload: message.payload })
    }

    receive(data: { kind: string; key?: string; event?: string; payload?: unknown }) {
      if (data.kind === 'presence' && data.key && data.key !== this.key) {
        const isNew = !this.others.has(data.key)
        this.others.set(data.key, Date.now())
        if (isNew) this.presenceSync?.()
      } else if (data.kind === 'broadcast' && data.event) {
        this.broadcast.get(data.event)?.({ payload: data.payload })
      }
    }

    close() {
      clearInterval(this.timer)
    }
  }

  bus.onmessage = event => channels.forEach(c => c.receive(event.data))

  return {
    realtime: { setAuth: async () => {} },
    channel: (_name: string, opts: object) => new FakeChannel(opts),
    removeChannel: async (channel: FakeChannel) => channel.close(),
  }
}
