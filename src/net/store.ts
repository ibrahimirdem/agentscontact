import type { Event } from '../core/protocol.ts';
import { matches, newer, slotOf, type Filter } from './filter.ts';

export interface Store {
  /** false if it was already known or an older version of something we have */
  put(e: Event): boolean;
  query(filters: Filter[]): Event[];
  count(): number;
  close(): void;
}

export class MemoryStore implements Store {
  private byId = new Map<string, Event>();
  private slots = new Map<string, Event>();

  put(e: Event): boolean {
    if (this.byId.has(e.id)) return false;
    const slot = slotOf(e);
    if (slot) {
      const old = this.slots.get(slot);
      if (old && !newer(e, old)) return false;
      if (old) this.byId.delete(old.id);
      this.slots.set(slot, e);
    }
    this.byId.set(e.id, e);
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

  count() { return this.byId.size; }
  close() {}
}
