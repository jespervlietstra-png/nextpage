import { readFileSync } from 'node:fs'
import { defineConfig, type Plugin } from 'vite'

import { cloudflare } from "@cloudflare/vite-plugin";

/** Emits sw.js with the list of built files, so the whole app is cached for offline use. */
function serviceWorker(): Plugin {
  return {
    name: 'audiobook-service-worker',
    apply: 'build',
    generateBundle(_options, bundle) {
      const files = [
        './',
        'manifest.webmanifest',
        'icon-192.png',
        'icon-512.png',
        ...Object.keys(bundle).filter(name => !name.endsWith('.html')),
      ]
      const source = readFileSync('sw.template.js', 'utf8')
        .replace('__VERSION__', String(Date.now()))
        .replace('__FILES__', JSON.stringify(files))
      this.emitFile({ type: 'asset', fileName: 'sw.js', source })
    },
  }
}

/** When this build was made, e.g. "2026-11-14 10:22"; shown in the app and compared between devices. */
const APP_VERSION = new Date().toISOString().slice(0, 16).replace('T', ' ')

export default defineConfig({
  // Relative paths, so the build works at any address, including a sub-folder.
  base: './',
  define: { __APP_VERSION__: JSON.stringify(APP_VERSION) },
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true },
  plugins: [serviceWorker(), cloudflare()],
})