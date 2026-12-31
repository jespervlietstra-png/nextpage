// Development helper: evaluate a JS expression in the desktop app's page.
// Start the app with --remote-debugging-port=<port> first.
// Usage: node tools/cdp.mjs <port> "<expression>"
const [port, expression] = process.argv.slice(2)
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function pageTarget() {
  for (let i = 0; i < 60; i++) {
    try {
      const targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json()
      const page = targets.find(t => t.type === 'page')
      if (page) return page
    } catch {}
    await sleep(500)
  }
  return null
}

async function evaluate(page) {
  const ws = new WebSocket(page.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = reject
  })
  const timeout = setTimeout(() => ws.close(), 30000)
  try {
    return await new Promise((resolve, reject) => {
      ws.onclose = () => reject(new Error('closed'))
      ws.onmessage = event => {
        const msg = JSON.parse(event.data)
        if (msg.id === 1) resolve(msg)
      }
      ws.send(
        JSON.stringify({
          id: 1,
          method: 'Runtime.evaluate',
          // userGesture: lets the expression open pickers, as if after a tap.
          params: { expression: `(async () => (${expression}))()`, awaitPromise: true, returnByValue: true, userGesture: true },
        }),
      )
    })
  } finally {
    clearTimeout(timeout)
    ws.onclose = null
    ws.close()
  }
}

for (let attempt = 1; attempt <= 6; attempt++) {
  const page = await pageTarget()
  if (!page) {
    console.log(JSON.stringify({ error: 'no page target' }))
    process.exit(1)
  }
  try {
    const reply = await evaluate(page)
    if (reply.error || reply.result?.exceptionDetails) throw new Error(JSON.stringify(reply.error ?? reply.result.exceptionDetails))
    console.log(JSON.stringify(reply.result?.result?.value ?? null, null, 2))
    process.exit(0)
  } catch (e) {
    if (attempt === 6) {
      console.log(JSON.stringify({ error: String(e.message ?? e) }))
      process.exit(1)
    }
    await sleep(1500)
  }
}
