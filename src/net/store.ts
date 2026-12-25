import type { Event } from '../core/protocol.ts';
import { matches, newer, slotOf, type Filter } from './filter.ts';

export type Block = { key: string; why: string; at: number };

export interface Store {
  /** false if it was already known or an older version of something we have */
  put(e: Event): boolean;
  /** Newest first. Without a limit, everything that matches. */
  query(filters: Filter[]): Event[];
  remove(ids: string[]): void;
  count(): number;
  bytes(): number;
  /** What the operator of this node will not carry: public keys and message ids. */
  isBlocked(...keys: string[]): boolean;
  block(key: string, why: string): void;
  unblock(key: string): void;
  blocks(): Block[];
  close(): void;
}

export class MemoryStore implements Store {
  private byId = new Map<string, Event>();
  private slots = new Map<string, Event>();
  private barred = new Map<string, Block>();
  private size = 0;

  put(e: Event): boolean {
    if (this.byId.has(e.id)) return false;
    const slot = slotOf(e);
    if (slot) {
      const old = this.slots.get(slot);
      if (old && !newer(e, old)) return false;
      if (old) this.remove([old.id]);
      this.slots.set(slot, e);
    }
    this.byId.set(e.id, e);
    this.size += JSON.stringify(e).length;
    return true;
  }

  query(filters: Filter[]): Event[] {
    const out = new Map<string, Event>();
    for (const f of filters) {
      const hits = [...this.byId.values()].filter((e) => matches(f, e)).sort((a, b) => b.created_at - a.created_at);
      for (const e of f.limit === undefined ? hits : hits.slice(0, f.limit)) out.set(e.id, e);
    }
    return [...out.values()].sort((a, b) => b.created_at - a.created_at);
  }

  remove(ids: string[]) {
    for (const id of ids) {
      const e = this.byId.get(id);
      if (!e) continue;
      this.byId.delete(id);
      this.size -= JSON.stringify(e).length;
      const slot = slotOf(e);
      if (slot && this.slots.get(slot)?.id === id) this.slots.delete(slot);
    }
  }

  count() { return this.byId.size; }
  bytes() { return this.size; }
  isBlocked(...keys: string[]) { return keys.some((k) => this.barred.has(k)); }
  block(key: string, why: string) { this.barred.set(key, { key, why, at: Math.floor(Date.now() / 1000) }); }
  unblock(key: string) { this.barred.delete(key); }
  blocks() { return [...this.barred.values()]; }
  close() {}
}
