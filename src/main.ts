import './style.css'
import { getAllProgress, getBook, kvGet, kvSet, putProgress } from './db'
import {
  APP_PREFIX,
  appStorageSupported,
  askToKeep,
  freeSpace,
  openStoredWriter,
  removeStored,
  storedEntries,
  storeFiles,
  useStorageRoot,
} from './appStore'
import { useDbName } from './db'
import { inAndroidApp, onAndroidMessage, postToAndroid } from './androidBridge'
import { androidSpeakers } from './androidCast'
import {
  Transfer,
  type Activity,
  type Command,
  type Device,
  type DeviceNow,
  type NowPlaying,
  type SharedBook,
  type TransferHost,
} from './transfer'

// Dev only: `?device=b` makes this tab act as a separate device (own id, storage and
// saved library), so sending books can be tested with two tabs on one PC.
const DEV_DEVICE = import.meta.env.DEV ? new URLSearchParams(location.search).get('device') : null
if (DEV_DEVICE) {
  useStorageRoot(`library-${DEV_DEVICE}`)
  useDbName(`audiobooks-${DEV_DEVICE}`)
}

/** What other devices call this one. */
const DEVICE_NAME = (() => {
  const ua = navigator.userAgent
  const name = /iPhone/.test(ua)
    ? 'iPhone'
    : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)
      ? 'iPad'
      : /Android/.test(ua)
        ? /Mobile/.test(ua)
          ? 'Android phone'
          : 'Android tablet'
        : /Electron/.test(ua)
          ? 'PC' // the installed Windows app
          : /Windows/.test(ua)
            ? 'PC (browser)'
          : /Macintosh/.test(ua)
            ? 'Mac'
            : 'computer'
  return DEV_DEVICE ? `test ${name} (${DEV_DEVICE})` : name
})()

/** A stable id for this device, made once. */
let deviceIdPromise: Promise<string> | null = null
function deviceId() {
  return (deviceIdPromise ??= (async () => {
    let id = await kvGet<string>('deviceId')
    if (!id) {
      id = crypto.randomUUID()
      await kvSet('deviceId', id)
    }
    return id
  })())
}
import { compareNames, entriesFromFiles, entriesFromHandle, keyOf, scan } from './library'
import { Player, type Remote, type RemoteStatus } from './player'
import { supabase, supabaseRemote, Sync, type SyncState } from './sync'
import type { Book, Chapter, FileEntry, Progress } from './types'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T
const els = {
  status: $('status'),
  pick: $<HTMLButtonElement>('pick'),
  fallback: $<HTMLInputElement>('fallback'),
  library: $('library'),
  player: $('player'),
  cover: $('p-cover'),
  title: $('p-title'),
  sub: $('p-sub'),
  back: $<HTMLButtonElement>('p-back'),
  play: $<HTMLButtonElement>('p-play'),
  fwd: $<HTMLButtonElement>('p-fwd'),
  cur: $('p-cur'),
  left: $('p-left'),
  seek: $<HTMLInputElement>('p-seek'),
  speed: $<HTMLSelectElement>('p-speed'),
  sleep: $<HTMLSelectElement>('p-sleep'),
  toolbar: $('toolbar'),
  sort: $<HTMLSelectElement>('sort'),
  folderBack: $<HTMLButtonElement>('folder-back'),
  folderName: $('folder-name'),
  folderRename: $<HTMLButtonElement>('folder-rename'),
  folderDelete: $<HTMLButtonElement>('folder-delete'),
  folderNew: $<HTMLButtonElement>('folder-new'),
  move: $<HTMLDialogElement>('move'),
  moveTitle: $('move-title'),
  moveList: $('move-list'),
  moveClose: $<HTMLButtonElement>('move-close'),
  nameDialog: $<HTMLDialogElement>('name-dialog'),
  nameForm: $<HTMLFormElement>('name-form'),
  nameTitle: $('name-title'),
  nameInput: $<HTMLInputElement>('name-input'),
  nameCancel: $<HTMLButtonElement>('name-cancel'),
  importBtn: $<HTMLButtonElement>('import-btn'),
  importInput: $<HTMLInputElement>('import-input'),
  info: $<HTMLDialogElement>('info'),
  infoTitle: $('info-title'),
  infoBody: $('info-body'),
  ticks: $('p-ticks'),
  scale: $<HTMLButtonElement>('p-scale'),
  prev: $<HTMLButtonElement>('p-prev'),
  next: $<HTMLButtonElement>('p-next'),
  chaptersBtn: $<HTMLButtonElement>('p-chapters'),
  chapters: $<HTMLDialogElement>('chapters'),
  chapterList: $('chapter-list'),
  chaptersClose: $<HTMLButtonElement>('chapters-close'),
  account: $<HTMLButtonElement>('account'),
  auth: $<HTMLDialogElement>('auth'),
  authForm: $<HTMLFormElement>('auth-form'),
  authOut: $('auth-out'),
  authIn: $('auth-in'),
  authEmail: $<HTMLInputElement>('auth-email'),
  authPassword: $<HTMLInputElement>('auth-password'),
  authUser: $('auth-user'),
  authMsg: $('auth-msg'),
  authNow: $<HTMLButtonElement>('auth-now'),
  authSignOut: $<HTMLButtonElement>('auth-signout'),
  authClose: $<HTMLButtonElement>('auth-close'),
  big: $('p-big'),
  progressLine: $('p-progress'),
  chapterBig: $('p-chapter'),
  byline: $('p-byline'),
  sideList: $('side-list'),
  device: $<HTMLButtonElement>('p-device'),
  chaptersUnder: $<HTMLButtonElement>('p-chapters-under'),
  out: $<HTMLButtonElement>('p-out'),
  outIcon: $('p-out-icon'),
  outName: $('p-out-name'),
  where: $('p-where'),
  deviceName: $('p-device-name'),
  deviceMenu: $('device-menu'),
  mute: $<HTMLButtonElement>('p-mute'),
  volume: $<HTMLInputElement>('p-volume'),
}

const PLAY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14l11-7z"/></svg>'
const PAUSE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>'
/** Timeline button: widen to the whole book, or narrow back to this chapter. */
const WIDEN_ICON =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 11V3h-8l3.29 3.29-10 10L3 13v8h8l-3.29-3.29 10-10z"/></svg>'
const NARROW_ICON =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M22 3.41 16.71 8.7 20 12h-8V4l3.29 3.29L20.59 2zM3.41 22l5.29-5.29L12 20v-8H4l3.29 3.29L2 20.59z"/></svg>'

// ---------- day / night ----------

const SUN_ICON =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10zM2 13h2a1 1 0 0 0 0-2H2a1 1 0 0 0 0 2zm18 0h2a1 1 0 0 0 0-2h-2a1 1 0 0 0 0 2zM11 2v2a1 1 0 0 0 2 0V2a1 1 0 0 0-2 0zm0 18v2a1 1 0 0 0 2 0v-2a1 1 0 0 0-2 0zM5.99 4.58a1 1 0 0 0-1.41 1.41l1.06 1.06a1 1 0 0 0 1.41-1.41zm12.37 12.37a1 1 0 0 0-1.41 1.41l1.06 1.06a1 1 0 0 0 1.41-1.41zm1.06-10.96a1 1 0 0 0-1.41-1.41l-1.06 1.06a1 1 0 0 0 1.41 1.41zM7.05 18.36a1 1 0 0 0-1.41-1.41l-1.06 1.06a1 1 0 0 0 1.41 1.41z"/></svg>'
const MOON_ICON =
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3a9 9 0 1 0 9 9c0-.46-.04-.92-.1-1.36a5.39 5.39 0 0 1-4.4 2.26 5.4 5.4 0 0 1-3.14-9.8c-.44-.06-.9-.1-1.36-.1z"/></svg>'

/** Follows the device's own setting until the button is used; after that the choice is kept. */
function savedTheme(): 'light' | 'dark' | null {
  try {
    const t = localStorage.getItem('theme')
    return t === 'light' || t === 'dark' ? t : null
  } catch {
    return null
  }
}
const deviceLight = matchMedia('(prefers-color-scheme: light)')
let theme: 'light' | 'dark' = savedTheme() ?? (deviceLight.matches ? 'light' : 'dark')

/** The colour style, picked under Themes in the sync window; day / night works in each. */
type LookStyle = 'classic' | 'sakura'
/** 'pink' / 'blue' were early names of Sakura, still in some devices' storage. */
const asLookStyle = (s: string | null | undefined): LookStyle =>
  s === 'sakura' || s === 'pink' || s === 'blue' ? 'sakura' : 'classic'
let lookStyle: LookStyle = (() => {
  try {
    return asLookStyle(localStorage.getItem('style'))
  } catch {
    return 'classic'
  }
})()
/** The page background per style and day / night: the phone paints its status bar in it. */
const BAR_COLOURS: Record<LookStyle, Record<'light' | 'dark', string>> = {
  classic: { light: '#b1bbca', dark: '#161616' },
  sakura: { light: '#f8d7e5', dark: '#0e1830' },
}

function showTheme() {
  document.documentElement.dataset.theme = theme
  if (lookStyle !== 'sakura') document.getElementById('buddy')?.classList.remove('love')
  if (lookStyle === 'classic') delete document.documentElement.dataset.style
  else document.documentElement.dataset.style = lookStyle
  for (const b of document.querySelectorAll<HTMLElement>('.theme-choice')) {
    b.setAttribute('aria-checked', String(b.dataset.style === lookStyle))
  }
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', BAR_COLOURS[lookStyle][theme])
  // The button shows where a tap takes you: the moon by day, the sun by night.
  const label = theme === 'light' ? 'Switch to night mode' : 'Switch to day mode'
  for (const b of document.querySelectorAll<HTMLElement>('.theme-btn')) {
    b.innerHTML = theme === 'light' ? MOON_ICON : SUN_ICON
    b.title = label
    b.setAttribute('aria-label', label)
  }
}
showTheme()
for (const b of document.querySelectorAll('.theme-btn')) {
  b.addEventListener('click', () => {
    theme = theme === 'light' ? 'dark' : 'light'
    try {
      localStorage.setItem('theme', theme)
    } catch {
      /* private mode: the choice lasts until the app closes */
    }
    showTheme()
    marksKey = '' // the chapter marks take the background's colour
    if (player.book) updatePlayer()
  })
}
for (const b of document.querySelectorAll<HTMLElement>('.theme-choice')) {
  b.addEventListener('click', () => {
    lookStyle = asLookStyle(b.dataset.style)
    try {
      localStorage.setItem('style', lookStyle)
    } catch {
      /* private mode: the choice lasts until the app closes */
    }
    showTheme()
    marksKey = ''
    if (player.book) updatePlayer()
  })
}
// ---------- the little buddy ----------

const buddy = document.getElementById('buddy')!
/**
 * Optional: his pictures are not part of the project. With buddy-peace.png and
 * buddy-heart.png in src/private/ he can appear; without them he never does.
 */
const buddyPictures = import.meta.glob<string>('./private/buddy-*.png', { eager: true, query: '?url', import: 'default' })
const buddyPeace = buddyPictures['./private/buddy-peace.png']
const buddyHeart = buddyPictures['./private/buddy-heart.png']
if (buddyPeace && buddyHeart) {
  buddy.querySelector<HTMLImageElement>('img:not(.heart)')!.src = buddyPeace
  buddy.querySelector<HTMLImageElement>('img.heart')!.src = buddyHeart
}
buddy.addEventListener('click', () => {
  // A little squish every time; in the Sakura theme he also swaps to holding a heart.
  buddy.classList.remove('boing')
  void buddy.offsetWidth
  buddy.classList.add('boing')
  if (lookStyle === 'sakura') buddy.classList.toggle('love')
})
/**
 * He only comes out for the accounts in VITE_BUDDY_ACCOUNTS: SHA-256 fingerprints of
 * their emails, separated by commas, so no address is readable in the published page.
 */
const BUDDY_ACCOUNTS = ((import.meta.env.VITE_BUDDY_ACCOUNTS as string | undefined) ?? '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean)
async function setBuddyAccount(email: string | null | undefined) {
  let allowed = false
  if (email && crypto.subtle && buddyPeace && buddyHeart && BUDDY_ACCOUNTS.length) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(email.trim().toLowerCase()))
    const hex = [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('')
    allowed = BUDDY_ACCOUNTS.includes(hex)
  }
  document.documentElement.classList.toggle('buddy-on', allowed)
  if (!allowed) buddy.classList.remove('love')
}
/** He sits on the player bar's top edge, or on the bottom of the screen without a player. */
function placeBuddy() {
  const bar = els.player
  const lift = bar.hidden ? 0 : Math.max(0, innerHeight - bar.getBoundingClientRect().top)
  buddy.style.setProperty('--buddy-bottom', lift ? `${lift}px` : 'var(--sab)')
}
new ResizeObserver(placeBuddy).observe(els.player)
new MutationObserver(placeBuddy).observe(els.player, { attributes: true, attributeFilter: ['hidden', 'class'] })
addEventListener('resize', placeBuddy)
placeBuddy()

deviceLight.addEventListener('change', () => {
  if (savedTheme()) return
  theme = deviceLight.matches ? 'light' : 'dark'
  showTheme()
})

/** Phones and tablets: no sound-device picker there, the system has its own. */
const MOBILE = /iPhone|iPad|Android/.test(DEVICE_NAME)
/**
 * Inside the Android app (android/). It keeps the chosen folder for good, so the
 * offers to copy books into the app (for browsers that forget it) are left out.
 */
