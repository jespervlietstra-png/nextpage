// The link to the Android app (android/, MainActivity.java), when the page runs inside
// it; missing in a browser. Messages are JSON text; the page can also send raw bytes
// (book data for a speaker, see androidCast.ts).

interface Bridge {
  postMessage(message: string | ArrayBuffer): void
  onmessage: ((event: { data: unknown }) => void) | null
}

const bridge = (window as any).NextpageAndroid as Bridge | undefined

/** Whether the page runs inside the Android app. */
export const inAndroidApp = !!bridge

const listeners = new Set<(message: any) => void>()

if (bridge) {
  bridge.onmessage = event => {
    if (typeof event.data !== 'string') return
    let message: unknown
    try {
      message = JSON.parse(event.data)
    } catch {
      return
    }
    for (const listener of listeners) listener(message)
  }
}

/** Every message from the app comes here. */
export function onAndroidMessage(listener: (message: any) => void) {
  listeners.add(listener)
}

export function postToAndroid(message: object) {
  bridge?.postMessage(JSON.stringify(message))
}

export function postBytesToAndroid(bytes: ArrayBuffer) {
  bridge?.postMessage(bytes)
}
