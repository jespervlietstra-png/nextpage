// The bridge between the app's page and the Windows program, for playing on
// Wi-Fi speakers and TVs (see cast.cjs). The page hands over the file being
// played; the program asks for pieces of it as the speaker fetches them.
const { contextBridge, ipcRenderer } = require('electron')

/** token -> the file being played on the speaker */
const blobs = new Map()

ipcRenderer.on('cast:read', async (_event, { id, token, start, end }) => {
  try {
    const data = await blobs.get(token).slice(start, end).arrayBuffer()
    ipcRenderer.send('cast:data', id, new Uint8Array(data))
  } catch {
    ipcRenderer.send('cast:data', id, null)
  }
})

contextBridge.exposeInMainWorld('audiobooksNative', {
  version: 1,
  scan: () => ipcRenderer.invoke('cast:scan'),
  onDevices: callback => void ipcRenderer.on('cast:devices', (_event, list) => callback(list)),
  onStatus: callback => void ipcRenderer.on('cast:status', (_event, status) => callback(status)),
  open: id => ipcRenderer.invoke('cast:open', id),
  load(blob, info) {
    const token = crypto.randomUUID()
    blobs.clear()
    blobs.set(token, blob)
    return ipcRenderer.invoke('cast:load', { ...info, token, size: blob.size, type: blob.type })
  },
  command: (name, value) => ipcRenderer.invoke('cast:cmd', name, value),
  close() {
    blobs.clear()
    return ipcRenderer.invoke('cast:close')
  },
})