const IN_ANDROID_APP = inAndroidApp
/** Copying books into the app is offered where it can, and where it helps. */
const offerStoring = () => appStorageSupported() && !IN_ANDROID_APP
document.body.classList.toggle('mobile', MOBILE)

let books: Book[] = []
let files = new Map<string, FileEntry>()
const covers = new Map<string, string>()
const progress = new Map<string, Progress>()
/** A remembered folder the browser wants the user to re-approve. */
let pendingHandle: any = null
/** The chosen library folder (when the browser can remember folders). */
let folderHandle: any = null

/**
 * Get read access to the folder. Chrome only re-applies a saved "Allow on every
 * visit" when asked through requestPermission; without a tap it either grants
 * silently or refuses, it never shows a dialog then.
 */
async function folderAccess(handle: any): Promise<boolean> {
  if ((await handle.queryPermission({ mode: 'read' })) === 'granted') return true
  try {
    return (await handle.requestPermission({ mode: 'read' })) === 'granted'
  } catch {
    return false // needs a tap first
  }
}
let dragging = false
let sleepTimer = 0
/** What the timeline spans: the current chapter, or the whole book with chapter lines. */
let scale: 'chapter' | 'book' = 'chapter'
/** Book positions (seconds) at the left and right end of the timeline right now. */
let barStart = 0
let barEnd = 0
let marksKey = ''

/** A user-made group of books, e.g. a series. Kept on this device. */
interface Folder {
  id: string
  name: string
  bookIds: string[]
}
type SortMode = 'recent' | 'title' | 'title-desc' | 'author' | 'longest' | 'shortest'
let folders: Folder[] = []
let openFolder: string | null = null
let sortMode: SortMode = 'recent'

const player = new Player(async path => {
  const entry = files.get(path)
  if (!entry) throw new Error(`File not found: ${path}`)
  return entry.getFile()
})

const sync = new Sync({
  all: () => progress.values(),
  get: id => progress.get(id),
  isBusy: id => player.book?.id === id && player.playing,
  async apply(p) {
    progress.set(p.bookId, p)
    await putProgress(p)
    const book = books.find(b => b.id === p.bookId)
    if (book) updateCard(book)
    // The open book moved on another device: follow it. (Not while showing a device
    // that is open right now: its own reports are newer than saved progress.)
    if (player.book?.id === p.bookId && !player.playing && !p.finished && !following) {
      await player.goto(p.trackIndex, p.time)
    }
  },
  async missed(p) {
    // Started playing from the place saved here before the account answered. If
    // another device had got somewhere else by then, go there.
    const base = playedBlind
    if (!base || base.bookId !== p.bookId) return false
    playedBlind = null
    const book = player.book
    if (!book || book.id !== p.bookId || p.finished) return false
    if (p.updatedAt <= base.updatedAt || p.updatedAt >= base.startedAt) return false // not newer, or written by this play
    if (Math.abs(p.position - player.position) < 30) return false
    const chapters = chaptersOf(book)
    const where = chapters.length ? `“${chapters[chapterIndex(chapters, p.position)].title}”` : fmt(p.position)
    if (Date.now() - base.startedAt > 3 * 60_000) {
      // Listened here a while already: don't yank the place away, just say so.
      showMessage(`Your other device got to ${where} in this book. Jump there from the chapter list if you like.`)
      return false
    }
    await player.goto(p.trackIndex, p.time)
    progress.set(p.bookId, p)
    void putProgress(p)
    showMessage(`Continuing from ${where}, where your other device left off.`)
    return true
  },
})

/** The book was started before the account's latest positions arrived: where it stood then. */
let playedBlind: { bookId: string; updatedAt: number; startedAt: number } | null = null

/**
 * Make sure we have the account's latest positions before starting playback, without
 * stalling for long. False when they didn't arrive in time.
 */
async function freshen() {
  if (!sync.active) return true
  return Promise.race([
    sync.pullIfStale(15000).then(() => sync.state !== 'error'),
    new Promise<boolean>(r => setTimeout(() => r(false), 2500)),
  ])
}

async function togglePlay() {
  if (player.playing) {
    player.pause()
    return
  }
  const fresh = await freshen()
  const book = player.book
  if (!fresh && book && !player.playing) {
    // Play anyway (the phone may still be finding the Wi-Fi), but don't send this
    // place until it's known whether another device got further.
    playedBlind = { bookId: book.id, updatedAt: progress.get(book.id)?.updatedAt ?? 0, startedAt: Date.now() }
    sync.hold(book.id)
  }
  await player.play()
}

// ---------- helpers ----------

const esc = (s: string) =>
  s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!)

function fmt(seconds: number) {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = String(s % 60).padStart(2, '0')
  return h ? `${h}:${String(m).padStart(2, '0')}:${sec}` : `${m}:${sec}`
}

function setStatus(text: string) {
  els.status.textContent = text
}

/** A message that can't be missed (the status text is tiny and cut off on phones). */
let toastTimer = 0
function showMessage(text: string) {
  const toast = document.getElementById('toast')!
  toast.textContent = text
  toast.hidden = false
  clearTimeout(toastTimer)
  toastTimer = window.setTimeout(() => (toast.hidden = true), 10000)
}

function hue(id: string) {
  return parseInt(id.slice(0, 4), 16) % 360
}

/** Keep each book's on-screen cover in step with its saved cover picture. */
const coverBlobs = new Map<string, Blob>()
function syncCover(book: Book) {
  if (coverBlobs.get(book.id) === book.cover) return
  const old = covers.get(book.id)
  if (old) URL.revokeObjectURL(old)
  covers.delete(book.id)
  coverBlobs.delete(book.id)
  if (book.cover) {
    covers.set(book.id, URL.createObjectURL(book.cover))
    coverBlobs.set(book.id, book.cover)
  }
}

/** Whether this book's files can be opened right now (folder connected in this session). */
const playable = (book: Book) => book.tracks.every(t => files.has(t.path))

function coverHtml(book: Book) {
  const url = covers.get(book.id)
  return url
    ? `<img src="${url}" alt="" />`
    : `<span class="placeholder" style="--h:${hue(book.id)}">${esc(book.title.slice(0, 1).toUpperCase())}</span>`
}

/** A book's length the way an earned book shows it: "12h 34m". */
function fmtLength(seconds: number) {
  const m = Math.round(seconds / 60)
  const h = Math.floor(m / 60)
  return h ? `${h}h ${String(m % 60).padStart(2, '0')}m` : `${m}m`
}

const isCompleted = (book: Book) => !!progress.get(book.id)?.finished

function progressInfo(book: Book) {
  const p = progress.get(book.id)
  if (!p) return { pct: 0, label: fmt(book.duration) }
  if (p.finished) return { pct: 100, label: `★ ${fmtLength(book.duration)}` }
  const pct = book.duration ? Math.min(100, (p.position / book.duration) * 100) : 0
  return { pct, label: `${fmt(book.duration - p.position)} left` }
}

// ---------- library ----------

function renderLibrary() {
  if (!books.length && !remoteBooks().length) {
    els.toolbar.hidden = true
    els.folderNew.hidden = true
    els.library.className = 'empty'
    els.library.innerHTML = pendingHandle
      ? `<p>Your library folder “${esc(pendingHandle.name)}” needs permission again.</p>
         <button class="btn primary" data-action="reconnect">Reconnect folder</button>`
      : `<p>Choose the folder that holds your audiobooks.</p>
         <p class="hint">A folder of audio files counts as one book. Single .m4b files are each a book.</p>
         <div class="actions-row">
           <button class="btn primary" data-action="pick">Choose folder</button>
           ${offerStoring() ? '<button class="btn" data-action="import">Add books to the app</button>' : ''}
         </div>
         ${
           offerStoring()
             ? '<p class="hint">“Add books to the app” copies them into the app, so they play without choosing files again. Handy on an iPhone.</p>'
             : ''
         }
         ${canRememberFolder() ? '' : `<p class="hint warn">${rememberHint()}</p>`}`
    return
  }
  els.importBtn.hidden = !offerStoring()
  const folder = folders.find(f => f.id === openFolder) ?? null
  openFolder = folder?.id ?? null
  const folderOf = new Map<string, string>()
  for (const f of folders) for (const id of f.bookIds) folderOf.set(id, f.id)
  const booksIn = (f: Folder) => sortBooks(books.filter(b => folderOf.get(b.id) === f.id))

  els.toolbar.hidden = false
  els.folderBack.hidden = els.folderName.hidden = els.folderRename.hidden = els.folderDelete.hidden = !folder
  els.folderNew.hidden = !!folder
  els.folderName.textContent = folder?.name ?? ''

  const bookCard = (book: Book) => {
    const info = progressInfo(book)
    const done = isCompleted(book)
    return `<div class="card${player.book?.id === book.id ? ' current' : ''}${done ? ' completed' : ''}" data-id="${book.id}">
      <button class="card-main">
        <div class="cover">${coverHtml(book)}</div>
        <div class="title">${esc(book.title)}</div>
        <div class="sub">${esc(book.author)}</div>
        <div class="bar"><i style="width:${info.pct}%"></i></div>
        <div class="sub time"${done ? ` title="Completed · ${fmtLength(book.duration)} listened"` : ''}>${info.label}</div>
      </button>
      <button class="card-menu" data-menu="${book.id}" title="Book options" aria-label="Options for ${esc(book.title)}">⋯</button>
    </div>`
  }
  // A folder shows the cover of its first book in the current sort order.
  const folderCard = (f: Folder) => {
    const inside = booksIn(f)
    const cover = inside.length ? coverHtml(inside[0]) : '<span class="placeholder plain">+</span>'
    return `<div class="card folder" data-folder="${f.id}">
      <button class="card-main">
        <div class="cover">${cover}<span class="badge">${inside.length}</span></div>
        <div class="title">${esc(f.name)}</div>
        <div class="sub">${inside.length} book${inside.length === 1 ? '' : 's'}</div>
      </button>
    </div>`
  }

  let html: string
  if (folder) {
    const inside = booksIn(folder)
    html = inside.length
      ? inside.map(bookCard).join('')
      : '<p class="note">This folder is empty. Go back and use the ⋯ button on a book to move it here.</p>'
  } else {
    const sortedFolders = [...folders].sort((a, b) => compareNames(a.name, b.name))
    const loose = sortBooks(books.filter(b => !folderOf.has(b.id)))
    const earned = loose.filter(isCompleted)
    html = sortedFolders.map(folderCard).join('') + loose.filter(b => !isCompleted(b)).map(bookCard).join('')
    // Earned books get a shelf of their own.
    if (earned.length) {
      const total = earned.reduce((n, b) => n + b.duration, 0)
      html +=
        `<h2 class="section-title completed-title">★ Completed <span>${earned.length} book${earned.length === 1 ? '' : 's'} · ${fmtLength(total)}</span></h2>` +
        earned.map(bookCard).join('')
    }
    html += remoteSection()
  }
  if (usedFallback) html = `<p class="note warn">${rememberHint()}</p>` + html
  // Saved library on screen, but this session has no access to the files yet.
  if (!scanning && books.some(b => !playable(b))) {
    html =
      (pendingHandle
        ? `<p class="note warn">Your folder “${esc(pendingHandle.name)}” needs permission again to play.
             <button class="btn small" data-action="reconnect">Reconnect folder</button>
             <button class="btn small" data-action="forget">Stop using this folder</button></p>`
        : `<p class="note warn">Choose your audiobook folder to play these books.
             <button class="btn small" data-action="pick">Choose folder</button></p>`) + html
  }
  // On a phone the browser keeps taking folder access away. Books copied into the app never need it.
  if (MOBILE && offerStoring() && !scanning && !adding && books.some(b => !b.download && playable(b))) {
    html =
      `<p class="note warn">Your phone’s browser asks for permission again and again because these books are read from a folder. Store them in the app and it stops asking.
         <button class="btn small" data-action="keep">Store books in the app</button></p>` + html
  }
  els.library.className = 'grid'
  els.library.innerHTML = html
}

// ---------- books on your other devices ----------

/** Other devices of this account that are online now, with their books. */
let remoteDevices: Device[] = []
/** Downloads and uploads in progress or just finished, by book id. */
const activities = new Map<string, Activity>()
let transfer: Transfer | null = null

/** Books on other devices that aren't on this one, grouped by device. */
function remoteBooks() {
  if (!appStorageSupported()) return []
  const here = new Set(books.map(b => b.id))
  const seen = new Set<string>()
  return remoteDevices
    .map(device => ({
      device,
      books: device.books
        .filter(b => !here.has(b.id) && !seen.has(b.id) && (seen.add(b.id), true))
        .sort((a, b) => compareNames(a.title, b.title)),
    }))
    .filter(g => g.books.length)
}

/** A device is behind when its app is older than this one (or too old to say its version). */
const outdated = (device: Device) => (device.version ?? '') < __APP_VERSION__

function remoteLabel(b: SharedBook) {
  const a = activities.get(b.id)
  if (a?.direction === 'receive' && a.state === 'active') return `Downloading… ${Math.floor(a.fraction * 100)}%`
  return `${fmtSize(b.size)} · Download`
}

function remoteSection() {
  return remoteBooks()
    .map(
      ({ device, books: list }) =>
        `<h2 class="section-title">On your ${esc(device.name)}</h2>` +
        (outdated(device)
          ? `<p class="note warn">Your ${esc(device.name)} runs an older version of the app, which may fail to send books. Close the app there and open it again (twice if needed) to update it.</p>`
          : '') +
        list
          .map(
            b => `<div class="card remote" data-remote="${b.id}">
              <button class="card-main" data-download="${b.id}" data-device="${device.id}">
                <div class="cover"><span class="placeholder plain">↓</span></div>
                <div class="title">${esc(b.title)}</div>
                <div class="sub">${esc(b.author)}</div>
                <div class="sub time">${remoteLabel(b)}</div>
              </button>
            </div>`,
          )
          .join(''),
    )
    .join('')
}

