import { DatabaseSync } from 'node:sqlite';
import type { Event } from '../core/protocol.ts';
import { newer, slotOf, type Filter } from './filter.ts';
import type { Store } from './store.ts';

const MAX = 5_000;

export class SqliteStore implements Store {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS events (id TEXT PRIMARY KEY, pubkey TEXT, created_at INTEGER, kind INTEGER, slot TEXT UNIQUE, json TEXT) STRICT;
      CREATE INDEX IF NOT EXISTS by_kind ON events (kind, created_at);
      CREATE INDEX IF NOT EXISTS by_author ON events (pubkey, kind, created_at);
      CREATE TABLE IF NOT EXISTS tags (name TEXT, value TEXT, id TEXT REFERENCES events (id) ON DELETE CASCADE, PRIMARY KEY (name, value, id)) STRICT, WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS tags_id ON tags (id);
      PRAGMA foreign_keys = ON;`);
  }

  put(e: Event): boolean {
    const slot = slotOf(e) ?? null;
    this.db.exec('BEGIN');
    try {
      if (slot) {
        const old = this.db.prepare('SELECT json FROM events WHERE slot = ?').get(slot) as { json: string } | undefined;
        if (old) {
          const prev = JSON.parse(old.json) as Event;
          if (!newer(e, prev)) return this.end(false);
          this.db.prepare('DELETE FROM events WHERE id = ?').run(prev.id);
        }
      }
      const { changes } = this.db.prepare('INSERT OR IGNORE INTO events VALUES (?, ?, ?, ?, ?, ?)').run(e.id, e.pubkey, e.created_at, e.kind, slot, JSON.stringify(e));
      if (changes) {
        const add = this.db.prepare('INSERT OR IGNORE INTO tags VALUES (?, ?, ?)');
        for (const t of e.tags) if (t[0]?.length === 1 && t[1] !== undefined) add.run(t[0], t[1], e.id);
      }
      return this.end(!!changes);
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private end(result: boolean) {
    this.db.exec('COMMIT');
    return result;
  }

  query(filters: Filter[]): Event[] {
    const out = new Map<string, Event>();
    for (const f of filters) {
      const where: string[] = [];
      const args: (string | number)[] = [];
      const among = (column: string, values: (string | number)[]) => {
        where.push(`${column} IN (${values.map(() => '?').join(',') || 'NULL'})`);
        args.push(...values);
      };
      if (f.ids) among('id', f.ids);
      if (f.authors) among('pubkey', f.authors);
      if (f.kinds) among('kind', f.kinds);
      if (f.since !== undefined) { where.push('created_at >= ?'); args.push(f.since); }
      if (f.until !== undefined) { where.push('created_at <= ?'); args.push(f.until); }
      for (const [k, v] of Object.entries(f)) {
        if (k[0] !== '#' || !Array.isArray(v)) continue;
        where.push(`id IN (SELECT id FROM tags WHERE name = ? AND value IN (${v.map(() => '?').join(',') || 'NULL'}))`);
        args.push(k.slice(1), ...(v as string[]));
      }
      const limit = Math.min(f.limit ?? MAX, MAX);
      const sql = `SELECT json FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC, id LIMIT ${Number(limit) | 0}`;
      for (const row of this.db.prepare(sql).all(...args) as { json: string }[]) {
        const e = JSON.parse(row.json) as Event;
        out.set(e.id, e);
      }
    }
    return [...out.values()].sort((a, b) => b.created_at - a.created_at);
  }

  count() { return (this.db.prepare('SELECT count(*) AS n FROM events').get() as { n: number }).n; }
  close() { this.db.close(); }
}
