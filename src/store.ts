import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

/** Every entity has a table. A row is the entity as JSON plus its id and update time. Same layout as servant's `servant.db`. */
export const TABLES = ['triggers', 'threads', 'users', 'channels'] as const
export type Table = typeof TABLES[number]

/** Fields that queries filter on get a generated column and an index. */
const INDEXED: Partial<Record<Table, string[]>> = {
  triggers: ['threadKey', 'at'],
  threads: ['status', 'lastTriggerAt'],
}

/** Indexed fields that hold times; they sort and compare as numbers. */
const NUMERIC = new Set(['at', 'lastTriggerAt'])

const assertTable = (t: string): Table => {
  if (!(TABLES as readonly string[]).includes(t)) throw new Error(`unknown table ${t}`)
  return t as Table
}
const assertField = (t: Table, f: string) => {
  if (!INDEXED[t]?.includes(f)) throw new Error(`${t}.${f} is not a queryable field`)
}

export type Row = { id: string } & Record<string, unknown>

export function openStore(file: string, now: () => number = Date.now) {
  if (file !== ':memory:') mkdirSync(dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;')
  const generated = (f: string) => `"${f}" ${NUMERIC.has(f) ? 'INTEGER' : 'TEXT'} GENERATED ALWAYS AS (json_extract(data, '$.${f}')) VIRTUAL`
  for (const t of TABLES) {
    db.exec(`CREATE TABLE IF NOT EXISTS ${t} (id TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL)`)
    // A queryable field is a generated column; a database created before the field was queryable gets it added.
    const have = new Set((db.prepare(`PRAGMA table_xinfo(${t})`).all() as { name: string }[]).map(c => c.name))
    for (const f of INDEXED[t] ?? []) {
      if (!have.has(f)) db.exec(`ALTER TABLE ${t} ADD COLUMN ${generated(f)}`)
      db.exec(`CREATE INDEX IF NOT EXISTS ${t}_${f} ON ${t} ("${f}")`)
    }
  }

  return {
    put<T extends Row>(table: Table, row: T): T {
      assertTable(table)
      db.prepare(`INSERT INTO ${table} (id, data, updated_at) VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`)
        .run(row.id, JSON.stringify(row), now())
      return row
    },
    get<T extends Row>(table: Table, id: string): T | undefined {
      assertTable(table)
      const r = db.prepare(`SELECT data FROM ${table} WHERE id = ?`).get(id) as { data: string } | undefined
      return r ? JSON.parse(r.data) as T : undefined
    },
    /** All rows, or the rows whose indexed field equals a value; oldest update first. */
    list<T extends Row>(table: Table, where?: { field: string; value: string }): T[] {
      assertTable(table)
      let rows: { data: string }[]
      if (where) {
        assertField(table, where.field)
        rows = db.prepare(`SELECT data FROM ${table} WHERE "${where.field}" = ? ORDER BY updated_at, rowid`).all(where.value) as { data: string }[]
      } else rows = db.prepare(`SELECT data FROM ${table} ORDER BY updated_at, rowid`).all() as { data: string }[]
      return rows.map(r => JSON.parse(r.data) as T)
    },
    /** Newest first by a time field: at most `limit` rows, only those older than `before` when given. */
    page<T extends Row>(table: Table, o: { where?: { field: string; value: string }; order: string; limit: number; before?: number }): T[] {
      assertTable(table)
      assertField(table, o.order)
      if (!NUMERIC.has(o.order)) throw new Error(`${table}.${o.order} is not a time field`)
      const cond: string[] = [], args: (string | number)[] = []
      if (o.where) { assertField(table, o.where.field); cond.push(`"${o.where.field}" = ?`); args.push(o.where.value) }
      if (o.before !== undefined) { cond.push(`"${o.order}" < ?`); args.push(o.before) }
      const limit = Math.max(1, Math.min(1000, Math.floor(o.limit)))
      const sql = `SELECT data FROM ${table}${cond.length ? ` WHERE ${cond.join(' AND ')}` : ''} ORDER BY "${o.order}" DESC, rowid DESC LIMIT ${limit}`
      return (db.prepare(sql).all(...args) as { data: string }[]).map(r => JSON.parse(r.data) as T)
    },
    remove(table: Table, id: string): boolean {
      assertTable(table)
      return Number(db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id).changes) > 0
    },
    close() { db.close() },
  }
}
export type Store = ReturnType<typeof openStore>