async function startDownload(deviceId: string, bookId: string) {
  const device = remoteDevices.find(d => d.id === deviceId)
  const book = device?.books.find(b => b.id === bookId)
  if (!transfer || !device || !book) return
  if (activities.get(bookId)?.state === 'active') return
  const free = await freeSpace()
  if (free < book.size * 1.02) {
    showInfo('Not enough space', [
      { text: `“${book.title}” needs ${fmtSize(book.size)}, but the app can only store ${fmtSize(free)} more on this device.` },
    ])
    return
  }
  void askToKeep()
  try {
    await transfer.download(deviceId, book)
  } catch {
    /* reported through onActivity */
  }
}

let wakeLock: any = null
/** Keep the screen on while a transfer runs: phones pause apps whose screen turns off. */
function keepAwake() {
  const busy = [...activities.values()].some(a => a.state === 'active')
  if (busy && !wakeLock) {
    wakeLock = 'pending'
    ;(navigator as any).wakeLock
      ?.request('screen')
      .then((lock: any) => (wakeLock = lock))
      .catch(() => (wakeLock = null))
  } else if (!busy && wakeLock && wakeLock !== 'pending') {
    void wakeLock.release().catch(() => {})
    wakeLock = null
  }
}

function onTransferActivity(a: Activity) {
  activities.set(a.bookId, a)
  keepAwake()
  const pct = Math.floor(a.fraction * 100)
  if (a.direction === 'receive') {
    const label = els.library.querySelector(`.card.remote[data-remote="${a.bookId}"] .time`)
    if (a.state === 'active') {
      if (label) label.textContent = `Downloading… ${pct}%`
      setStatus(`Downloading “${a.title}”… ${pct}%`)
    } else if (a.state === 'done') {
      activities.delete(a.bookId)
      setStatus('')
      showMessage(`“${a.title}” is downloaded and stored in the app`)
      void refresh()
    } else {
      activities.delete(a.bookId)
      setStatus('')
      renderLibrary()
      showMessage(`Download of “${a.title}” failed: ${a.error}`)
    }
  } else if (a.state === 'active') {
    setStatus(`Sending “${a.title}” to your ${a.peer}… ${pct}%`)
  } else {
    activities.delete(a.bookId)
    setStatus(a.state === 'done' ? `Sent “${a.title}” to your ${a.peer}` : `Sending “${a.title}” failed`)
  }
  keepAwake()
}

