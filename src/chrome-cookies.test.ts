import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { FIXTURE_PASSWORD, fixtureProfile } from './testing.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { browserDir, BROWSERS, decryptChromeValue, listProfiles, readSlackCookie, scanBrowsers } from './chrome-cookies.ts'

const PASSWORD = FIXTURE_PASSWORD
const profile = fixtureProfile

test('lists profiles with their names and whether they hold a Slack session', () => {
  const base = mkdtempSync(join(tmpdir(), 'chrome-'))
  writeFileSync(join(base, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Work' }, 'Profile 2': { name: 'Home' } } } }))
  profile(base, 'Default', [{ host: '.slack.com', name: 'd', value: 'xoxd-abc' }])
  profile(base, 'Profile 2', [{ host: '.example.com', name: 'd', value: 'x' }])
  mkdirSync(join(base, 'System Profile'))
  assert.deepEqual(listProfiles(base).map(p => [p.dir, p.name, p.hasSlack]), [['Default', 'Work', true], ['Profile 2', 'Home', false]])
  assert.deepEqual(listProfiles(join(base, 'missing')), [])
})

test('decrypts the d cookie for both database layouts and refuses anything else', async () => {
  const base = mkdtempSync(join(tmpdir(), 'chrome-'))
  profile(base, 'Default', [{ host: '.slack.com', name: 'd', value: 'xoxd-abc%2Fdef' }], 24)
  profile(base, 'Profile 1', [{ host: '.slack.com', name: 'd', value: 'xoxd-old' }], 18)
  profile(base, 'Profile 3', [{ host: '.slack.com', name: 'd', value: 'not-a-session' }])
  assert.equal(await readSlackCookie(join(base, 'Default'), async () => PASSWORD), 'xoxd-abc/def')
  assert.equal(await readSlackCookie(join(base, 'Profile 1'), async () => PASSWORD), 'xoxd-old')
  await assert.rejects(readSlackCookie(join(base, 'Profile 3'), async () => PASSWORD), /did not decrypt to a session/)
  await assert.rejects(readSlackCookie(join(base, 'Default'), async () => 'wrong'), /bad decrypt|did not decrypt/)
  assert.throws(() => decryptChromeValue(Buffer.from('v11xxxx'), PASSWORD, 24), /unsupported/)
})

test('scans Chrome and Arc, and tells a refused browser from a missing one', () => {
  const home = mkdtempSync(join(tmpdir(), 'home-'))
  assert.deepEqual(scanBrowsers(home), { profiles: [], denied: [], problem: 'no-browser' })
  const [chrome, arc] = BROWSERS.map(b => browserDir(home, b))
  profile(chrome, 'Default', [{ host: '.slack.com', name: 'd', value: 'xoxd-a' }])
  profile(arc, 'Default', [{ host: '.slack.com', name: 'd', value: 'xoxd-b' }])
  profile(arc, 'Profile 1', [])
  const all = scanBrowsers(home)
  assert.equal(all.problem, null)
  assert.deepEqual(all.profiles.map(p => [p.id, p.label, p.hasSlack]), [['chrome/Default', 'Chrome', true], ['arc/Default', 'Arc', true], ['arc/Profile 1', 'Arc', false]])
  chmodSync(arc, 0o000)
  try {
    const partial = scanBrowsers(home)
    assert.equal(partial.problem, 'denied')
    assert.deepEqual(partial.denied, ['arc'])
    assert.deepEqual(partial.profiles.map(p => p.id), ['chrome/Default'])
  } finally { chmodSync(arc, 0o755) }
})
