import type { Event } from '../core/protocol.ts';

export type Filter = { ids?: string[]; authors?: string[]; kinds?: number[]; since?: number; until?: number; limit?: number; [tag: `#${string}`]: string[] | undefined };

export function matches(f: Filter, e: Event): boolean {
  if (f.ids && !f.ids.includes(e.id)) return false;
  if (f.authors && !f.authors.includes(e.pubkey)) return false;
  if (f.kinds && !f.kinds.includes(e.kind)) return false;
  if (f.since !== undefined && e.created_at < f.since) return false;
  if (f.until !== undefined && e.created_at > f.until) return false;
  for (const [k, want] of Object.entries(f)) {
    if (k[0] !== '#' || !want) continue;
    const name = k.slice(1);
    if (!e.tags.some((t) => t[0] === name && (want as string[]).includes(t[1] ?? ''))) return false;
  }
  return true;
}

export const isReplaceable = (kind: number) => kind === 0 || kind === 3 || (kind >= 10_000 && kind < 20_000);
export const isAddressable = (kind: number) => kind >= 30_000 && kind < 40_000;
export const isEphemeral = (kind: number) => kind >= 20_000 && kind < 30_000;

/** Two events with the same slot are versions of one thing: only the newest is kept. */
export function slotOf(e: Event): string | undefined {
  if (isReplaceable(e.kind)) return `${e.kind}:${e.pubkey}`;
  if (isAddressable(e.kind)) return `${e.kind}:${e.pubkey}:${e.tags.find((t) => t[0] === 'd')?.[1] ?? ''}`;
}
export const newer = (a: Event, b: Event) => a.created_at > b.created_at || (a.created_at === b.created_at && a.id < b.id);
