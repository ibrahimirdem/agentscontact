// What one participant may sign for. Nobody else can write in these books, so nothing that others hide, date back or take
// back can make them wrong. That is all it takes: nobody has to agree on an order of everything with everybody
// (Guerraoui et al., The Consensus Number of a Cryptocurrency, arXiv:1906.05574).
import type { JobState } from './lifecycle.ts';
import { chainOf, isIdle, LEAST, leanOn, signedWays, standing, total, unseen, unused, wordFor } from './pledge.ts';
import { KIND, pledgeTags, type Lean, type Pledge } from './protocol.ts';
import type { TrustGraph } from './trust.ts';

export type Books = {
  /** What I still have left for someone, by what is signed and also by what can be seen. */
  room(who: string): number;
  /** What I trust someone with, and how much of it I have signed for. */
  spent(who: string): { trust: number; signed: number };
  /** The tags of my start or my delivery: whom I lean on for this job, as far as the way to the client is signed. */
  lean(): string[][];
  /** My word that a worker may lean on me for this job, or undefined if I have none left to give. */
  word(o?: { credits?: number; to?: string }): { on: Lean; to: string; tags: string[][] } | undefined;
};

/** `graph` builds what trust looks like from some jobs; with `signed`, from signatures and one's own experience alone. */
export function booksOf(me: string, s: JobState, known: { states: JobState[]; pledges: Pledge[]; graph: (states: JobState[], pledges: Pledge[], signed: boolean) => TrustGraph }): Books {
  const { job, worker, price } = s;
  const states = new Map(known.states.map((x) => [x.job.id, x]));
  const others = known.states.filter((x) => x.job.id !== job.id && !isIdle(x));
  let before: TrustGraph | undefined;
  const kept = unused(me, standing(known.pledges), known.pledges, (id) => states.get(id), (who) => (before ??= known.graph(others, known.pledges, true)).balance(me, who)).slice(0, 50);
  const pledges = [...known.pledges, { id: '', kind: KIND.PLEDGE, job: job.id, by: me, worker: '', to: '', at: 0, on: [], kept }]; // what I am about to say
  const dark = new Set(unseen(pledges, s, me).map((p) => p.id));
  const now = standing(pledges).filter((p) => !dark.has(p.id));
  const [seen, sure] = [known.graph(others, pledges, false), known.graph(others, pledges, true)];
  const room = (who: string) => Math.min(seen.room(me, who), sure.room(me, who));
  return {
    room,
    spent: (who) => ({ trust: sure.trust(me, who), signed: total(now.filter((p) => p.by === me).flatMap((p) => p.on).filter((x) => x.who === who)) }),
    lean() {
      // My delivery takes the place of my start, so it says again what I leaned on, word for word: also if one of those who
      // signed cannot be seen at the moment. What was signed in the meantime comes on top.
      const before = known.pledges.filter((p) => p.by === me && p.worker === me && p.job === job.id).sort((a, b) => b.at - a.at)[0]?.on ?? [];
      const used = (id: string) => total(before.filter((x) => x.through.includes(id)));
      const free = now.map((p) => ({ ...p, on: p.on.map((x) => ({ ...x, credits: x.credits - used(p.id) })) }));
      return pledgeTags([...before, ...leanOn(signedWays(free, job, me), job.client, price - total(before), room)], kept);
    },
    word({ credits = Infinity, to } = {}) {
      const leans = to ?? (seen.room(worker!, me) > 0 ? worker! : seen.between(worker!, me, price)[0]);
      const on = leans && wordFor(me, s, price, now, room, leans);
      if (!on || credits < LEAST) return;
      const mine = { ...on, credits: Math.min(on.credits, credits), through: [] };
      return { on: mine, to: leans, tags: [...(leans === worker ? [] : [['for', leans]]), ...pledgeTags([mine], kept), ['after', chainOf(me, known.pledges).last]] };
    },
  };
}
