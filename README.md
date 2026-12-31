<img src="public/icon-192.png" width="96" alt="" />

# Nextpage

Play your own audiobook files and keep your place on every device.

- Plays the audio files you already have (m4b, m4a, mp3, ogg, opus, flac, wav), with chapters, speed and a sleep timer
- Works offline as an installable web app, with optional Windows and Android apps around it
- Optional sign-in keeps your place the same on all your devices
- Sends books directly from one of your devices to another
- Plays on Wi-Fi speakers: UPnP/Sonos (Windows and Android apps) and Google Cast (Windows app)

Your audio is never uploaded to a server. When you sign in, only your place in each book, with its title, is stored in your Supabase project.

## Run it

You need a current [Node.js](https://nodejs.org).

```sh
npm install
npm run dev
```

Open http://localhost:5173. Without any settings the app works on one device only.
Choosing a folder works best in Chrome or Edge.

## Syncing between devices (optional)

1. Create a project at [Supabase](https://supabase.com).
2. In its SQL editor, run `supabase/schema.sql`, then `supabase/transfer.sql`.
3. Copy `.env.example` to `.env.local` and fill in the project URL and the public (anon) key. Never use the secret or service-role key: these values end up in the web page.

## Host the web app

`npm run build` puts a static site in `dist/`. To deploy it to your own Cloudflare account, run `npm run deploy` (the Worker name is in `wrangler.jsonc`).

## Windows app

The Windows app is a window around your hosted web app, plus speaker support.

1. Copy `electron/app-url.example.json` to `electron/app-url.json` and put your address in it. Without it, the app opens the development server.
2. `npm run app` starts it; `npm run dist:win` builds an installer in `release/`.

## Android app

The Android app also loads your hosted web app. You need JDK 17 or newer and the Android SDK (platform 37).

1. Create `android/local.properties` with `sdk.dir=<path to the SDK>` and `appUrl=https://<your address>`.
2. To sign it, create your own key and `android/keystore.properties` with `storeFile`, `storePassword`, `keyAlias` and `keyPassword`. Keep both private and backed up.
3. In `android/`, run `gradlew assembleRelease`.

`gradlew assembleRelease -PdevServer` builds a separate test app that loads the development server over USB (`adb reverse tcp:5173 tcp:5173`).

## Where things are

| Folder | What |
| --- | --- |
| `src/` | The web app (TypeScript, no framework) |
| `electron/` | Windows app and its speaker support |
| `android/` | Android app and its speaker support |
| `supabase/` | Database tables and access rules |
| `tools/` | Icon scripts and a debugging helper |

## Contributing

Issues and pull requests are welcome. Run `npm run typecheck` before sending a change.

## License

[MIT](LICENSE)
