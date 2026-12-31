// Windows desktop app: a window around the hosted Nextpage app.
// Loading the hosted version means the desktop app updates itself whenever the
// site is updated; the app's offline cache keeps it working without internet.
const { app, BrowserWindow, Menu, ipcMain, session, shell } = require('electron')
const path = require('node:path')
const { setupCast } = require('./cast.cjs')

// The program used to be called Audiobooks. Keep using its data folder, so the
// sign-in, the chosen folder and the stored books survive the new name.
app.setPath('userData', path.join(app.getPath('appData'), 'Audiobooks'))

/** Where the web app is hosted: electron/app-url.json (see app-url.example.json), else the dev server. */
function configuredUrl() {
  try {
    return require('./app-url.json').url
  } catch {
    return undefined
  }
}
const APP_URL = process.env.AUDIOBOOKS_URL || configuredUrl() || 'http://localhost:5173/'
const APP_ORIGIN = new URL(APP_URL).origin

// Only one window: starting the app again focuses the existing one.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  let win = null

  app.on('second-instance', () => {
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.focus()
  })

  const isOwnOrigin = url => {
    try {
      return new URL(url).origin === APP_ORIGIN
    } catch {
      return false
    }
  }

  app.whenReady().then(() => {
    Menu.setApplicationMenu(null)

    // The app is the user's own: let it keep folder access (the File System
    // Access API) and its other permissions without asking again each launch.
    // Chromium forgets folder grants when the window closes; answering "yes"
    // here is what lets the remembered folder reopen by itself.
    session.defaultSession.setPermissionCheckHandler((_contents, _permission, requestingOrigin) =>
      isOwnOrigin(requestingOrigin),
    )
    session.defaultSession.setPermissionRequestHandler((contents, _permission, callback) =>
      callback(isOwnOrigin(contents.getURL())),
    )

    win = new BrowserWindow({
      width: 1180,
      height: 780,
      minWidth: 360,
      minHeight: 480,
      title: 'Nextpage',
      backgroundColor: '#111111',
      icon: path.join(__dirname, 'icon.png'),
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        // Keep syncing progress while minimised.
        backgroundThrottling: false,
      },
    })

    // Links to other sites open in the normal browser, never inside the app.
    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:/i.test(url)) void shell.openExternal(url)
      return { action: 'deny' }
    })
    win.webContents.on('will-navigate', (event, url) => {
      if (isOwnOrigin(url)) return
      event.preventDefault()
      if (/^https?:/i.test(url)) void shell.openExternal(url)
    })

    win.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      if (!isMainFrame || code === -3) return // -3: aborted by a newer navigation
      const page = `<body style="background:#111111;color:#f4f4f4;font:16px Helvetica,Arial,sans-serif;padding:40px">
        <h2>Nextpage could not start</h2>
        <p>The first start needs an internet connection. After that it also works offline.</p>
        <p style="color:#a29d94">${description} (${code})</p>
        <button onclick="location.href='${APP_URL}'" style="padding:8px 14px">Try again</button></body>`
      void win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(page))
    })

    // Wi-Fi speakers and TVs; only the app's own page may use them.
    const cast = setupCast(ipcMain, event => isOwnOrigin(event.senderFrame?.url ?? ''))
    app.on('before-quit', () => void cast.stop())

    win.on('closed', () => {
      win = null
    })
    void win.loadURL(APP_URL)

    // Chromium writes saved data (the sign-in, settings) to disk lazily, so a
    // crash, forced close or power cut could lose the last minute of it.
    // Write it out every few seconds so the sign-in always survives.
    setInterval(() => session.defaultSession.flushStorageData(), 5000)
  })

  app.on('before-quit', () => session.defaultSession.flushStorageData())
  app.on('window-all-closed', () => app.quit())
}
