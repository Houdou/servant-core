import { homedir } from 'node:os'
import { join } from 'node:path'

/** Everything servant-core keeps on disk lives under one directory, `~/.servant` unless SERVANT_HOME says otherwise. */
export function servantHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.SERVANT_HOME || join(homedir(), '.servant')
}

export function paths(home = servantHome()) {
  return {
    home,
    db: join(home, 'servant.db'),
    sock: join(home, 'servant-core.sock'),
    log: join(home, 'servant-core.log'),
    state: join(home, 'servant-core-state.json'),
  }
}
export type Paths = ReturnType<typeof paths>
