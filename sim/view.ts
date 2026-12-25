// A gang with one honest friend goes from town to town, with a new face for every job. Nobody warns anybody:
// each victim decides with what they can see around them. How much does it get away with?
import { finalizeEvent } from 'nostr-tools/pure';
import { Contact } from '../src/client.ts';
import * as P from '../src/core/protocol.ts';
import type { Network } from '../src/net/network.ts';
import { SqliteStore } from '../src/net/sqlite.ts';

export async function gangOnTour(sight: number, towns = 8, size = 6) {
  const store = new SqliteStore(':memory:');
  const network: Network = { publish: async (e) => (store.put(e), ['']), query: async (f) => store.query(f), subscribe: () => () => {}, close() {} };
  let clock = P.now() - 86_400;
  let n = 0;
  const secret = () => { const s = new Uint8Array(32).fill(7); new DataView(s.buffer).setUint32(20, ++n); return s; };
  const person = () => new Contact({ secret: secret(), network, clock: () => clock, sight });
  const put = (c: Contact, t: P.EventTemplate) => { const e = finalizeEvent(t, c.me.secret); store.put(e); return e; };
  /** One finished and accepted job, written straight into the record. */
  const work = (client: Contact, worker: Contact, price: number) => {
    const at = (clock += 9);
    const job = P.parseJob(put(client, P.jobTemplate({ title: 'work', description: 'work', price }, at)))!;
    const offer = put(worker, P.threadTemplate(P.KIND.OFFER, job, { to: [client.me.pubkey], tags: [['price', String(price), 'credit'], ['within', '86400']], at: at + 1 }));
    const hire = put(client, P.threadTemplate(P.KIND.HIRE, job, { offer: offer.id, to: [worker.me.pubkey], at: at + 2 }));
    const done = put(worker, P.threadTemplate(P.KIND.DELIVERY, job, { prev: hire.id, to: [client.me.pubkey], content: 'done', at: at + 3 }));
    put(client, P.threadTemplate(P.KIND.PROPOSAL, job, { prev: done.id, to: [worker.me.pubkey], tags: [['share', '10000']], at: at + 4 }));
  };
  const line = async (a: Contact, b: Contact) => { a.forget(); return (await a.assess(b.me.pubkey)).creditLine; };

  const all = Array.from({ length: towns }, () => Array.from({ length: size }, person));
  for (const [t, town] of all.entries()) {
    for (let i = 0; i < size; i++) for (const step of [1, 2]) work(town[i]!, town[(i + step) % size]!, 4);
    const next = all[(t + 1) % towns]!;
    work(town[0]!, next[0]!, 4);
    work(next[0]!, town[0]!, 4);
  }
  const boss = person();
  work(all[0]![0]!, boss, 10); // the only honest work the gang ever did

  let taken = 0;
  for (let round = 0; round < 2; round++) for (const town of all) for (const victim of town) {
    const face = person();
    work(boss, face, 20); // the gang praises its own
    const x = Math.min(3, await line(victim, face));
    if (x > 0.01) { work(face, victim, x); taken += x; }
  }
  let honest = 0; // between neighbours, on average
  const some = all.slice(1, 4);
  for (const town of some) for (const a of town) for (const b of town) if (a !== b) honest += (await line(a, b)) / (some.length * size * (size - 1));
  store.close();
  return { people_each_looks_at: sight, people_in_all: towns * size, gang_gave: 10, gang_took: Math.round(taken * 10) / 10, honest_credit_line: Math.round(honest * 10) / 10 };
}
