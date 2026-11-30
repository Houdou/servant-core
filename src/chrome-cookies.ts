import { execFile } from 'node:child_process'
import { createDecipheriv, pbkdf2Sync } from 'node:crypto'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/**
 * Chrome session import, scoped to slack.com and to the `d` cookie only.
 * The cookie value is a credential: callers keep it in memory, encrypt it before it touches disk, and never log it.
 */

/** Chromium browsers servant-core reads a Slack session from: where their profiles live and which Keychain item holds their key. */
export const BROWSERS = [
  { id: 'chrome', label: 'Chrome', root: ['Google', 'Chrome'], keychain: { service: 'Chrome Safe Storage', account: 'Chrome' } },
  { id: 'arc', label: 'Arc', root: ['Arc', 'User Data'], keychain: { service: 'Arc Safe Storage', account: 'Arc' } },
] as const
export type Browser = typeof BROWSERS[number]
export const browserDir = (home: string, b: Browser) => join(home, 'Library', 'Application Support', ...b.root)

export type ChromeProfile = { dir: string; path: string; name: string; hasSlack: boolean }

const SLACK_HOSTS = ['.slack.com', 'slack.com']

function cookiesFile(profilePath: string): string | null {
  for (const f of [join(profilePath, 'Network', 'Cookies'), join(profilePath, 'Cookies')]) if (existsSync(f)) return f
  return null
}

/** Chrome holds the database open, so it is read from a private copy (with its WAL). */
function withCopy<T>(file: string, fn: (db: DatabaseSync) => T): T {
  const dir = mkdtempSync(join(tmpdir(), 'servant-core-cookies-'))
  try {
    const copy = join(dir, 'Cookies')
    copyFileSync(file, copy)
    for (const ext of ['-wal', '-shm']) if (existsSync(file + ext)) copyFileSync(file + ext, copy + ext)
    const db = new DatabaseSync(copy)
    try { return fn(db) } finally { db.close() }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

export type BrowserProfile = ChromeProfile & { id: string; browser: Browser['id']; label: string }
export type ProfileListing = { profiles: BrowserProfile[]; problem: null | 'denied' | 'no-browser'; denied: Browser['id'][] }

/**
 * Profiles of every installed browser. A browser macOS refuses to let us read is reported as denied
 * (Full Disk Access is missing), apart from browsers that are not installed.
 */
export function scanBrowsers(home: string): ProfileListing {
  const profiles: BrowserProfile[] = []
  const denied: Browser['id'][] = []
  let installed = 0
  for (const b of BROWSERS) {
    const base = browserDir(home, b)
    if (!existsSync(base)) continue
    installed++
    try {
      profiles.push(...listProfiles(base).map(p => ({ ...p, id: `${b.id}/${p.dir}`, browser: b.id, label: b.label })))
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code
      if (code === 'EPERM' || code === 'EACCES') denied.push(b.id)
      else throw e
    }
  }
  return { profiles, denied, problem: denied.length ? 'denied' : installed ? null : 'no-browser' }
}

/** Profiles and whether each has a Slack session. Only host names and the cookie name are read here, no values. */
export function listProfiles(base: string): ChromeProfile[] {
  if (!existsSync(base)) return []
  let names: Record<string, { name?: string }> = {}
  try { names = JSON.parse(readFileSync(join(base, 'Local State'), 'utf8')).profile?.info_cache ?? {} } catch { /* no Local State */ }
  const dirs = readdirSync(base).filter(d => d === 'Default' || /^Profile \d+$/.test(d))
  return dirs.map(dir => {
    const path = join(base, dir)
    const f = cookiesFile(path)
    let hasSlack = false
    if (f) {
      try {
        hasSlack = withCopy(f, db => Number((db.prepare(`SELECT COUNT(*) AS n FROM cookies WHERE host_key IN (?, ?) AND name = 'd'`).get(...SLACK_HOSTS) as { n: number }).n) > 0)
      } catch { hasSlack = false }
    }
    return { dir, path, name: names[dir]?.name ?? dir, hasSlack }
  })
}

/** Decrypts one macOS Chrome cookie value (`v10`, AES-128-CBC, PBKDF2-SHA1 1003 rounds, salt "saltysalt"). */
export function decryptChromeValue(encrypted: Uint8Array, password: string, dbVersion: number): string {
  const buf = Buffer.from(encrypted)
  if (buf.subarray(0, 3).toString() !== 'v10') throw new Error('unsupported cookie encryption')
  const key = pbkdf2Sync(password, 'saltysalt', 1003, 16, 'sha1')
  const d = createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, ' '))
  let plain = Buffer.concat([d.update(buf.subarray(3)), d.final()])
  // Since database version 24 the plaintext starts with SHA-256(host_key).
  if (dbVersion >= 24) plain = plain.subarray(32)
  return plain.toString('utf8')
}

/** Reads and decrypts the Slack `d` cookie of one profile. `password` returns Chrome's Keychain secret. */
export async function readSlackCookie(profilePath: string, password: () => Promise<string>): Promise<string> {
  const f = cookiesFile(profilePath)
  if (!f) throw new Error('this profile has no cookie database')
  const row = withCopy(f, db => {
    const version = Number((db.prepare(`SELECT value FROM meta WHERE key = 'version'`).get() as { value: string } | undefined)?.value ?? 0)
    const r = db.prepare(`SELECT value, encrypted_value FROM cookies WHERE host_key IN (?, ?) AND name = 'd' ORDER BY last_access_utc DESC LIMIT 1`).get(...SLACK_HOSTS) as { value: string; encrypted_value: Uint8Array } | undefined
    return r ? { ...r, version } : null
  })
  if (!row) throw new Error('this profile is not signed in to Slack')
  const value = row.value || decryptChromeValue(row.encrypted_value, await password(), row.version)
  const decoded = (() => { try { return decodeURIComponent(value) } catch { return value } })()
  if (!decoded.startsWith('xoxd-')) throw new Error('the Slack cookie did not decrypt to a session')
  return decoded
}

/** A browser's Keychain secret. macOS asks the user to allow it; the secret comes back on stdout only. */
export function safeStoragePassword(k: { service: string; account: string }): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('security', ['find-generic-password', '-w', '-s', k.service, '-a', k.account], { timeout: 60_000 }, (err, out) => {
      if (err) reject(new Error(`Keychain access to ${k.service} was not granted`))
      else resolve(String(out).trim())
    })
  })
}