const safeName = (name: string) => name.replace(/[\\/:*?"<>|]/g, '_').trim() || 'Book'
const baseName = (path: string) => path.slice(path.lastIndexOf('/') + 1)

function transferHost(deviceId: string): TransferHost {
  return {
    deviceId,
    deviceName: DEVICE_NAME,
    books: () =>
      books
        .filter(playable)
        .map(b => ({ id: b.id, title: b.title, author: b.author, size: bookSize(b), duration: b.duration })),
    async filesOf(bookId) {
      let book = books.find(b => b.id === bookId)
      if (!book) {
        throw new Error(
          `Your ${DEVICE_NAME} doesn’t have this book in its library anymore. Reopen the app there, then try again.`,
        )
      }
      // Listed from the saved library, but the folder isn't connected in this session
      // (e.g. after a restart): connect it now if the browser allows it without a tap.
      if (!playable(book) && folderHandle && (await folderAccess(folderHandle))) {
        const folder = await entriesFromHandle(folderHandle)
        const app = await storedEntries()
        folderEntries = folder
        void loadEntries([...app, ...folder]) // makes the files usable right away
        book = books.find(b => b.id === bookId) ?? book
      }
      if (!playable(book)) {
        if (folderHandle && !book.download) {
          folderAccessLost()
          throw new Error(
            `Your ${DEVICE_NAME} can’t read its audiobook folder right now. Open the app there and tap “Reconnect folder”, then try again.`,
          )
        }
        throw new Error(
          canRememberFolder()
            ? `Your ${DEVICE_NAME} can’t open this book’s files right now. Open the app there and choose your audiobook folder again, then try again.`
            : `Your ${DEVICE_NAME} runs the app in a browser that forgets the audiobook folder after every restart (for example Brave or Firefox). Choose the folder again there, then try again. To stop this, use the app in Edge or Chrome, or install the Windows program.`,
        )
      }
      const sendable = book
      const collect = async () => {
        const out: { name: string; file: File }[] = []
        for (const t of sendable.tracks) out.push({ name: baseName(t.path), file: await files.get(t.path)!.getFile() })
        const cover = sendable.coverPath && files.get(sendable.coverPath)
        if (cover) out.push({ name: baseName(sendable.coverPath!), file: await cover.getFile() })
        return out
      }
      try {
        return await collect()
      } catch {
        // Browsers take folder access away after the app has been in the background a
        // while. A saved "Allow on every visit" can be re-applied without a tap; try that.
        if (folderHandle && (await folderAccess(folderHandle))) {
          try {
            return await collect()
          } catch {
            /* still unreadable */
          }
        }
        if (folderHandle && !sendable.download) {
          folderAccessLost()
          throw new Error(
            `Your ${DEVICE_NAME} can’t read its audiobook folder right now. Open the app there and tap “Reconnect folder”, then try again.`,
          )
        }
        throw new Error(`Your ${DEVICE_NAME} couldn’t open the file of this book. Was it moved or renamed? Open the app there to refresh the library.`)
      }
    },
    async receive({ title, files: audioCount }) {
      // Same layout the scan expects: a book of several files gets its own folder,
      // a single file sits loose with its cover named after it.
      const dir = audioCount > 1 ? `${safeName(title)}/` : ''
      const written: string[] = []
      let audioStem = ''
      return {
        async file(name, size) {
          let n = safeName(name)
          if (ADDABLE.test(n)) audioStem ||= n.replace(/\.[^.]+$/, '')
          else if (!dir && audioStem) n = audioStem + n.slice(n.lastIndexOf('.'))
          const path = dir + n
          const writer = await openStoredWriter(path)
          written.push(path)
          return { write: d => writer.write(d), close: () => writer.close(size) }
        },
        abort: () => removeStored(written),
      }
    },
    onDevices(list) {
      remoteDevices = list
      devicesChanged()
      renderLibrary()
      showDeviceStatus()
    },
    onActivity: onTransferActivity,
    onStatus(status) {
      transferStatus = status
      showDeviceStatus()
    },
    nowState: nowHere,
    onNow,
    onCommand,
  }
}

let transferStatus = ''

/**
 * The browser took away access to the folder: stop offering and playing its books
 * until reconnected, and show the "Reconnect folder" bar. Books stored in the app
 * are unaffected.
 */
function folderAccessLost() {
  if (!folderHandle) return
  pendingHandle = folderHandle
  folderEntries = null
  files = new Map([...files].filter(([key]) => key.startsWith(APP_PREFIX)))
  renderLibrary()
  transfer?.announce()
  showMessage('Your other device asked for a book, but this browser took away access to your audiobook folder. Tap “Reconnect folder”.')
}

/** In the account window: is this device connected, and which other devices does it see? */
function showDeviceStatus() {
  const el = document.getElementById('auth-devices')
  if (!el) return
  const others = remoteDevices.length
    ? remoteDevices.map(d => `${d.name} (${d.books.length} book${d.books.length === 1 ? '' : 's'})`).join(', ')
    : 'none open right now'
  el.textContent = transfer
    ? `This device: ${DEVICE_NAME}, ${transferStatus || 'connecting'}, app version ${__APP_VERSION__}. Your other devices with the app open: ${others}.`
    : appStorageSupported()
      ? ''
      : 'This browser can’t store books, so it can’t download from your other devices.'
}

// For checking the connection from a debugger (no personal data).
;(window as any).__audiobooksDevices = () => ({
  device: DEVICE_NAME,
  status: transferStatus,
  others: remoteDevices.map(d => ({ name: d.name, books: d.books.length })),
})

// For checking from a debugger whether each book could be sent right now (reads nothing but sizes).
;(window as any).__audiobooksSendCheck = async () => {
  const host = transferHost(await deviceId())
  const offered = new Set(host.books().map(b => b.id))
  const out = []
  for (const b of books) {
    let result = 'ok'
    try {
      const f = await host.filesOf(b.id)
      if (!f) result = 'filesOf returned nothing'
    } catch (e) {
      result = `error: ${(e as Error).message}`
    }
    out.push({ title: b.title, offered: offered.has(b.id), playable: playable(b), result })
  }
  return out
}

/** Browsers without folder handles (Brave by default, Firefox) can only read a folder once per visit. */
const canRememberFolder = () => 'showDirectoryPicker' in window
let usedFallback = false

function rememberHint() {
  // Every browser on an iPhone or iPad uses Safari's engine, which can't remember folders.
  if (DEVICE_NAME.startsWith('iPhone') || DEVICE_NAME.startsWith('iPad')) {
    return (
      'On an iPhone a folder can’t be remembered. Use “Add books to the app” once, or open the ' +
      'app on your PC and download the books from there; either way they then stay in the app.'
    )
  }
  const brave = 'brave' in navigator
  return (
    'This browser can’t remember your folder, so it has to be chosen again after every reload. ' +
    (brave
      ? 'Brave blocks this by default: open <code>brave://flags</code>, search for “file system”, enable it and relaunch Brave. If there is no such setting, use the app in Chrome or Edge instead.'
      : 'Chrome and Edge can remember it.')
  )
}

function sortBooks(list: Book[]): Book[] {
  const byTitle = (a: Book, b: Book) => compareNames(a.title, b.title)
  const compare: Record<SortMode, (a: Book, b: Book) => number> = {
    recent: (a, b) => (progress.get(b.id)?.updatedAt ?? 0) - (progress.get(a.id)?.updatedAt ?? 0) || byTitle(a, b),
    title: byTitle,
    'title-desc': (a, b) => byTitle(b, a),
    author: (a, b) => compareNames(a.author, b.author) || byTitle(a, b),
    longest: (a, b) => b.duration - a.duration || byTitle(a, b),
    shortest: (a, b) => a.duration - b.duration || byTitle(a, b),
  }
  return [...list].sort(compare[sortMode])
}

// ---------- folders ----------

function saveFolders() {
  void kvSet('folders', folders)
}

/** Put a book in a folder, or back in the main list with null. A book is in one folder at most. */
function moveBook(bookId: string, folderId: string | null) {
  for (const f of folders) f.bookIds = f.bookIds.filter(id => id !== bookId)
  folders.find(f => f.id === folderId)?.bookIds.push(bookId)
  saveFolders()
  renderLibrary()
}

function createFolder(name: string): Folder {
  const folder = { id: crypto.randomUUID(), name, bookIds: [] }
  folders.push(folder)
  saveFolders()
  return folder
}

/** Small text prompt; resolves to null when cancelled. */
function askName(title: string, initial = ''): Promise<string | null> {
  return new Promise(resolve => {
    let result: string | null = null
    const onSubmit = (e: Event) => {
      e.preventDefault()
      result = els.nameInput.value.trim() || null
      if (result) els.nameDialog.close()
    }
    const onClose = () => {
      els.nameForm.removeEventListener('submit', onSubmit)
      resolve(result)
    }
    els.nameTitle.textContent = title
    els.nameInput.value = initial
    els.nameForm.addEventListener('submit', onSubmit)
    els.nameDialog.addEventListener('close', onClose, { once: true })
    els.nameDialog.showModal()
    els.nameInput.select()
  })
}

function openMoveDialog(bookId: string) {
  const book = books.find(b => b.id === bookId)
  if (!book) return
  const current = folders.find(f => f.bookIds.includes(bookId))
  const row = (attrs: string, label: string, note = '', isCurrent = false) =>
    `<button class="chapter${isCurrent ? ' current' : ''}" ${attrs}><span>${label}</span><span>${note}</span></button>`
  els.moveTitle.textContent = book.title
  els.moveList.dataset.book = bookId
  els.moveList.innerHTML =
    (isCompleted(book)
      ? row('data-complete="0"', 'Mark as not completed', 'listen again')
      : `<button class="chapter complete-row" data-complete="1"><span>★ Mark as completed</span><span>${fmtLength(book.duration)}</span></button>`) +
    [...folders]
      .sort((a, b) => compareNames(a.name, b.name))
      .map(f => row(`data-target="${f.id}"`, esc(f.name), f === current ? 'here now' : '', f === current))
      .join('') +
    (current ? row('data-target=""', 'No folder (main list)') : '') +
    row('data-new', '+ New folder…') +
    (book.download ? row('data-remove', 'Remove from app…', fmtSize(bookSize(book))) : '')
  els.move.showModal()
}

/** Mark a book as earned (at its end), or take that back (start again from the beginning). */
function setCompleted(bookId: string, completed: boolean) {
  const book = books.find(b => b.id === bookId)
  if (!book) return
  // Stop it first, so the pause's own save can't land on top of this one.
  if (player.book?.id === bookId && player.playing) player.pause()
  const last = book.tracks.length - 1
  const p: Progress = completed
    ? { bookId, trackIndex: last, time: book.tracks[last]?.duration ?? 0, position: book.duration, duration: book.duration, updatedAt: Date.now(), finished: true }
    : { bookId, trackIndex: 0, time: 0, position: 0, duration: book.duration, updatedAt: Date.now(), finished: false }
  progress.set(bookId, p)
  void putProgress(p)
  sync.queue(p)
  void sync.flush()
  // Loaded in the player: put it back at the start, as opening an earned book does.
  if (player.book?.id === bookId) void player.goto(0, 0)
  renderLibrary()
  if (completed) showMessage(`★ “${book.title}” completed: ${fmtLength(book.duration)} earned`)
}

const bookSize = (book: Book) => book.tracks.reduce((n, t) => n + t.size, 0)

function fmtSize(bytes: number) {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(1, Math.round(bytes / 1e6))} MB`
}

function showInfo(title: string, paragraphs: { text: string; hint?: boolean }[]) {
  els.infoTitle.textContent = title
  els.infoBody.innerHTML = paragraphs.map(p => `<p${p.hint ? ' class="hint"' : ''}>${esc(p.text)}</p>`).join('')
  els.info.showModal()
}

// ---------- adding books to the app ----------

const ADDABLE = /\.(mp3|m4b|m4a|aac|ogg|oga|opus|flac|wav)$/i
/** True while files are being copied into the app. */
let adding = false

async function addToApp(chosen: File[]) {
  // Keep the chosen folder structure if there is one (a book of many mp3s), else just the name.
  const items = chosen
    .filter(f => ADDABLE.test(f.name))
    .map(f => {
      const rel = f.webkitRelativePath
      return { path: rel && rel.includes('/') ? rel.slice(rel.indexOf('/') + 1) : f.name, file: f }
    })
  if (!items.length) {
    showMessage('No audiobook files were chosen')
    return
  }
  await addItems(items)
}

/** Copy files into the app. With fromFolder the caller reports the result itself. */
async function addItems(items: { path: string; file: File }[], fromFolder = false): Promise<boolean> {
  const total = items.reduce((n, i) => n + i.file.size, 0)
  const bookCount = new Set(
    items.map(i => (!/\.m4b$/i.test(i.path) && i.path.includes('/') ? i.path.slice(0, i.path.lastIndexOf('/')) : i.path)),
  ).size

  const free = await freeSpace()
  if (free < total * 1.02) {
    showInfo('Not enough space', [
      { text: `These books need ${fmtSize(total)}, but the app can only store ${fmtSize(free)} more on this device.` },
      { text: 'Free up space on the device, or add fewer books at a time.', hint: true },
    ])
    return false
  }
  const keptSafe = await askToKeep()

  els.importBtn.disabled = true
  adding = true
  renderLibrary()
  let lastPct = -1
  try {
    await storeFiles(items, (done, all) => {
      const pct = Math.floor((done / all) * 100)
      if (pct === lastPct) return
      lastPct = pct
      setStatus(`Adding to app… ${pct}%`)
      showMessage(`Adding ${bookCount} book${bookCount === 1 ? '' : 's'} to the app… ${pct}%  Keep the app open.`)
    })
  } catch (e) {
    await refresh()
    showInfo('Adding stopped', [
      { text: `${(e as Error).message}.` },
      { text: 'Books that finished copying before this are kept in the app; the unfinished one was removed. Your original files were not touched.', hint: true },
    ])
    return false
  } finally {
    adding = false
    els.importBtn.disabled = false
    document.getElementById('toast')!.hidden = true
  }

  if (fromFolder) return true
  await refresh()
  showInfo('Added to the app', [
    {
      text: `${bookCount} book${bookCount === 1 ? '' : 's'} (${fmtSize(total)}) ${bookCount === 1 ? 'is' : 'are'} now stored in the app and play without choosing files, also offline.`,
    },
    { text: `You can now delete the originals from your phone (for example in the Files app) to free ${fmtSize(total)}.` },
    {
      text: keptSafe
        ? 'Keep a copy on your PC anyway: deleting this app or clearing your browser data also deletes the books stored in it.'
        : 'Keep a copy on your PC: this device may clear the app’s storage when space runs low, and deleting the app or clearing browser data deletes the books stored in it.',
      hint: true,
    },
  ])
  return true
}

/** Stop reading books from the folder; only books stored in the app remain. No files are deleted. */
async function forgetFolder() {
  const current = player.book
  if (current && !current.download) player.pause()
  await kvSet('dir', null)
  folderHandle = pendingHandle = null
  wantedBook = null
  books = books.filter(b => b.download)
  await refresh(null)
}

/**
 * Copy every book that is only in the folder into the app, then let go of the folder.
 * After this nothing needs the browser's permission anymore, so it stops asking.
 */
async function keepFolderBooks() {
  if (folderHandle && !(await folderAccess(folderHandle))) {
    showMessage('Allow access to the folder one more time, so the books can be copied into the app')
    return
  }
  const list = books.filter(b => !b.download && playable(b))
  const items: { path: string; file: File }[] = []
  try {
    for (const b of list) {
      for (const t of b.tracks) items.push({ path: t.path, file: await files.get(t.path)!.getFile() })
      const cover = b.coverPath && files.get(b.coverPath)
      if (cover) items.push({ path: b.coverPath!, file: await cover.getFile() })
    }
  } catch {
    showMessage('The folder couldn’t be read. Tap “Reconnect folder” and try again.')
    return
  }
  if (!items.length) return
  const total = items.reduce((n, i) => n + i.file.size, 0)
  if (!(await addItems(items, true))) return
  await forgetFolder()
  showInfo('Stored in the app', [
    {
      text: `${list.length} book${list.length === 1 ? '' : 's'} (${fmtSize(total)}) ${list.length === 1 ? 'is' : 'are'} now stored in the app. The app no longer uses your folder, so it won’t ask for permission again.`,
    },
    { text: `You can now delete the originals from your phone (for example in the Files app) to free ${fmtSize(total)}.` },
    {
      text: 'Keep a copy on your PC: deleting this app or clearing your browser data also deletes the books stored in it.',
      hint: true,
    },
  ])
}

async function removeFromApp(bookId: string) {
  const book = books.find(b => b.id === bookId)
  if (!book?.download) return
  const ok = confirm(
    `Remove “${book.title}” from the app?\n\nThis deletes the app’s copy (${fmtSize(bookSize(book))}). Your listening position is kept. If you also deleted the original file, the book is gone until you add it again.`,
  )
  if (!ok) return
  if (player.book?.id === bookId) player.pause()
  const paths = [...book.tracks.map(t => t.path), ...(book.coverPath ? [book.coverPath] : [])]
    .filter(p => p.startsWith(APP_PREFIX))
    .map(p => p.slice(APP_PREFIX.length))
  await removeStored(paths)
  await refresh()
  showMessage(`Removed “${book.title}” from the app`)
}

function updateCard(book: Book) {
  const card = els.library.querySelector<HTMLElement>(`.card[data-id="${book.id}"]`)
  if (!card) return
  // Completed or not changes which shelf the book sits on: draw the library again.
  if (card.classList.contains('completed') !== isCompleted(book)) return renderLibrary()
  const info = progressInfo(book)
  card.querySelector<HTMLElement>('.bar i')!.style.width = `${info.pct}%`
  card.querySelector('.time')!.textContent = info.label
}

/** Save which books the library holds, so the next start can show them instantly. */
function saveLibrary() {
  void kvSet('libraryIds', books.map(b => b.id))
}

/** Bring back the last book, paused, so resuming is one click. */
async function restoreLastBook() {
  if (player.book) return
  const last = await kvGet<string>('lastBook')
  const book = last ? books.find(b => b.id === last) : undefined
  if (book && playable(book)) await openBook(book.id, false)
}

let scanning = false
/** A book that was tapped before the folder was connected; it plays once it is. */
let wantedBook: string | null = null

/** The folder's files from this session, or null while the folder isn't connected. */
let folderEntries: FileEntry[] | null = null

/**
 * Rebuild the library from the books stored in the app plus, if connected, the
 * folder. With folder null, folder books from the saved library stay listed (they
 * just can't play until the folder is connected).
 */
async function refresh(folder: FileEntry[] | null = folderEntries) {
  const app = await storedEntries()
  folderEntries = folder
  await loadEntries([...app, ...(folder ?? [])], folder !== null)
}

async function loadEntries(entries: FileEntry[], folderIncluded = true) {
  // The files are usable straight away: books already known can play during the scan.
  files = new Map(entries.map(e => [keyOf(e), e]))
  if (folderIncluded) pendingHandle = null
  scanning = true
  if (wantedBook) {
    const id = wantedBook
    wantedBook = null
    const book = books.find(b => b.id === id)
    if (book && playable(book)) void openBook(id, true)
  }
  els.pick.disabled = true
  setStatus('Checking folder…')
  renderLibrary()

  let renderTimer = 0
  const renderSoon = () => {
    renderTimer ||= window.setTimeout(() => {
      renderTimer = 0
      renderLibrary()
    }, 250)
  }
  try {
    const lib = await scan(
      entries,
      (done, total) => setStatus(done < total ? `Reading new books ${done + 1}/${total}…` : ''),
      book => {
        const i = books.findIndex(b => b.id === book.id)
        if (i >= 0) books[i] = book
        else books.push(book)
        if (player.book?.id === book.id) player.book = book
        syncCover(book)
        renderSoon()
        void restoreLastBook()
      },
    )
    // What was scanned is the truth: drop books that are no longer there. Folder books
    // stay listed when the folder wasn't part of this scan.
    const found = new Set(lib.books.map(b => b.id))
    const kept = folderIncluded ? [] : books.filter(b => !b.download && !found.has(b.id))
    for (const b of books) if (!found.has(b.id) && !kept.includes(b)) syncCover({ ...b, cover: undefined })
    books = [...lib.books, ...kept]
    saveLibrary()
    transfer?.announce() // let other devices know what's here now
    clearTimeout(renderTimer)
    setStatus(books.length ? `${books.length} book${books.length === 1 ? '' : 's'}` : 'No audiobooks found')
    void restoreLastBook().then(followIfPlaying)
  } catch (e) {
    setStatus(`Scan failed: ${(e as Error).message}`)
  } finally {
    scanning = false
    els.pick.disabled = false
    renderLibrary()
  }
}

async function pickFolder() {
  if (!('showDirectoryPicker' in window)) {
    els.fallback.click()
    return
  }
  try {
    const handle = await (window as any).showDirectoryPicker({ id: 'audiobooks', mode: 'read' })
    await kvSet('dir', handle)
    folderHandle = handle
    await refresh(await entriesFromHandle(handle))
  } catch (e) {
    if ((e as Error).name !== 'AbortError') showMessage((e as Error).message)
  }
}

/** Ask again for the remembered folder; true once its files are usable. Needs a tap or click. */
async function reconnect(): Promise<boolean> {
  if (!pendingHandle) return false
  if ((await pendingHandle.requestPermission({ mode: 'read' })) !== 'granted') return false
  const folder = await entriesFromHandle(pendingHandle)
  const app = await storedEntries()
  folderEntries = folder
  void loadEntries([...app, ...folder]) // makes the files usable right away
  return true
}

// ---------- chapters ----------

/** Embedded chapters for a single-file book; otherwise each file is a chapter. */
function chaptersOf(book: Book): Chapter[] {
  if (book.chapters?.length) return book.chapters
  if (book.tracks.length < 2) return []
  let start = 0
  return book.tracks.map(track => {
    const chapter = { title: track.name, start }
    start += track.duration
    return chapter
  })
}

function chapterIndex(chapters: Chapter[], position: number) {
  let index = 0
  for (let i = 0; i < chapters.length; i++) if (position >= chapters[i].start - 0.25) index = i
  return index
}

/** direction −1: start of this chapter, or the previous one when already near its start. */
function skipChapter(direction: 1 | -1) {
  const book = player.book
  if (!book) return
  const chapters = chaptersOf(book)
  if (!chapters.length) return void player.skip(direction > 0 ? 30 : -15)
  const pos = player.position
  const i = chapterIndex(chapters, pos)
  if (direction > 0) {
    if (i < chapters.length - 1) void player.seek(chapters[i + 1].start)
  } else {
    void player.seek(pos - chapters[i].start > 3 || i === 0 ? chapters[i].start : chapters[i - 1].start)
  }
}

function openChapters() {
  const book = player.book
  if (!book) return
  const chapters = chaptersOf(book)
  const current = chapterIndex(chapters, player.position)
  els.chapterList.innerHTML = chapters
    .map(
      (c, i) =>
        `<button class="chapter${i === current ? ' current' : ''}" data-start="${c.start}">
          <span>${esc(c.title)}</span><span>${fmt(c.start)}</span>
        </button>`,
    )
    .join('')
  els.chapters.showModal()
  els.chapterList.querySelector('.current')?.scrollIntoView({ block: 'center' })
}

// ---------- player ----------

async function openBook(id: string, autoplay: boolean) {
  let book = books.find(b => b.id === id)
  if (!book) return
  // Another book picked here while showing another device's: it plays here instead.
  if (following && !quiet && player.book?.id !== id) await stopFollowing()
  if (player.book?.id === id) {
    // Tapping the book that's already open: show it big, and resume if paused.
    if (autoplay) {
      expandPlayer()
      if (!player.playing) await togglePlay()
    }
    return
  }
  // Shown from the saved library but the folder isn't connected yet in this session.
  if (!playable(book)) {
    if (pendingHandle && (await reconnect())) {
      book = books.find(b => b.id === id)
      if (!book || !playable(book)) return
    } else {
      showMessage('Choose your audiobook folder to play this book')
      wantedBook = id
      if (!pendingHandle) void pickFolder()
      return
    }
  }
  // Chrome can take folder access away again while the app sits in the background.
  // This runs on a tap, so if it's gone it can simply be asked for again here.
  // Books stored in the app never need the folder, so they never ask.
  const inFolder = book.tracks.some(t => !t.path.startsWith(APP_PREFIX))
  if (inFolder && folderHandle && !(await folderAccess(folderHandle))) {
    showMessage('The app needs permission to read your audiobook folder to play this book')
    return
  }
  if (autoplay) await freshen()
  try {
    await player.open(book, progress.get(id))
  } catch (e) {
    showMessage((e as Error).message)
    return
  }
  void kvSet('lastBook', id)
  els.player.hidden = false
  document.body.classList.add('has-player')
  els.title.textContent = book.title
  els.cover.innerHTML = els.big.innerHTML = coverHtml(book)
  for (const c of els.library.querySelectorAll('.card')) {
    c.classList.toggle('current', (c as HTMLElement).dataset.id === id)
  }
  setMediaSession(book)
  updatePlayer()
  // A book opened by a tap gets the full-screen player with its big cover; the
  // last book quietly restored at startup stays in the small bar.
  if (autoplay) {
    expandPlayer()
    await player.play()
  }
}

// ---------- full-screen player ----------

const isExpanded = () => els.player.classList.contains('expanded')
/** Wide screens get the big cover with the chapter list beside it. */
const wide = matchMedia('(min-width: 900px) and (min-height: 541px)')
/** Whether the chapter list beside the cover is wanted. */
let sidePanel = true
let sideKey = ''
let sideCurrent = -1

/** Keep the chapter list beside the cover in step with the book and the position. */
function renderSide(book: Book, chapters: Chapter[], current: number) {
  const key = `${book.id}|${chapters.length}`
  if (key !== sideKey) {
    sideKey = key
    sideCurrent = -1
    els.sideList.innerHTML = chapters
      .map(c => `<button class="chapter" data-start="${c.start}"><span>${esc(c.title)}</span><span>${fmt(c.start)}</span></button>`)
      .join('')
  }
  if (current !== sideCurrent) {
    els.sideList.children[sideCurrent]?.classList.remove('current')
    els.sideList.children[current]?.classList.add('current')
    sideCurrent = current
    centerSide()
  }
}

function centerSide() {
  const el = els.sideList.children[sideCurrent] as HTMLElement | undefined
  if (!el || !els.sideList.clientHeight) return
  const top = el.offsetTop - els.sideList.offsetTop
  // Leave it alone while the current chapter is comfortably in view.
  const seen = top - els.sideList.scrollTop
  if (seen < 0 || seen > els.sideList.clientHeight - el.offsetHeight) {
    els.sideList.scrollTop = top - els.sideList.clientHeight / 2 + el.offsetHeight / 2
  }
}

function expandPlayer() {
  if (els.player.hidden || isExpanded()) return
  els.player.classList.add('expanded')
  document.body.classList.add('player-open')
  // An extra history step, so the phone's back gesture closes the big player
  // instead of leaving the app.
  history.pushState({ player: true }, '')
  updatePlayer() // the bar's width changed
  centerSide()
}

function collapsePlayer(viaHistory = false) {
  if (!isExpanded()) return
  els.player.classList.remove('expanded')
  document.body.classList.remove('player-open')
  if (!viaHistory && history.state?.player) history.back()
  updatePlayer()
}

window.addEventListener('popstate', () => collapsePlayer(true))
document.querySelector('#player .now')!.addEventListener('click', () => expandPlayer())
$('p-collapse').addEventListener('click', () => collapsePlayer())
document.addEventListener('keydown', e => {
  if (e.key !== 'Escape' || document.querySelector('dialog[open]')) return
  if (!els.deviceMenu.hidden) els.deviceMenu.hidden = true
  else if (isExpanded()) collapsePlayer()
})

/**
 * In the Android app (android/, MainActivity.java), the app shows the phone's own
 * media controls (lock screen, notification, headphone buttons) for what this page
 * reports, and passes their presses back.
 */
let androidSent = { key: '', at: 0, position: 0, playing: false, rate: 1 }
let androidCoverFor = ''
function tellAndroid() {
  const book = player.book
  if (!book) return
  const position = player.position
  const playing = player.playing
  const rate = player.audio.playbackRate || 1
  const chapters = chaptersOf(book)
  const chapter = chapters.length ? chapters[chapterIndex(chapters, position)].title : ''
  const key = JSON.stringify([book.id, book.title, book.author, chapter, playing, rate, Math.round(book.duration)])
  // While playing the phone counts the time on by itself: send only changes, jumps,
  // and now and then a correction.
  const now = performance.now()
  const sent = androidSent
  const expected = sent.position + (sent.playing ? ((now - sent.at) / 1000) * sent.rate : 0)
  if (key === sent.key && Math.abs(position - expected) < 2 && now - sent.at < 30000) return
  androidSent = { key, at: now, position, playing, rate }
  postToAndroid({ type: 'state', id: book.id, title: book.title, author: book.author, chapter, playing, position, duration: book.duration, rate })
  const cover = coverBlobs.get(book.id)
  if (androidCoverFor !== book.id && cover) {
    androidCoverFor = book.id
    const reader = new FileReader()
    reader.onload = () => postToAndroid({ type: 'art', id: book.id, data: reader.result })
    reader.readAsDataURL(cover)
  }
}

if (IN_ANDROID_APP) {
  onAndroidMessage((m: { cmd?: string; value?: number }) => {
    if (m.cmd === 'play') {
      if (!player.playing) void togglePlay()
    } else if (m.cmd === 'pause') player.pause()
    else if (m.cmd === 'seek') void player.seek(Number(m.value) || 0)
    else if (m.cmd === 'skip') void player.skip(Number(m.value) || 0)
  })
  // Lets the app answer before the first book is reported.
  postToAndroid({ type: 'hello' })
}

/**
 * The keyboard's media buttons (and Windows' own media controls) only reach an app
 * that is making sound itself. While a speaker or TV plays, this device is quiet,
 * so a silent sound runs alongside: playing when the speaker plays, paused when it
 * is paused. The buttons then arrive here and are passed on to the speaker.
 *
 * On a phone it has a different job, see keepControlsThroughPause.
 */
let keeper: HTMLAudioElement | null = null
function syncMediaButtons() {
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = player.playing ? 'playing' : 'paused'
  if (IN_ANDROID_APP) return tellAndroid()
  if (MOBILE) return keepControlsThroughPause()
  const wanted = !!player.remote && player.playing
  if (wanted && silence().paused) void silence().play().catch(() => {})
  else if (!wanted && keeper && !keeper.paused) keeper.pause()
}

/**
 * About ten minutes into a pause, the phone takes away a paused app's lock-screen
 * and headphone controls, so the book can't be resumed without opening the app.
 * A sound that is still running stops that, so a few minutes into a pause the
 * silent sound starts and runs until the book plays again or the app is closed.
 *
 * Not from the start of the pause: while it runs, the phone thinks the app is
 * playing and drops every "play" command. Earbuds that send separate play and
 * pause commands (rather than one play/pause) would then need two presses.
 * During a long pause that can still happen; the "pause" handler turns a pause
 * command on a paused book into play, so the second press always works.
 *
 * Started once per pause: if the phone stops it (another app started playing),
 * it stays stopped until the book plays again.
 */
const KEEP_CONTROLS_AFTER_MS = 4 * 60 * 1000
let pauseTimer = 0
function keepControlsThroughPause() {
  if (player.playing) {
    clearTimeout(pauseTimer)
    pauseTimer = 0
    if (keeper && !keeper.paused) keeper.pause()
  } else if (!pauseTimer) {
    pauseTimer = window.setTimeout(() => {
      if (!player.playing) void silence().play().catch(() => {})
    }, KEEP_CONTROLS_AFTER_MS)
  }
}

function silence() {
  if (!keeper) {
    // Ten seconds of silence, repeated; shorter sounds don't count for the media buttons.
    const rate = 8000
    const wav = new DataView(new ArrayBuffer(44 + rate * 10))
    const text = (at: number, s: string) => [...s].forEach((c, i) => wav.setUint8(at + i, c.charCodeAt(0)))
    text(0, 'RIFF')
    wav.setUint32(4, 36 + rate * 10, true)
    text(8, 'WAVEfmt ')
    wav.setUint32(16, 16, true)
    wav.setUint16(20, 1, true)
    wav.setUint16(22, 1, true)
    wav.setUint32(24, rate, true)
    wav.setUint32(28, rate, true)
    wav.setUint16(32, 1, true)
    wav.setUint16(34, 8, true)
    text(36, 'data')
    wav.setUint32(40, rate * 10, true)
    new Uint8Array(wav.buffer, 44).fill(128) // the middle value: no sound
    keeper = new Audio(URL.createObjectURL(new Blob([wav.buffer], { type: 'audio/wav' })))
    keeper.loop = true
  }
  return keeper
}

function updatePlayer() {
  const book = player.book
  if (!book) return
  syncMediaButtons()
  shareNow()
  updateWhere()
  const pos = player.position
  els.play.innerHTML = player.playing ? PAUSE_ICON : PLAY_ICON
  els.play.setAttribute('aria-label', player.playing ? 'Pause' : 'Play')
  const chapters = chaptersOf(book)
  const hasChapters = chapters.length > 0
  const current = hasChapters ? chapterIndex(chapters, pos) : -1
  const perChapter = hasChapters && scale === 'chapter'
  els.prev.hidden = els.next.hidden = els.chaptersBtn.hidden = els.chaptersUnder.hidden = els.scale.hidden = !hasChapters
  els.scale.parentElement!.hidden = !hasChapters
  const scaleMode = perChapter ? 'chapter' : 'book'
  if (els.scale.dataset.mode !== scaleMode) {
    els.scale.dataset.mode = scaleMode
    els.scale.innerHTML = perChapter ? WIDEN_ICON : NARROW_ICON
    els.scale.title = perChapter ? 'Show the whole book on the timeline' : 'Show only this chapter on the timeline'
    els.scale.setAttribute('aria-label', els.scale.title)
  }
  els.sub.textContent = hasChapters ? chapters[current].title : book.author
  // The narrow full-screen player spells these out in separate lines.
  const setText = (el: HTMLElement, text: string) => {
    if (el.textContent !== text) el.textContent = text
  }
  const minutesLeft = Math.ceil(Math.max(0, book.duration - pos) / 60)
  const leftText = minutesLeft >= 60 ? `${Math.floor(minutesLeft / 60)}h ${minutesLeft % 60}m` : `${minutesLeft}m`
  const done = book.duration ? Math.min(100, Math.floor((pos / book.duration) * 100)) : 0
  setText(els.progressLine, `${leftText} left · ${done}% completed`)
  setText(els.chapterBig, hasChapters ? chapters[current].title : book.title)
  // No "chapter 3 of 40": with an intro chapter the number is off by one anyway.
  setText(els.byline, book.author)
  const side = hasChapters && sidePanel
  els.player.classList.toggle('no-side', !side)
  els.chaptersBtn.classList.toggle('on', side && isExpanded() && wide.matches)
  if (hasChapters) renderSide(book, chapters, current)
  renderMarks(book, chapters, hasChapters && !perChapter)

  // While the thumb is being dragged the timeline keeps its span, even across a chapter change.
  if (!dragging) {
    barStart = perChapter ? chapters[current].start : 0
    barEnd = perChapter ? (chapters[current + 1]?.start ?? book.duration) : book.duration
    // Exact values, not whole seconds, so the thumb and the line always agree.
    els.seek.max = String(Math.max(1, barEnd - barStart))
    els.seek.value = String(pos - barStart)
    showBarTime(pos - barStart)
  }
  if (player.playing) startBarAnimation()
}

/**
 * The audio element only reports its time a few times a second, which makes the
 * timeline jump. While playing, read the time every frame instead so it glides.
 */
let barFrame = 0
function startBarAnimation() {
  if (barFrame) return
  const step = () => {
    barFrame = 0
    if (!player.playing || !player.book) return
    const pos = player.position
    if (pos < barStart || pos >= barEnd) {
      updatePlayer() // crossed into another chapter: the timeline's span changes
    } else if (!dragging) {
      els.seek.value = String(pos - barStart)
      showBarTime(pos - barStart)
    }
    barFrame = requestAnimationFrame(step)
  }
  barFrame = requestAnimationFrame(step)
}

/** Times and fill for a point on the timeline, in seconds from its left end. */
function showBarTime(value: number) {
  const length = Math.max(1, barEnd - barStart)
  const cur = fmt(value)
  const left = `−${fmt(length - value)}`
  if (els.cur.textContent !== cur) els.cur.textContent = cur
  if (els.left.textContent !== left) els.left.textContent = left
  // On the wrapper, so both the slider and the glowing fill behind it read it.
  els.seek.parentElement!.style.setProperty('--f', String(Math.min(1, Math.max(0, value / length))))
}

/** Whole-book view: a mark on the bar at each chapter start. */
function renderMarks(book: Book, chapters: Chapter[], show: boolean) {
  els.ticks.hidden = !show
  if (!show) return
  const width = els.ticks.clientWidth
  const key = `${book.id}|${book.duration}|${chapters.length}|${width}`
  if (key !== marksKey && book.duration > 0 && width > 0) {
    marksKey = key
    // No mark at the very start. Marks closer than 6px to the previous one are left out,
    // so a book with 100+ chapters on a phone still shows a readable bar.
    const MIN_GAP = 6
    let lastX = 0
    const marks: string[] = []
    for (const c of chapters.slice(1)) {
      const fraction = Math.min(1, c.start / book.duration)
      const x = fraction * width
      if (x - lastX < MIN_GAP || width - x < MIN_GAP / 2) continue
      lastX = x
      marks.push(`<i style="left:${(fraction * 100).toFixed(3)}%"></i>`)
    }
    els.ticks.innerHTML = marks.join('')
  }
}

function setMediaSession(book: Book) {
  if (!('mediaSession' in navigator)) return
  const art = covers.get(book.id)
  navigator.mediaSession.metadata = new MediaMetadata({
    title: book.title,
    artist: book.author,
    artwork: art ? [{ src: art }] : [],
  })
  const ms = navigator.mediaSession
  ms.setActionHandler('play', () => void togglePlay())
  // While the silent sound runs through a long pause, a phone still counts the app
  // as playing and sends "pause" for its button: on a paused book that means play.
  ms.setActionHandler('pause', () => (player.playing ? player.pause() : void togglePlay()))
  ms.setActionHandler('seekbackward', () => void player.skip(-15))
  ms.setActionHandler('seekforward', () => void player.skip(30))
  ms.setActionHandler('previoustrack', () => skipChapter(-1))
  ms.setActionHandler('nexttrack', () => skipChapter(1))
}

player.onChange = updatePlayer
player.onError = showMessage
player.onProgress = p => {
  // Nothing moved (a save on going to the background, a pause of a paused book):
  // keep the old record and its time, or this stale place would count as newer
  // than what another device played meanwhile, and overwrite it.
  const old = progress.get(p.bookId)
  if (old && old.finished === p.finished && old.trackIndex === p.trackIndex && Math.abs(old.time - p.time) < 1) return
  // An earned book stays earned through passive saves (pausing, going to the background,
  // opening it). Only really listening to it again, past the first half minute, takes it back.
  if (old?.finished && !p.finished && !(player.playing && p.position > 30)) return
  progress.set(p.bookId, p)
  void putProgress(p)
  if (player.book) updateCard(player.book)
  sync.queue(p)
  // A pause, seek-while-paused or finished book goes out straight away.
  if (!player.playing) void sync.flush()
}

// ---------- where the sound comes out: this device, another audio output, or a Wi-Fi speaker / TV ----------

interface NetDevice {
  id: string
  name: string
  kind: 'upnp' | 'cast'
  icon: 'speaker' | 'tv'
}

/** Offered by the Windows program (electron/preload.cjs); missing in a browser. */
interface Native {
  scan(): Promise<NetDevice[]>
  onDevices(callback: (list: NetDevice[]) => void): void
  onStatus(callback: (status: RemoteStatus) => void): void
  open(id: string): Promise<void>
  load(file: Blob, info: object): Promise<void>
  command(name: 'play' | 'pause' | 'seek' | 'volume' | 'rate', value?: number): Promise<void>
  close(): Promise<void>
}

/** Wi-Fi speakers: through the Windows program, or the Android app. */
const native = ((window as any).audiobooksNative ?? androidSpeakers()) as Native | undefined
const canPickOutput = 'setSinkId' in HTMLMediaElement.prototype
const ICONS = {
  speaker: els.device.innerHTML,
  tv: '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill-rule="evenodd" d="M4 5h16a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zm1 2v8h14V7zM8 19h8v1.5H8z"/></svg>',
  volume: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9zm11.5 3a4 4 0 0 0-2-3.5v7a4 4 0 0 0 2-3.5z"/></svg>',
  muted:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9zM15.3 9.3l1.7 1.7 1.7-1.7 1 1-1.7 1.7 1.7 1.7-1 1-1.7-1.7-1.7 1.7-1-1 1.7-1.7-1.7-1.7z"/></svg>',
}
const HERE = /phone|tablet|iPad/.test(DEVICE_NAME) ? 'This device' : 'This computer'

let netDevices: NetDevice[] = []
/** The speaker or TV playing now, if any. */
let activeDevice: NetDevice | null = null
let connecting: string | null = null
/** Other audio outputs of this device (headphones, Bluetooth speakers…). */
let sinks: MediaDeviceInfo[] = []
let sinkId = ''
/** This device's own volume; a speaker's volume lives on the speaker. */
let localVolume = 1
let beforeMute = 1

/** What the Windows program says went wrong, without its technical prefix. */
const nativeError = (e: unknown) => (e as Error).message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '')

/** A fresh one per connection, so the player can tell two connections apart. */
function makeRemote(n: Native): Remote {
  return {
    load: (file, info) => n.load(file, info),
    play: () => n.command('play'),
    pause: () => n.command('pause'),
    seek: time => n.command('seek', time),
    setRate: rate => void n.command('rate', rate).catch(() => {}),
  }
}

function showVolume(level: number) {
  els.volume.value = String(level)
  els.volume.style.setProperty('--v', String(level))
  els.mute.innerHTML = level > 0 ? ICONS.volume : ICONS.muted
  els.mute.title = level > 0 ? 'Mute' : 'Unmute'
  els.mute.setAttribute('aria-label', els.mute.title)
}

let volumeTimer = 0
let volumeTouched = 0
function setVolume(level: number) {
  showVolume(level)
  volumeTouched = Date.now()
  if (activeDevice && native) {
    // A speaker takes a moment per change: send the latest value a few times a second at most.
    volumeTimer ||= window.setTimeout(() => {
      volumeTimer = 0
      void native.command('volume', Number(els.volume.value)).catch(() => {})
    }, 150)
  } else {
    localVolume = player.audio.volume = level
    void kvSet('volume', level)
  }
}

function showOutput() {
  const followedName = following ? (elsewhere.get(following)?.name ?? '') : ''
  els.device.classList.toggle('on', !!activeDevice || !!sinkId || !!following)
  els.deviceName.hidden = !activeDevice && !following
  els.deviceName.textContent = activeDevice?.name ?? followedName
  els.device.innerHTML = following ? deviceIcon(followedName) : ICONS[activeDevice?.icon ?? 'speaker']
  // In the bar's options (computers): only when there is somewhere else to play.
  els.device.hidden = MOBILE || (!native && !canPickOutput && !remoteDevices.length && !following)
  updateWhere()
  if (!els.deviceMenu.hidden) renderDeviceMenu()
}

function renderDeviceMenu() {
  const row = (attrs: string, icon: string, name: string, note: string, current: boolean) =>
    `<button class="device${current ? ' current' : ''}" ${attrs}>${icon}<span>${esc(name)}${note ? `<small>${esc(note)}</small>` : ''}</span></button>`
  const local = !activeDevice && !following
  const hereIcon = MOBILE ? DEVICE_ICONS.phone : DEVICE_ICONS.computer
  let html = row('data-sink=""', hereIcon, HERE, sinks.length ? 'Usual speakers' : '', local && !sinkId)
  for (const s of sinks) {
    html += row(`data-sink="${esc(s.deviceId)}"`, ICONS.speaker, s.label, 'Connected to this computer', local && sinkId === s.deviceId)
  }
  // The account's other devices with the app open.
  for (const d of remoteDevices) {
    const now = elsewhere.get(d.id)?.state.now
    const note = following === d.id ? (player.playing ? 'Playing now' : 'Paused') : now?.playing ? `Playing “${now.title}”` : 'Nextpage'
    const current = following === d.id && !elsewhere.get(d.id)?.state.now?.output
    html += row(`data-peer="${esc(d.id)}"`, deviceIcon(d.name), d.name, note, current)
  }
  for (const d of netDevices) {
    const note = connecting === d.id ? 'Connecting…' : d.kind === 'cast' ? 'Google Cast' : 'Wi-Fi speaker'
    html += row(`data-net="${esc(d.id)}"`, ICONS[d.icon], d.name, note, activeDevice?.id === d.id)
  }
  // Speakers and TVs that another device (the Windows program) can play on.
  let throughOthers = 0
  for (const d of remoteDevices) {
    const state = elsewhere.get(d.id)?.state
    if (!state?.speakers.length) continue
    html += `<p class="hint">Through your ${esc(d.name)}</p>`
    for (const s of state.speakers) {
      throughOthers++
      const current = following === d.id && state.now?.output === s.name
      const kind = s.kind === 'cast' ? 'Google Cast' : 'Wi-Fi speaker'
      html += row(`data-peer="${esc(d.id)}" data-out="${esc(s.id)}"`, ICONS[s.icon === 'tv' ? 'tv' : 'speaker'], s.name, kind, current)
    }
  }
  if (!native && !throughOthers) {
    html += remoteDevices.length
      ? '<p class="hint">Wi-Fi speakers and TVs show up here while the Windows program of this app is open.</p>'
      : '<p class="hint">Wi-Fi speakers and TVs can be chosen in the Windows program of this app. Your other devices show up here while the app is open on them.</p>'
  } else if (native && !netDevices.length) {
    html += '<p class="hint">Looking for speakers and TVs on your Wi-Fi…</p>'
  }
  els.deviceMenu.innerHTML = html
}

async function findSinks() {
  if (!canPickOutput) return
  try {
    const all = await navigator.mediaDevices.enumerateDevices()
    // Without a name the browser is keeping the list private; nothing to offer then.
    sinks = all.filter(d => d.kind === 'audiooutput' && d.label && !['default', 'communications'].includes(d.deviceId))
  } catch {
    sinks = []
  }
  if (sinkId && !sinks.some(s => s.deviceId === sinkId)) sinkId = ''
}

/** Back to this device, on the given audio output ('' is the usual one). */
async function playHere(sink: string) {
  if (activeDevice) {
    activeDevice = null
    await player.setRemote(null)
    void native?.close().catch(() => {})
    showVolume(localVolume)
  }
  try {
    if (canPickOutput) await (player.audio as any).setSinkId(sink)
    sinkId = sink
    void kvSet('sink', sink)
  } catch (e) {
    showMessage(`Couldn’t switch the sound: ${(e as Error).message}`)
  }
  showOutput()
}

async function playOn(device: NetDevice) {
  if (!native || connecting || activeDevice?.id === device.id) return
  const resume = player.playing
  connecting = device.id
  renderDeviceMenu()
  try {
    // Leave the previous speaker first, holding the position here meanwhile.
    if (activeDevice) await player.setRemote(null, false)
    activeDevice = null
    await native.open(device.id)
    activeDevice = device
    await player.setRemote(makeRemote(native), false)
    if (resume) await player.play()
  } catch (e) {
    activeDevice = null
    await player.setRemote(null, false).catch(() => {})
    void native.close().catch(() => {})
    showVolume(localVolume)
    showMessage(`Couldn’t play on ${device.name}: ${nativeError(e)}`)
  } finally {
    connecting = null
    showOutput()
  }
}

async function initOutput() {
  localVolume = (await kvGet<number>('volume')) ?? 1
  player.audio.volume = localVolume
  showVolume(localVolume)
  // Not on phones and tablets (an iPhone would otherwise offer it); computers only.
  els.device.hidden = MOBILE || (!native && !canPickOutput)
  const saved = await kvGet<string>('sink')
  if (saved && canPickOutput && !MOBILE) {
    await findSinks()
    if (sinks.some(s => s.deviceId === saved)) await playHere(saved)
  }

  native?.onDevices(list => {
    netDevices = list
    shareNow(true) // the other devices can offer them too
    if (!els.deviceMenu.hidden) renderDeviceMenu()
  })
  native?.onStatus(status => {
    if (!activeDevice) return
    if (status.state === 'closed') {
      const name = activeDevice.name
      activeDevice = null
      void player.setRemote(null, false)
      showVolume(localVolume)
      showOutput()
      showMessage(`No longer playing on ${name}`)
      return
    }
    // Not while the slider is being used: the speaker's answer lags behind it.
    if (status.volume != null && Date.now() - volumeTouched > 2000) showVolume(status.volume)
    player.remoteStatus(status)
  })
  navigator.mediaDevices?.addEventListener?.('devicechange', async () => {
    await findSinks()
    if (!els.deviceMenu.hidden) renderDeviceMenu()
  })
}

/** Open or close the list of places to play, under the button that was pressed. */
async function toggleDeviceMenu(button: HTMLElement) {
  const wrap = button.parentElement!
  if (!els.deviceMenu.hidden && els.deviceMenu.parentElement === wrap) {
    els.deviceMenu.hidden = true
    return
  }
  wrap.append(els.deviceMenu)
  els.deviceMenu.hidden = false
  renderDeviceMenu()
  // The Windows program (named "PC") has speakers: it looks for them again too.
  for (const [id, e] of elsewhere) if (e.state.speakers.length || /^PC\b/.test(e.name)) transfer?.command(id, { cmd: 'scan' })
  void native
    ?.scan()
    .then(list => {
      netDevices = list
      if (!els.deviceMenu.hidden) renderDeviceMenu()
    })
    // The Android app may not be allowed onto the home network; say how to allow it.
    .catch(e => IN_ANDROID_APP && showMessage(nativeError(e)))
  await findSinks()
  if (!els.deviceMenu.hidden) renderDeviceMenu()
}
els.device.addEventListener('click', () => void toggleDeviceMenu(els.device))
els.out.addEventListener('click', () => void toggleDeviceMenu(els.out))
els.deviceMenu.addEventListener('click', e => {
  const item = (e.target as HTMLElement).closest<HTMLElement>('.device')
  if (!item) return
  void (async () => {
    if (item.dataset.peer) {
      els.deviceMenu.hidden = true
      await playOnPeer(item.dataset.peer, item.dataset.out)
      return
    }
    // Somewhere on this device: first take the book back from the other device.
    const wasPlaying = player.playing
    if (following) await takeHere(false)
    if (item.dataset.net) {
      const device = netDevices.find(d => d.id === item.dataset.net)
      if (device) await playOn(device)
    } else {
      await playHere(item.dataset.sink ?? '')
    }
    if (wasPlaying && !player.playing) await player.play()
  })()
})
// A click anywhere else closes the list.
document.addEventListener('pointerdown', e => {
  if (!els.deviceMenu.hidden && !(e.target as HTMLElement).closest('.device-wrap')) els.deviceMenu.hidden = true
})
els.volume.addEventListener('input', () => setVolume(Number(els.volume.value)))
els.mute.addEventListener('click', () => {
  const level = Number(els.volume.value)
  if (level > 0) {
    beforeMute = level
    setVolume(0)
  } else setVolume(beforeMute || 1)
})

// ---------- listening on another device ----------
//
// Every device with the app open tells the others what it plays (book, position,
// playing or paused). While one plays, the others show it ("Playing on PC") and
// their buttons control it: they "follow" it, through a Remote like a speaker's.
// Only one device plays at a time: the one that started last; the others pause.

/** What each of the account's other devices with the app open last reported. */
const elsewhere = new Map<string, { name: string; state: DeviceNow }>()
/** The device this one shows and controls, while the book plays (or is paused) there. */
let following: string | null = null
/** True while applying another device's state here, so nothing is sent back to it. */
let quiet = false
/** When playback last started on this device itself (Date.now()); the latest start wins. */
let playingSince = 0
let wasPlayingHere = false
let myDeviceId = ''
let whereKey = ''

const DEVICE_ICONS = {
  computer: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 5h18v11H3zm2 2v7h14V7zM8 18h8v2H8z"/></svg>',
  phone:
    '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill-rule="evenodd" d="M8 2h8a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2zm0 2v16h8V4zm3 13h2v1.5h-2z"/></svg>',
}
const deviceIcon = (name: string) => (/phone|tablet|iPad/i.test(name) ? DEVICE_ICONS.phone : DEVICE_ICONS.computer)

/** Seconds before the start of this file of the book. */
const offsetOf = (book: Book, trackIndex: number) =>
  book.tracks.slice(0, trackIndex).reduce((sum, t) => sum + t.duration, 0)

function nowHere(): DeviceNow {
  const speakers = native ? netDevices.map(({ id, name, kind, icon }) => ({ id, name, kind, icon })) : []
  const book = player.book
  if (!book || following) return { now: null, speakers }
  return {
    now: {
      bookId: book.id,
      title: book.title,
      author: book.author,
      trackIndex: player.trackIndex,
      time: player.trackTime,
      position: player.position,
      playing: player.playing,
      rate: player.audio.defaultPlaybackRate || 1,
      since: playingSince,
      output: activeDevice?.name ?? null,
    },
    speakers,
  }
}

let shared = { key: '', at: 0, position: 0, playing: false, rate: 1 }
/** Tell the other devices what plays here: on changes and jumps, and now and then while playing. */
function shareNow(force = false) {
  const playingHere = !following && player.playing
  if (playingHere && !wasPlayingHere) playingSince = Date.now()
  wasPlayingHere = playingHere
  if (!transfer) return
  const state = nowHere()
  const n = state.now
  const key = JSON.stringify([n?.bookId, n?.playing, n?.trackIndex, n?.rate, n?.output, state.speakers.map(s => s.id)])
  const at = performance.now()
  const position = n?.position ?? 0
  const expected = shared.position + (shared.playing ? ((at - shared.at) / 1000) * shared.rate : 0)
  if (!force && key === shared.key && Math.abs(position - expected) < 2 && (!n?.playing || at - shared.at < 30000)) return
  shared = { key, at, position, playing: !!n?.playing, rate: n?.rate ?? 1 }
  transfer.shareNow(state)
}

/** Another device's buttons for this one's playback; quiet while applying that device's own state. */
function deviceRemote(id: string): Remote {
  const send = (command: Command) => {
    if (!quiet) transfer?.command(id, command)
  }
  const positionAt = (time: number) => (player.book ? offsetOf(player.book, player.trackIndex) + time : time)
  return {
    // Moving to another file of the book.
    load: async (_file, info) => send({ cmd: 'seek', position: positionAt(info.time) }),
    play: async () => send({ cmd: 'play' }),
    pause: async () => send({ cmd: 'pause' }),
    seek: async time => send({ cmd: 'seek', position: positionAt(time) }),
    setRate: rate => send({ cmd: 'rate', rate }),
  }
}

function onNow(from: string, name: string, state: DeviceNow) {
  elsewhere.set(from, { name, state })
  const now = state.now
  if (following === from) {
    if (now) void applyFollowed(from)
    else void stopFollowing()
  } else if (now?.playing) {
    // Something started playing there. Only one device plays: the one that started last.
    const followedNow = following ? elsewhere.get(following)?.state.now : null
    const mine = following ? (followedNow?.playing ? followedNow.since : 0) : player.playing ? playingSince : 0
    const theirsLater = now.since > mine || (now.since === mine && from > (following ?? myDeviceId))
    if (theirsLater) {
      if (!following && player.playing) player.pause()
      void startFollowing(from)
    }
  }
  updateWhere()
  if (!els.deviceMenu.hidden) renderDeviceMenu()
}

/** Show and control what plays on that device, if this device has the book too. */
async function startFollowing(id: string) {
  const now = elsewhere.get(id)?.state.now
  const book = now && books.find(b => b.id === now.bookId)
  if (!now || !book || !playable(book)) return
  if (activeDevice) await playHere(sinkId) // leave this device's own speaker
  quiet = true
  try {
    if (following) {
      following = null
      await player.setRemote(null, false)
    }
    if (player.book?.id !== book.id) await openBook(book.id, false)
    if (player.book?.id !== book.id) return
    following = id
    await player.setRemote(deviceRemote(id), false)
  } finally {
    quiet = false
  }
  await applyFollowed(id, true)
  shareNow(true)
  showOutput()
}

let followTimer = 0
/** Bring the player in step with the followed device's latest report. */
async function applyFollowed(id: string, force = false) {
  const now = elsewhere.get(id)?.state.now
  if (!now || following !== id) return
  const held = !force && player.remoteHeld
  if (player.book?.id !== now.bookId) {
    // That device moved on to another book.
    await stopFollowing()
    return startFollowing(id)
  }
  quiet = true
  try {
    if (now.trackIndex !== player.trackIndex) await player.goto(now.trackIndex, now.time)
    if (now.rate !== (player.audio.defaultPlaybackRate || 1)) {
      player.setRate(now.rate)
      els.speed.value = String(now.rate)
    }
  } finally {
    quiet = false
  }
  // Just after a button press here the report may still describe the old state; look again shortly.
  if (held) {
    clearTimeout(followTimer)
    followTimer = window.setTimeout(() => void applyFollowed(id, true), 2600)
    return
  }
  player.remoteStatus({ state: now.playing ? 'playing' : 'paused', time: now.time, rate: now.rate }, true)
}

/** Stop showing the other device; the book stays open here, paused at the same place. */
async function stopFollowing() {
  if (!following) return
  following = null
  clearTimeout(followTimer)
  quiet = true
  try {
    await player.setRemote(null, false)
  } finally {
    quiet = false
  }
  shareNow(true)
  showOutput()
}

/** Continue here what plays on the followed device. */
async function takeHere(play: boolean) {
  const id = following
  if (!id) return
  await stopFollowing()
  transfer?.command(id, { cmd: 'pause' })
  if (play) await player.play()
}

/** Move the book to another device (optionally onto one of its speakers), where it starts playing. */
async function playOnPeer(id: string, output?: string) {
  if (following === id) {
    if (output !== undefined) transfer?.command(id, { cmd: 'output', output })
    return
  }
  const book = player.book
  if (!book || !transfer) return
  const position = player.position
  if (following) {
    transfer.command(following, { cmd: 'pause' })
    await stopFollowing()
  } else {
    player.pause()
    if (activeDevice) await playHere(sinkId)
  }
  transfer.command(id, { cmd: 'take', bookId: book.id, position, playing: true, output })
}

function onCommand(_from: string, c: Command) {
  if (c.cmd === 'play') {
    if (!player.playing) void togglePlay()
  } else if (c.cmd === 'pause') player.pause()
  else if (c.cmd === 'seek') void player.seek(c.position)
  else if (c.cmd === 'rate') {
    player.setRate(c.rate)
    els.speed.value = String(c.rate)
    void kvSet('speed', c.rate)
  } else if (c.cmd === 'scan') {
    void native
      ?.scan()
      .then(list => {
        netDevices = list
        shareNow(true)
      })
      .catch(() => {})
  } else if (c.cmd === 'output') void switchOutput(c.output)
  else if (c.cmd === 'take') void takeOver(c)
}

async function switchOutput(output: string) {
  const device = netDevices.find(d => d.id === output)
  if (device) await playOn(device)
  else await playHere(sinkId)
}

/** Another device hands its book over: continue it here. */
async function takeOver(c: Extract<Command, { cmd: 'take' }>) {
  await stopFollowing()
  const book = books.find(b => b.id === c.bookId)
  if (!book || !playable(book)) {
    showMessage(`“${book?.title ?? 'That book'}” can’t play on this ${DEVICE_NAME}: it isn’t in this device’s library`)
    return
  }
  if (player.book?.id !== book.id) await openBook(book.id, false)
  if (player.book?.id !== book.id) return
  await player.seek(c.position)
  if (c.output) await switchOutput(c.output)
  if (c.playing) await player.play()
}

/** If another device is playing now, show it here (after startup, once the library is in). */
function followIfPlaying() {
  if (following || player.playing) return
  let latest: [string, NowPlaying] | null = null
  for (const [id, e] of elsewhere) {
    const n = e.state.now
    if (n?.playing && (!latest || n.since > latest[1].since)) latest = [id, n]
  }
  if (latest) void startFollowing(latest[0])
}

/** The list of online devices changed: forget the ones that left. */
function devicesChanged() {
  const online = new Set(remoteDevices.map(d => d.id))
  for (const id of elsewhere.keys()) if (!online.has(id)) elsewhere.delete(id)
  if (following && !online.has(following)) void stopFollowing()
  updateWhere()
}

/** "Playing on PC" in the small bar, and the button under the big player's buttons. */
function updateWhere() {
  const followed = following ? elsewhere.get(following) : undefined
  const output = followed?.state.now?.output
  const name = followed ? (output ? `${followed.name} · ${output}` : followed.name) : (activeDevice?.name ?? '')
  const icon = followed ? deviceIcon(followed.name) : activeDevice ? ICONS[activeDevice.icon] : ICONS.speaker
  const live = !!name && player.playing
  const key = `${name}|${live}|${icon.length}`
  if (key === whereKey) return
  whereKey = key
  els.where.hidden = !name
  els.where.classList.toggle('live', live)
  els.where.innerHTML = name ? `${icon}<span>${live ? 'Playing' : 'Paused'} on ${esc(name)}</span>` : ''
  els.out.classList.toggle('named', !!name)
  els.out.classList.toggle('live', live)
  els.outIcon.innerHTML = icon
  els.outName.textContent = name
}

// ---------- account ----------

const SYNC_LABELS: Record<SyncState, string> = {
  off: 'Sign in to sync',
  synced: 'Synced',
  syncing: 'Syncing…',
  error: 'Sync failed, will retry',
}

sync.onState = state => {
  els.account.textContent = SYNC_LABELS[state]
}

function initAccount() {
  if (!supabase) return
  const client = supabase
  els.account.hidden = false
  let userId: string | null = null

  client.auth.onAuthStateChange((_event, session) => {
    const id = session?.user.id ?? null
    els.authOut.hidden = !!session
    els.authIn.hidden = !session
    els.authUser.textContent = session?.user.email ?? ''
    void setBuddyAccount(session?.user.email)
    if (id === userId) return // token refresh, same user
    userId = id
    // Deferred: Supabase must not be called from inside this callback.
    setTimeout(async () => {
      sync.setRemote(id ? supabaseRemote(client, id, bookId => books.find(b => b.id === bookId)?.title) : null)
      // Find this account's other devices, for sending books between them.
      transfer?.stop()
      transfer = null
      remoteDevices = []
      // A development copy never offers its (test) books to the account's real devices
      // unless explicitly testing transfers with ?device=…
      if (id && appStorageSupported() && (!import.meta.env.DEV || DEV_DEVICE)) {
        myDeviceId = await deviceId()
        const t = new Transfer(client, id, transferHost(myDeviceId))
        transfer = t
        void t.start()
      }
      devicesChanged()
      renderLibrary()
    }, 0)
  })

  els.account.addEventListener('click', () => {
    els.authMsg.textContent = ''
    showDeviceStatus()
    els.auth.showModal()
  })
  els.authClose.addEventListener('click', () => els.auth.close())

  els.authForm.addEventListener('submit', async e => {
    e.preventDefault()
    const signUp = (e.submitter as HTMLButtonElement | null)?.value === 'signup'
    const credentials = { email: els.authEmail.value.trim(), password: els.authPassword.value }
    els.authMsg.textContent = signUp ? 'Creating account…' : 'Signing in…'
    const { data, error } = signUp
      ? // The confirmation email links back to this app (it must be in Supabase's allowed redirect URLs).
        await client.auth.signUp({ ...credentials, options: { emailRedirectTo: `${location.origin}/` } })
      : await client.auth.signInWithPassword(credentials)
    els.authPassword.value = ''
    if (error) els.authMsg.textContent = error.message
    else if (!data.session) els.authMsg.textContent = 'Check your email to confirm the account, then sign in.'
    else els.auth.close()
  })

  els.authNow.addEventListener('click', async () => {
    els.authMsg.textContent = 'Syncing…'
    await sync.pull()
    els.authMsg.textContent = sync.state === 'error' ? 'Could not reach the server.' : 'Up to date.'
  })
  els.authSignOut.addEventListener('click', async () => {
    await sync.flush()
    // Only this device: by default Supabase signs the account out everywhere.
    await client.auth.signOut({ scope: 'local' })
    els.auth.close()
  })
}

// Pick up what other devices did whenever this one comes back into use.
function pullSoon() {
  if (sync.active && document.visibilityState === 'visible') void sync.pullIfStale(10000)
}
window.addEventListener('focus', pullSoon)
window.addEventListener('online', pullSoon)
setInterval(() => {
  if (!player.playing) pullSoon()
}, 60000)

// ---------- events ----------

els.pick.addEventListener('click', () => void pickFolder())
els.fallback.addEventListener('change', () => {
  if (!els.fallback.files?.length) return
  usedFallback = true
  void refresh(entriesFromFiles(els.fallback.files))
})

els.library.addEventListener('click', e => {
  const target = (e.target as HTMLElement).closest<HTMLElement>(
    '[data-menu],[data-download],[data-id],[data-folder],[data-action]',
  )
  if (!target) return
  if (target.dataset.menu) openMoveDialog(target.dataset.menu)
  else if (target.dataset.action === 'pick') void pickFolder()
  else if (target.dataset.action === 'import') els.importInput.click()
  else if (target.dataset.download) void startDownload(target.dataset.device!, target.dataset.download)
  else if (target.dataset.action === 'reconnect') void reconnect()
  else if (target.dataset.action === 'keep') void keepFolderBooks()
  else if (target.dataset.action === 'forget') {
    const lost = books.filter(b => !b.download).length
    const ok = confirm(
      `Stop using the folder “${pendingHandle?.name ?? ''}”?\n\n` +
        (lost
          ? `${lost} book${lost === 1 ? ' that is' : 's that are'} only in that folder will leave the list. `
          : '') +
        'Books stored in the app stay. No files are deleted, and you can choose the folder again later.',
    )
    if (ok) void forgetFolder()
  }
  else if (target.dataset.folder) {
    openFolder = target.dataset.folder
    renderLibrary()
  } else if (target.dataset.id) void openBook(target.dataset.id, true)
})

els.importBtn.addEventListener('click', () => els.importInput.click())
els.importInput.addEventListener('change', () => {
  const chosen = [...(els.importInput.files ?? [])]
  els.importInput.value = '' // so choosing the same files again still triggers
  if (chosen.length) void addToApp(chosen)
})
$('info-close').addEventListener('click', () => els.info.close())

els.sort.addEventListener('change', () => {
  sortMode = els.sort.value as SortMode
  void kvSet('sort', sortMode)
  renderLibrary()
})
els.folderBack.addEventListener('click', () => {
  openFolder = null
  renderLibrary()
})
els.folderNew.addEventListener('click', async () => {
  const name = await askName('New folder')
  if (!name) return
  createFolder(name)
  renderLibrary()
})
els.folderRename.addEventListener('click', async () => {
  const folder = folders.find(f => f.id === openFolder)
  if (!folder) return
  const name = await askName('Rename folder', folder.name)
  if (!name) return
  folder.name = name
  saveFolders()
  renderLibrary()
})
els.folderDelete.addEventListener('click', () => {
  const folder = folders.find(f => f.id === openFolder)
  if (!folder) return
  if (!confirm(`Delete the folder “${folder.name}”? Its books go back to the main list; no files are deleted.`)) return
  folders = folders.filter(f => f !== folder)
  openFolder = null
  saveFolders()
  renderLibrary()
})
els.nameCancel.addEventListener('click', () => els.nameDialog.close())
els.moveClose.addEventListener('click', () => els.move.close())
els.moveList.addEventListener('click', async e => {
  const item = (e.target as HTMLElement).closest<HTMLElement>('button')
  const bookId = els.moveList.dataset.book
  if (!item || !bookId) return
  els.move.close()
  if (item.dataset.complete) {
    setCompleted(bookId, item.dataset.complete === '1')
  } else if ('remove' in item.dataset) {
    await removeFromApp(bookId)
  } else if ('new' in item.dataset) {
    const name = await askName('New folder')
    if (name) moveBook(bookId, createFolder(name).id)
  } else {
    moveBook(bookId, item.dataset.target || null)
  }
})

els.play.addEventListener('click', () => void togglePlay())
els.prev.addEventListener('click', () => skipChapter(-1))
els.next.addEventListener('click', () => skipChapter(1))
els.chaptersBtn.addEventListener('click', e => {
  e.stopPropagation() // it sits in the area that opens the big player
  // In the wide full-screen player the chapters sit beside the cover: show or hide them there.
  if (!isExpanded() || !wide.matches) return openChapters()
  sidePanel = !sidePanel
  void kvSet('sidePanel', sidePanel)
  updatePlayer()
  centerSide()
})
els.sideList.addEventListener('click', e => {
  const item = (e.target as HTMLElement).closest<HTMLElement>('.chapter')
  if (item) void player.seek(Number(item.dataset.start))
})
els.chaptersUnder.addEventListener('click', () => openChapters())
els.chaptersClose.addEventListener('click', () => els.chapters.close())
els.chapterList.addEventListener('click', e => {
  const item = (e.target as HTMLElement).closest<HTMLElement>('.chapter')
  if (!item) return
  void player.seek(Number(item.dataset.start))
  els.chapters.close()
})
els.back.addEventListener('click', () => void player.skip(-15))
els.fwd.addEventListener('click', () => void player.skip(30))

els.seek.addEventListener('input', () => {
  dragging = true
  showBarTime(Number(els.seek.value))
})
els.seek.addEventListener('change', async () => {
  await player.seek(barStart + Number(els.seek.value))
  dragging = false
  updatePlayer()
})

// An iPhone's slider only moves when its small dot is grabbed exactly. There the whole
// bar takes the finger instead (style.css lets touches pass through the slider itself).
if (/iPhone|iPad/.test(DEVICE_NAME)) {
  document.body.classList.add('ios')
  const track = els.seek.parentElement!
  let finger: number | null = null
  const follow = (e: PointerEvent) => {
    const box = track.getBoundingClientRect()
    // The dot's centre travels from 8px to (width − 8px).
    const f = Math.min(1, Math.max(0, (e.clientX - box.left - 8) / Math.max(1, box.width - 16)))
    els.seek.value = String(f * Number(els.seek.max))
    showBarTime(Number(els.seek.value))
  }
  track.addEventListener('pointerdown', e => {
    if (finger !== null || !player.book) return
    finger = e.pointerId
    dragging = true
    track.setPointerCapture(e.pointerId)
    follow(e)
  })
  track.addEventListener('pointermove', e => {
    if (e.pointerId === finger) follow(e)
  })
  track.addEventListener('pointerup', e => {
    if (e.pointerId !== finger) return
    finger = null
    follow(e)
    els.seek.dispatchEvent(new Event('change'))
  })
  track.addEventListener('pointercancel', e => {
    if (e.pointerId !== finger) return
    finger = null
    dragging = false
    updatePlayer()
  })
}

els.scale.addEventListener('click', e => {
  e.stopPropagation() // it sits in the area that opens the big player
  scale = scale === 'chapter' ? 'book' : 'chapter'
  void kvSet('scale', scale)
  updatePlayer()
})

els.speed.addEventListener('change', () => {
  const rate = Number(els.speed.value)
  player.setRate(rate)
  void kvSet('speed', rate)
})

els.sleep.addEventListener('change', () => {
  clearTimeout(sleepTimer)
  const minutes = Number(els.sleep.value)
  // The stopwatch lights up while a timer runs.
  els.sleep.parentElement!.classList.toggle('on', minutes > 0)
  els.sleep.parentElement!.title = minutes ? `Sleep timer: stops ${minutes} minutes after you set it` : 'Sleep timer'
  if (!minutes) return
  sleepTimer = window.setTimeout(() => {
    player.pause()
    els.sleep.value = '0'
    els.sleep.parentElement!.classList.remove('on')
    els.sleep.parentElement!.title = 'Sleep timer'
  }, minutes * 60000)
})

// ---------- full screen ----------

const fullBtn = $<HTMLButtonElement>('p-full')
const FULL_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 14H5v5h5v-2H7v-3zm-2-4h2V7h3V5H5v5zm12 7h-3v2h5v-5h-2v3zM14 5v2h3v3h2V5h-5z"/></svg>'
const UNFULL_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 16h3v3h2v-5H5v2zm3-8H5v2h5V5H8v3zm6 11h2v-3h3v-2h-5v5zm2-11V5h-2v5h5V8h-3z"/></svg>'

function showFullState() {
  const full = !!document.fullscreenElement
  fullBtn.innerHTML = full ? UNFULL_ICON : FULL_ICON
  fullBtn.title = full ? 'Leave full screen (Esc)' : 'Full screen'
  fullBtn.setAttribute('aria-label', fullBtn.title)
  fullBtn.classList.toggle('on', full)
}
// Phones (iPhone especially) can't do this; there the button stays away.
fullBtn.hidden = !document.fullscreenEnabled
showFullState()
document.addEventListener('fullscreenchange', showFullState)
fullBtn.addEventListener('click', async () => {
  if (document.fullscreenElement) return void document.exitFullscreen()
  // Whatever is on screen (the library or the big player) stays; it just fills the screen.
  try {
    await document.documentElement.requestFullscreen()
  } catch (e) {
    showMessage(`Full screen isn’t available: ${(e as Error).message}`)
  }
})

document.addEventListener('keydown', e => {
  if (!player.book || e.ctrlKey || e.metaKey || e.altKey) return
  if (/^(INPUT|SELECT|BUTTON|TEXTAREA)$/.test((e.target as HTMLElement).tagName)) return
  if (e.key === ' ') {
    e.preventDefault()
    void togglePlay()
  } else if (e.key === 'ArrowLeft') void player.skip(-15)
  else if (e.key === 'ArrowRight') void player.skip(30)
})

// Save when the tab is closed or put in the background.
window.addEventListener('pagehide', () => player.save())
// Turning the phone changes the bar's width, and with it which chapter marks fit.
window.addEventListener('resize', () => {
  if (player.book) updatePlayer()
})
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden') {
    player.save()
    void sync.flush()
  } else pullSoon()
})

// ---------- startup ----------

async function start() {
  for (const p of await getAllProgress()) progress.set(p.bookId, p)
  // Only after local progress is loaded, so a pull compares against the real local state.
  initAccount()

  const speed = await kvGet<number>('speed')
  if (speed) {
    player.setRate(speed)
    els.speed.value = String(speed)
  }

  if ((await kvGet<string>('scale')) === 'book') scale = 'book'
  sidePanel = (await kvGet<boolean>('sidePanel')) ?? true
  void initOutput()
  folders = (await kvGet<Folder[]>('folders')) ?? []
  const savedSort = await kvGet<SortMode>('sort')
  if (savedSort && [...els.sort.options].some(o => o.value === savedSort)) {
    sortMode = savedSort
    els.sort.value = savedSort
  }

  // Show the saved library at once; the folder is checked for changes afterwards.
  const ids = (await kvGet<string[]>('libraryIds')) ?? []
  books = (await Promise.all(ids.map(id => getBook(id)))).filter((b): b is Book => !!b)
  books.forEach(syncCover)
  renderLibrary()

  const handle = await kvGet<any>('dir')
  if (handle?.queryPermission) {
    folderHandle = handle
    if (await folderAccess(handle)) {
      await refresh(await entriesFromHandle(handle))
      return
    }
    pendingHandle = handle
  }
  // No folder access this session: books stored in the app still load and play.
  await refresh(null)
}

// Dev-only hook so the app can be exercised without the native folder dialog.
if (import.meta.env.DEV) {
  ;(window as any).__dev = {
    load: (items: { path: string; file: File }[]) =>
      refresh(items.map(i => ({ path: i.path, getFile: async () => i.file }))),
    refresh,
    transferHost,
    native,
    /** Link this dev tab with the other dev tabs as a device, without an account (see devFakeRealtime.ts). */
    async fakeConnect() {
      const { fakeRealtimeClient } = await import('./devFakeRealtime')
      myDeviceId = await deviceId()
      transfer?.stop()
      transfer = new Transfer(fakeRealtimeClient() as any, 'dev', transferHost(myDeviceId))
      await transfer.start()
    },
    state: () => ({ following, playing: player.playing, position: Math.round(player.position * 10) / 10, where: els.where.textContent, out: els.outName.textContent, devices: remoteDevices.map(d => d.name) }),
    setFolderHandle: (h: any) => (folderHandle = h),
    player,
    sync,
    progress,
  }
}

// Offline support for the installed app; not in dev, where it would cache stale code.
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  // When an update takes over an already-installed app, reload into it, unless a book is playing.
  const hadController = !!navigator.serviceWorker.controller
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !player.playing) location.reload()
  })
  void navigator.serviceWorker.register('sw.js').then(registration => {
    // Ask for a newer version on open and whenever the app comes back to the front.
    const check = () => void registration.update().catch(() => {})
    check()
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') check()
    })
  })
}

void start()
