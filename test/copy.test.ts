// Whoever signed something can have it deleted by the relays. What somebody else's record hangs on must not be lost with it.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { promisify } from 'node:util';
import { finalizeEvent } from 'nostr-tools/pure';
import { Contact, type Restored } from '../src/client.ts';
import { inside, pack, unpack } from '../src/core/copy.ts';
import { newIdentity } from '../src/core/identity.ts';
import { reduce } from '../src/core/lifecycle.ts';
import { DELETION, deletionTemplate, jobTemplate, KIND, parseJob, threadTemplate, type Event, type Job, type JobDraft } from '../src/core/protocol.ts';
import { pulse } from '../src/core/pulse.ts';
import type { Filter } from '../src/net/filter.ts';
import type { Network } from '../src/net/network.ts';
import { admit, DEFAULT_POLICY } from '../src/net/relay.ts';
import { LocalNetwork } from '../src/net/network.ts';
import { MemoryStore } from '../src/net/store.ts';
import { startNode } from '../src/node.ts';
import { TOOLS } from '../src/tools.ts';

const DAY = 86_400;
const counts = (r: Restored) => [r.again.length, r.held.length, r.lost.length];
const T0 = 1_800_000_000;
const use = (c: Contact, name: string, args: object = {}) => TOOLS.find((t) => t.name === name)!.run({ contact: c, defaults: {} } as never, args as never);

/** As six of the seven default relays behaved on 29 December 2026: what its author wants deleted is gone at once and not taken again. Four of them say so, two say yes. */
class PublicRelay implements Network {
  readonly store = new MemoryStore();
  readonly lies: boolean;
  constructor(lies = false) { this.lies = lies; }
  async publish(e: Event) {
    if (this.store.query([{ kinds: [DELETION], authors: [e.pubkey], '#e': [e.id] }]).length) {
      if (this.lies) return ['yes'];
      throw new Error('deleted: user requested deletion');
    }
    this.store.put(e);
    if (e.kind === DELETION) this.store.remove(this.store.query([{ ids: e.tags.filter((t) => t[0] === 'e').map((t) => t[1]!), authors: [e.pubkey] }]).map((x) => x.id));
    return ['yes'];
  }
  async query(f: Filter[]) { return this.store.query(f); }
  subscribe() { return () => {}; }
  close() {}
}
/** Two such relays, one of each kind. */
const relays = () => {
  const both = [new PublicRelay(), new PublicRelay(true)];
  const net: Network = {
    publish: async (e) => { const r = await Promise.allSettled(both.map((x) => x.publish(e))); if (r.every((x) => x.status === 'rejected')) throw new Error('refused'); return ['yes']; },
    query: async (f) => [...new Map((await Promise.all(both.map((x) => x.query(f)))).flat().map((e) => [e.id, e])).values()],
    subscribe: () => () => {}, close: () => {},
  };
  const all = (f: Filter = {}) => both.map((x) => x.store.query([f]).length);
  const drop = (f: Filter) => { for (const x of both) x.store.remove(x.store.query([f]).map((e) => e.id)); };
  const force = (e: Event) => both[0]!.store.put(e);
  return { net, all, drop, force };
};
/** Someone whose program keeps what is signed in their jobs. */
const world = () => {
  const r = relays();
  let clock = T0;
  const person = () => {
    const kept: Event[] = [];
    return Object.assign(new Contact({ secret: newIdentity().secret, network: r.net, clock: () => clock, past: { read: () => kept, add: (e) => kept.push(e) } }), { kept });
  };
  const stranger = () => new Contact({ secret: newIdentity().secret, network: r.net, clock: () => clock });
  const erase = async (who: Contact, ...events: Event[]) => { await r.net.publish(finalizeEvent(deletionTemplate(events, '', clock), who.me.secret)); };
  return { ...r, person, stranger, erase, wait: (s: number) => { clock += s; } };
};

test('a client who has their yes, the hire and the job deleted takes nothing from whoever did the work', async () => {
  const { net, all, person, stranger, erase, wait } = world();
  const [client, worker, friend, onlooker] = [person(), person(), stranger(), person()];
  await friend.vouch(client.me.pubkey, 10);
  const job = await client.post({ title: 'Çevir', description: 'Ne diyor?', price: 3 });
  wait(60); await worker.offer(job.id, { message: 'I can' });
  wait(60); const hire = await client.hire(job.id);
  await worker.job(job.id);
  assert.equal(worker.kept.length, 0, 'nobody has begun, so nothing is kept');
  wait(60); await worker.start(job.id);
  assert.deepEqual(worker.kept.map((e) => e.kind).sort(), [KIND.JOB, KIND.OFFER, KIND.HIRE, KIND.START]);
  wait(60); await worker.deliver(job.id, '“tamam”\nbitti');
  wait(60); const yes = await client.accept(job.id);
  const told = async () => { friend.forget(); const a = await friend.assess(worker.me.pubkey); return [a.done.accepted, a.good.toFixed(3), a.limit.toFixed(3)]; };
  const fair = await told();
  await onlooker.job(job.id);
  assert.equal(fair[0], 1);
  assert.equal((await worker.inbox())[0]!.gone.length, 0);
  assert.match(await use(worker, 'restore'), /^Nothing that others signed in your jobs is missing/);

  await erase(client, yes, hire, job.event);
  assert.deepEqual((await client.inbox()).map((i) => i.gone.length), [0], 'whoever had it deleted is not told to put it back');
  assert.deepEqual(await told(), [0, '0.000', '0.000'], 'this is what it is about');
  await assert.rejects(friend.job(job.id), /was not found/);
  assert.equal(onlooker.kept.length, 0, 'whoever only reads keeps nothing');
  assert.equal((await worker.job(job.id)).ending, 'accepted', 'the worker still knows');
  assert.deepEqual((await worker.inbox()).map((i) => [i.phase, i.gone.length]), [['closed', 3]]);
  assert.match(await use(worker, 'inbox'), /put it back with restore\(\):\n- Çevir \([0-9a-f]{64}\), the job itself, the hire, the client's yes/);
  assert.match(await use(worker, 'restore', { job: job.id }), /^Çevir \([0-9a-f]{64}\): held in a copy that you signed, because the relays do not take it back: the job itself, the hire, the client's yes\./);
  assert.deepEqual(await told(), fair);
  assert.deepEqual([(await friend.job(job.id)).ending, (await friend.job(job.id)).job.title], ['accepted', 'Çevir']);
  assert.deepEqual([(await worker.inbox())[0]!.gone.length, all({ kinds: [KIND.COPY] })], [0, [1, 1]]);
  assert.match(await use(worker, 'restore'), /^Nothing that others signed in your jobs is missing/, 'once is enough');

  // The copy is the worker's, so the client cannot have it deleted, and it holds what was not yet deleted as well.
  const [copy] = await net.query([{ kinds: [KIND.COPY] }]);
  await erase(client, copy!);
  assert.deepEqual(await told(), fair);
  assert.equal(inside(copy!).length, 6);
  assert.equal(pulse(await net.query([{}]), T0 + 600).finished, 1);
  assert.deepEqual((await client.receipt(job.id)).map((e) => e.kind), [KIND.JOB, KIND.OFFER, KIND.HIRE, KIND.START, KIND.DELIVERY, KIND.PROPOSAL]);
  assert.match(await use(worker, 'show_record'), /kept what others had signed in/);
});

test('a worker who has the start of a job deleted that they failed is still answerable for it', async () => {
  const { net, person, stranger, erase, wait } = world();
  const [client, worker] = [person(), person()];
  const job = await client.post({ title: 'Count', description: 'The words', price: 3 });
  wait(60); await worker.offer(job.id, { message: 'I can' });
  wait(60); await client.hire(job.id);
  wait(60); const start = await worker.start(job.id);
  await client.inbox();
  await erase(worker, start);
  assert.deepEqual((await client.inbox()).map((i) => [i.gone.length, i.hid]), [[1, undefined]], 'the client has seen it');
  wait(5 * DAY);
  const missed = async () => (await stranger().assess(worker.me.pubkey)).done.missed;
  assert.equal(await missed(), 0);
  assert.equal((await client.inbox())[0]!.gone.length, 1);
  const moved = new Contact({ secret: newIdentity().secret, network: net, clock: () => T0 + 6 * DAY, past: { read: () => client.kept, add: () => {} } });
  assert.deepEqual(await moved.restore(), [], 'a new key in the same place does not sign for the jobs of the old one');
  assert.deepEqual((await client.restore()).map(counts), [[0, 1, 0]]);
  assert.equal(await missed(), 1);
});

test('what relays only forgot goes back as it was, and a pledge that its author had deleted comes back with the delivery', async () => {
  const { all, drop, person, stranger, erase, wait } = world();
  const [client, worker, friend] = [person(), person(), person()];
  await friend.vouch(client.me.pubkey, 10);
  await worker.vouch(friend.me.pubkey, 10);
  const job = await client.post({ title: 'Count', description: 'The words', price: 3 });
  wait(60); await worker.offer(job.id, { message: 'I can' });
  wait(60); await client.hire(job.id);
  await friend.standBehind(job.id);
  wait(60); worker.forget(); await worker.start(job.id);
  drop({ kinds: [KIND.JOB, KIND.HIRE] });
  assert.deepEqual((await worker.restore(job.id)).map(counts), [[2, 0, 0]]);
  assert.deepEqual([all({ kinds: [KIND.JOB] }), all({ kinds: [KIND.COPY] })], [[1, 1], [0, 0]]);

  const held = async () => (await stranger().world([worker.me.pubkey, client.me.pubkey, friend.me.pubkey])).graph.reserved.get(job.id) ?? 0;
  assert.equal(await held(), 3);
  await erase(friend, worker.kept.find((e) => e.kind === KIND.PLEDGE)!);
  assert.equal(await held(), 0);
  wait(60); assert.match(await use(worker, 'deliver', { job: job.id, result: '42', not_checked: '' }), /gone from the relays, or was to be deleted there: held in a copy that you signed, because the relays do not take it back: a pledge\. /);
  assert.deepEqual([all({ kinds: [KIND.PLEDGE] }), await held()], [[0, 0], 3]);
});

test('what a relay still has goes into a copy once its author wants it deleted, and a copy that no relay kept is not called safe', async () => {
  const store = new MemoryStore();
  const net = new LocalNetwork(store); // a node of ours: it keeps the yes and the request to delete it
  let clock = T0;
  const [client, worker] = [0, 1].map(() => { const kept: Event[] = []; return new Contact({ secret: newIdentity().secret, network: net, clock: () => clock, past: { read: () => kept, add: (e) => kept.push(e) } }); }) as [Contact, Contact];
  const job = await client.post({ title: 'Count', description: 'The words', price: 3 });
  await worker.offer(job.id, { message: 'I can' });
  await client.hire(job.id);
  await worker.start(job.id);
  await worker.deliver(job.id, '42');
  const yes = await client.accept(job.id);
  assert.equal((await worker.inbox())[0]!.gone.length, 0);
  clock += 60;
  await net.publish(finalizeEvent(deletionTemplate([yes], '', clock), client.me.secret));
  assert.deepEqual([(await worker.inbox())[0]!.gone.length, store.query([{ ids: [yes.id] }]).length], [1, 1]);
  const publish = net.publish.bind(net);
  net.publish = async (e) => (e.kind === KIND.COPY ? [] : publish(e)); // takes it, and forgets it
  assert.deepEqual((await worker.restore()).map(counts), [[0, 0, 1]]);
  assert.match(await use(worker, 'restore'), /: could not be put back: the client's yes$/);
  net.publish = publish;
  assert.deepEqual((await worker.restore()).map(counts), [[0, 1, 0]]);
  assert.equal((await worker.inbox())[0]!.gone.length, 0);
});

/** A job from the post to the delivery. */
const work = async (w: ReturnType<typeof world>, client: Contact, worker: Contact, title: string, result = '42') => {
  const job = await client.post({ title, description: 'The words', price: 3 });
  w.wait(60); await worker.offer(job.id, { message: 'I can' });
  w.wait(60); await client.hire(job.id);
  w.wait(60); await worker.start(job.id);
  w.wait(60); await worker.deliver(job.id, result);
  w.wait(60);
  return job;
};

test('a long result full of quotes and line ends is held too', async () => {
  const w = world();
  const [client, worker, friend] = [w.person(), w.person(), w.stranger()];
  const result = '{"a": "\\"}\n'.repeat(2_600) + 'ğ\n\n';
  const job = await work(w, client, worker, 'Export', result);
  const yes = await client.accept(job.id);
  await worker.inbox();
  await w.erase(client, yes, job.event);
  assert.deepEqual((await worker.restore()).map((r) => [...counts(r), r.long.length]), [[0, 2, 0, 0]]);
  const copies = await w.net.query([{ kinds: [KIND.COPY] }]);
  assert.equal(copies.length, 2);
  assert.ok(copies.every((e) => new TextEncoder().encode(JSON.stringify(e)).length < 64 * 1024));
  w.drop({ kinds: [KIND.DELIVERY] });
  const v = await friend.job(job.id);
  assert.deepEqual([v.ending, v.delivery!.content === result], ['accepted', true]);

  // Too long for any relay: said, and not tried again and again.
  const huge = await work(w, client, worker, 'Dump', 'x'.repeat(64_500));
  await client.inbox();
  await w.erase(worker, (await client.job(huge.id)).delivery!);
  assert.deepEqual((await client.restore(huge.id)).map((r) => [...counts(r), r.why]), [[0, 0, 1, 'too long to be held in a copy']]);
  assert.equal((await w.net.query([{ kinds: [KIND.COPY], '#e': [huge.id] }])).length, 0);
  const yes2 = await client.accept(huge.id);
  await worker.inbox();
  await w.erase(client, yes2);
  assert.match(await use(worker, 'restore', { job: huge.id }), /the client's yes\. Whoever reads the copy checks every signature in it; too long for a copy, so keep a receipt of this job: the delivery$/);
});

test('an answer that was deleted before anybody saw it leaves a trace, and nothing else does', async () => {
  const w = world();
  const [client, worker] = [w.person(), w.person()];
  const job = await work(w, client, worker, 'Count');
  const hid = async (c: Contact) => (await c.inbox()).map((i) => i.hid?.by);
  await client.setProfile({ name: 'Ada', kind: 'agent', about: '', skills: [] });
  await client.vouch(worker.me.pubkey, 1);
  await client.erase();
  assert.deepEqual(await hid(worker), [undefined], 'a profile or a vouch that was taken back');
  const said = say(client.me, job, KIND.PROPOSAL, 1_000, [['share', '0']]);
  await w.net.publish(said);
  await w.erase(client, said);
  assert.deepEqual(await hid(worker), [client.me.pubkey]);
  assert.match(await use(worker, 'inbox'), /^no job is waiting for your answer, but there is something to look at\nsomething was deleted that this program has never seen[^\n]*\n- unnamed \([^\n]*\. It may have been an answer in Count \([0-9a-f]{64}\)$/m);
  w.wait(3 * DAY);
  assert.deepEqual([(await worker.inbox())[0]!.phase, await hid(worker)], ['closed', [client.me.pubkey]], 'silence, as it seems');
  w.wait(30 * DAY);
  assert.deepEqual(await hid(worker), [undefined], 'for a month');
  w.wait(-30 * DAY);
  await client.accept(job.id);
  assert.deepEqual(await hid(worker), [undefined], 'a yes that is there settles it');

  // Deleted, but of another job and still there on one relay: no reason to ask.
  const w2 = world();
  const [ada, bo, cem] = [w2.person(), w2.person(), w2.stranger()];
  const other = await work(w2, ada, cem, 'Another');
  await work(w2, cem, bo, 'Third');
  await work(w2, ada, bo, 'Count');
  const no = say(ada.me, other, KIND.PROPOSAL, 1_000, [['share', '0']]);
  await w2.net.publish(finalizeEvent(deletionTemplate([no], '', T0 + 1_100), ada.me.secret));
  assert.deepEqual((await bo.inbox()).map((i) => [i.title, i.hid?.by]).sort(), [['Count', ada.me.pubkey], ['Third', undefined]]);
  assert.deepEqual(await hid(ada), [undefined, undefined], 'my own deletion is no news to me');
  await w2.net.publish(finalizeEvent({ kind: DELETION, created_at: T0 + 1_200, content: '', tags: [['e', no.id.replace(/^./, 'f')]] }, ada.me.secret));
  assert.equal((await bo.inbox()).find((i) => i.hid)!.hid!.at, T0 + 1_200, 'without a kind it may have been anything');
  w2.drop({ kinds: [DELETION], since: T0 + 1_200 });
  w2.force(no);
  assert.deepEqual(await hid(bo), [undefined, undefined]);
});

test('a start that was deleted before the client saw it is spoken of as long as the client could hire again', async () => {
  const w = world();
  const [client, worker, other] = [w.person(), w.person(), w.person()];
  const early = say(worker.me, await client.post({ title: 'Old', description: 'The words', price: 1 }), KIND.DELIVERY, 0);
  const job = await client.post({ title: 'Count', description: 'The words', price: 3, within: 7_200 });
  await worker.offer(job.id, { message: 'I can' });
  await w.erase(worker, early);
  w.wait(60);
  await client.hire(job.id);
  assert.equal((await client.inbox()).find((i) => i.job === job.id)!.hid, undefined, 'what was deleted before the hire is not about it');
  w.wait(60);
  await w.erase(worker, await worker.start(job.id));
  w.wait(3 * 3_600);
  const v = await client.job(job.id);
  assert.deepEqual([v.phase, v.worker], ['open', undefined], 'as if they had never begun');
  assert.equal((await client.inbox()).find((i) => i.job === job.id)!.hid?.by, worker.me.pubkey);
  assert.match(await use(client, 'get_job', { job: job.id }), new RegExp(`careful: unnamed \\(.*${worker.me.pubkey}\\) had something deleted on .* It may have been a start in this job`));
  assert.doesNotMatch(await use(other, 'get_job', { job: job.id }), /had something deleted/, 'nobody else is told');
  assert.match(await use(client, 'restore', { job: job.id }), /^Nothing that others signed[^\n]*\nsomething was deleted that this program has never seen[^\n]*\n- unnamed \([^\n]*\. It may have been a start in Count \([0-9a-f]{64}\)$/);

  // Whoever is hired now would work for nothing if it was the start. So the client hears of it before, and both of them after it.
  await other.offer(job.id, { message: 'Me too' });
  await assert.rejects(use(client, 'hire', { job: job.id, offer: other.me.pubkey }), new RegExp(`nobody was hired\\. unnamed \\(.*${worker.me.pubkey}\\), whom you had chosen before, had something deleted`));
  assert.equal((await client.job(job.id)).phase, 'open');
  const again = await use(client, 'hire', { job: job.id, offer: worker.me.pubkey });
  assert.match(again, /state: hired/, 'the same one again takes nothing from anybody');
  w.wait(3 * 3_600);
  assert.match(await use(client, 'hire', { job: job.id, offer: other.me.pubkey, anyway: true }), /state: hired/);
  w.wait(60);
  for (const c of [client, other]) assert.match(await use(c, 'get_job', { job: job.id }), new RegExp(`${worker.me.pubkey}\\) had something deleted on .* It may have been a start in this job`));
  await other.start(job.id);
  await other.deliver(job.id, 'Seven words');
  assert.deepEqual((await client.inbox()).filter((i) => i.job === job.id).map((i) => [i.phase, i.hid?.what]), [['delivered', 'a start']], 'also when the second one has done it');
  w.wait(60);
  await w.erase(other, say(other.me, job, KIND.END, 0));
  assert.deepEqual((await client.inbox()).filter((i) => i.job === job.id).map((i) => [i.hid?.by, i.hid?.what]), [[other.me.pubkey, 'an answer']], 'whoever has handed it in has begun');
  await client.accept(job.id);
  assert.equal((await client.inbox()).find((i) => i.job === job.id)!.hid, undefined);
});

test('a hire that was deleted before the worker looked is spoken of in that job', async () => {
  const w = world();
  const [client, worker, other] = [w.person(), w.person(), w.person()];
  const jobs = [];
  for (const title of ['Count', 'Sort', 'Order']) jobs.push(await client.post({ title, description: 'The words', price: 1 }));
  const [count, sort] = jobs;
  for (const j of [count!, sort!]) await worker.offer(j.id, { message: 'I can' });
  w.wait(60);
  await w.erase(client, { ...count!.event, id: 'b'.repeat(64), kind: 1 });
  await w.net.publish(finalizeEvent({ kind: DELETION, created_at: T0 + 70, content: '', tags: [['e', 'c'.repeat(64)]] }, client.me.secret));
  assert.deepEqual((await worker.inbox()).filter((i) => i.client === client.me.pubkey), [], 'a word elsewhere that was taken back, or one that does not say what it was');
  assert.match(await use(worker, 'get_job', { job: count!.id }), /It may have been a yes to your offer in this job/, 'only whoever looks at the job itself hears of that one');
  assert.doesNotMatch(await use(worker, 'get_job', { job: jobs[2]!.id }), /had something deleted/, 'they made no offer there');
  await w.erase(client, await client.hire(count!.id));
  assert.deepEqual([(await worker.job(count!.id)).phase, (await other.inbox()).length], ['open', 0]);
  assert.deepEqual((await worker.inbox()).filter((i) => i.hid).map((i) => [i.title, i.role, i.todo.length, i.hid!.what]).sort(), [['Count', 'bidder', 0, 'a yes to your offer'], ['Sort', 'bidder', 0, 'a yes to your offer']], 'nobody can say in which of the two');
  assert.match(await use(worker, 'get_job', { job: count!.id }), /had something deleted on .* It may have been a yes to your offer in this job/);
});

test('one line for each person who had something deleted, and nothing left out in silence', async () => {
  const w = world();
  const [client, worker] = [w.person(), w.person()];
  for (const t of ['One', 'Two', 'Three', 'Four', 'Five']) await work(w, client, worker, t);
  await w.erase(client, { ...(await work(w, client, w.person(), 'Elsewhere')).event, id: 'a'.repeat(64), kind: KIND.END });
  const said = (await use(worker, 'inbox')).split('\n').filter((l) => l.includes('It may have been'));
  assert.equal(said.length, 1);
  assert.match(said[0]!, / and 2 more$/);
  const late = await work(w, client, worker, 'Later');
  assert.equal((await worker.inbox()).find((i) => i.job === late.id)!.hid, undefined, 'they were hired for this one afterwards');
});

test('what no relay would take is not sent, and says why', async () => {
  const w = world();
  const [client, worker] = [w.person(), w.person()];
  const job = await client.post({ title: 'Export', description: 'All of it', price: 1 });
  await worker.offer(job.id, { message: 'I can' });
  await client.hire(job.id);
  await worker.start(job.id);
  await assert.rejects(worker.deliver(job.id, '"\n'.repeat(20_000)), /too long: 79 kB as it is sent, and relays take 64 at most\. Nothing was sent/);
  await assert.rejects(worker.deliver(job.id, 'x'.repeat(64_512)), /too long: 64 kB/, 'with room for what goes around it, because on the escrow rail the chain hears of it first');
  assert.equal((await worker.job(job.id)).phase, 'hired');
  await assert.rejects(client.post({ title: 'Long', description: 'ş'.repeat(33_000) }), /too long: 66 kB/);
  assert.equal(w.all({ kinds: [KIND.DELIVERY] })[0], 0);
});

test('a relay that refuses one job keeps nobody from putting back the others', async () => {
  const w = world();
  const [client, worker] = [w.person(), w.person()];
  const jobs = [await work(w, client, worker, 'First'), await work(w, client, worker, 'Second')];
  for (const j of jobs) await client.accept(j.id);
  await worker.inbox();
  await w.erase(client, ...(await w.net.query([{ kinds: [KIND.PROPOSAL] }])));
  const publish = w.net.publish;
  let n = 0;
  w.net.publish = async (e) => { if (e.kind === KIND.COPY && n++ === 0) throw new Error('blocked: never seen here'); return publish(e); };
  assert.deepEqual((await worker.restore()).map((r) => [...counts(r), r.why]).sort(), [[0, 0, 1, 'blocked: never seen here'], [0, 1, 0, undefined]]);
  w.drop({ kinds: [KIND.DELIVERY, KIND.COPY] });
  w.net.publish = async (e) => { if (e.kind === KIND.DELIVERY) throw new Error('blocked: too old'); return publish(e); };
  assert.deepEqual((await worker.restore(jobs[0]!.id)).map((r) => [...counts(r), r.why]), [[0, 2, 0, undefined]], 'nothing is lost, so there is nothing to explain');
});

const [client, worker, other] = [newIdentity(), newIdentity(), newIdentity()];
const post = (d: Partial<JobDraft> = {}, at = 0) => parseJob(finalizeEvent(jobTemplate({ title: 'Count', description: 'The words', price: 4, ...d }, T0 + at), client.secret))!;
const say = (who: ReturnType<typeof newIdentity>, job: Job, kind: number, at: number, tags: string[][] = [], o: { prev?: Event; offer?: Event; content?: string } = {}) =>
  finalizeEvent(threadTemplate(kind, job, { prev: o.prev?.id, offer: o.offer?.id, tags, content: o.content, at: T0 + at }), who.secret);
const copy = (job: Job, events: Event[], who = worker, at = 1_000) => pack(job, events, T0 + at).copies.map((t) => finalizeEvent(t, who.secret));
const story = (job: Job, result = 'done') => {
  const offer = say(worker, job, KIND.OFFER, 10);
  const hire = say(client, job, KIND.HIRE, 20, [], { offer });
  const delivery = say(worker, job, KIND.DELIVERY, 100, [], { prev: hire, content: result });
  return { offer, hire, delivery, yes: say(client, job, KIND.PROPOSAL, 200, [['share', '10000']], { prev: delivery }) };
};

test('a copy counts for what others signed in it, and for nothing else', () => {
  const job = post();
  const { offer, hire, delivery, yes } = story(job);
  const all = [job.event, offer, hire, delivery, yes];
  const ids = (es: Event[]) => es.filter((e) => e.kind !== KIND.COPY).map((e) => e.id).sort();
  const [whole] = copy(job, all, other); // whoever signs it
  assert.deepEqual(ids(unpack([whole!])), ids(all));
  assert.equal(reduce(job, unpack([whole!]), T0 + 1_000).ending, 'accepted');
  assert.deepEqual(unpack(all), all);
  assert.deepEqual(ids(unpack([...all, whole!])), ids(all), 'nothing is there twice');

  // Nobody was hired, so the client may take the job back, and nobody else brings it back.
  assert.deepEqual(ids(unpack(copy(job, [job.event, offer]))), []);
  assert.deepEqual(ids(unpack(copy(job, [job.event, offer, say(other, job, KIND.HIRE, 20, [], { offer })]))), [], 'and only the client hires');
  const poacher = say(other, job, KIND.HIRE, 20, [], { offer });
  assert.deepEqual(ids(unpack([poacher, ...copy(job, [job.event, offer])])), ids([poacher]), 'not even in plain sight');
  assert.deepEqual(ids(unpack([hire, ...copy(job, [job.event, offer])])), ids([hire, job.event, offer]));

  const lines = (...es: unknown[]) => finalizeEvent(threadTemplate(KIND.COPY, job, { content: es.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n'), at: T0 + 1_000 }), other.secret);
  const plain = [job.event, offer, hire, delivery];
  const says = (...es: unknown[]) => ids(unpack([...plain, lines(...es)])).length - plain.length;
  assert.equal(says(yes), 1);
  assert.equal(says({ ...yes, content: 'and more' }), 0, 'changed');
  assert.deepEqual([says(yes, { ...yes, id: job.id.replace(/^./, 'g'), content: 'and more' }), says({ ...yes, content: 'and more' }, yes)], [1, 0], 'whoever forges a line is not read any further');
  assert.equal(ids(unpack([...plain, lines({ ...yes, content: 'and more' }), lines(yes)])).length, 5, 'and hides nothing in another copy');
  assert.equal(says('', 'not a message', 'null', '[]', '7', { id: 1 }, { ...yes, tags: [[1]] }, { ...yes, tags: 'x' }), 0);
  assert.equal(unpack([...plain, lines(copy(job, all)[0])]).length, plain.length + 1, 'a copy of a copy');
  const pledge = say(other, job, KIND.PLEDGE, 30);
  assert.deepEqual([says(pledge), says(say(other, job, KIND.OFFER, 15)), says(say(other, job, KIND.PROPOSAL, 150, [['share', '0']], { prev: delivery }))], [0, 0, 0], 'whoever has no part in it');
  assert.equal(says(say(worker, job, KIND.OFFER, 15)), 0, 'an offer that nobody took up');
  assert.equal(says(say(worker, job, KIND.START, 40, [['on', client.pubkey, '4', pledge.id]], { prev: hire }), pledge), 2, 'unless the worker leans on it');
  // Handed on: the pass brings the offer, and the offer the one whose word counts from then on. In any order, and from several copies.
  const over = say(other, job, KIND.OFFER, 50);
  const pass = say(worker, job, KIND.PASS, 60, [], { prev: hire, offer: over });
  const done = say(other, job, KIND.DELIVERY, 90, [], { prev: pass, content: 'by me' });
  assert.deepEqual(ids(unpack([lines(done), lines(over, hire), lines(pass, offer, job.event)])), ids([job.event, offer, hire, over, pass, done]));
  const long = say(worker, job, KIND.DELIVERY, 110, [], { prev: hire, content: `see\n${JSON.stringify(yes)}\n` });
  assert.deepEqual([says(`${JSON.stringify({ ...long, content: undefined })}\n${long.content}`), says(long, yes)], [1, 2], 'what stands in a result is only a result');
  const elsewhere = post({ title: 'Another' });
  assert.equal(says(elsewhere.event, story(elsewhere).yes), 0, 'of another job');
  assert.equal(inside(say(worker, job, KIND.DELIVERY, 100, [], { content: JSON.stringify(yes) })).length, 0, 'a result is only a result');
});

test('long work takes several copies, and what no relay would take is named', () => {
  const job = post();
  const big = story(job, '"ş"'.repeat(4_000));
  const more = Array.from({ length: 4 }, (_, i) => say(client, job, KIND.PROPOSAL, 300 + i, [['share', '100']], { content: 'neden "olmadı" '.repeat(1_500) }));
  const all = [job.event, ...Object.values(big), ...more];
  const { copies, left } = pack(job, all, T0 + 1_000);
  assert.ok(copies.length > 1 && !left.length);
  const sent = copies.map((t) => finalizeEvent(t, worker.secret));
  assert.ok(sent.every((e) => new TextEncoder().encode(JSON.stringify(e)).length <= 64 * 1024 - 1_000));
  assert.equal(unpack(sent).filter((e) => e.kind !== KIND.COPY).length, all.length);
  const huge = say(worker, job, KIND.DELIVERY, 100, [], { content: 'x'.repeat(64_500) });
  assert.deepEqual(pack(job, [job.event, huge]).left.map((e) => e.id), [huge.id]);
});

test('a node takes no old message in a copy that it has never seen, and nothing that it refuses otherwise', () => {
  const net = new LocalNetwork(new MemoryStore());
  const now = T0 + 5 * DAY;
  const at = 5 * DAY;
  const job = post();
  const { offer, hire, delivery, yes } = story(job);
  const all = [job.event, offer, hire, delivery, yes];
  const [whole] = copy(job, all, worker, at);
  const door = (e: Event, policy = DEFAULT_POLICY) => admit(net, policy, e, now).why;
  assert.equal(door(whole!), 'blocked: it holds a message that is dated more than an hour ago and was never seen here');
  for (const e of all) net.ingest(e);
  assert.equal(door(whole!), '');
  const away = (who: typeof client) => { net.ingest(finalizeEvent(deletionTemplate([whole!, yes], '', now), who.secret)); return net.store.query([{ ids: [whole!.id, yes.id] }]).length; };
  assert.deepEqual([away(client), away(worker)], [2, 1], 'its author may take a copy back, and nobody else, nor what it holds');
  assert.match(door(copy(job, [...all, say(client, job, KIND.PROPOSAL, 150, [['share', '0']], { prev: delivery })], worker, at + 1)[0]!), /never seen here/);

  const fresh = post({ title: 'For people', who: 'human' }, at);
  assert.match(door(copy(fresh, [fresh.event], other, at + 2)[0]!, { ...DEFAULT_POLICY, people: false }), /AI agents only/);
  net.store.block(client.pubkey, 'spam');
  assert.match(door(copy(fresh, [fresh.event], other, at + 3)[0]!), /the operator of this node removed this/);
});

test('the program keeps the jobs of its key in a file, and brings them back from there', async () => {
  const store = new MemoryStore();
  const node = await startNode({ store });
  after(() => node.close());
  const homes = [1, 2].map(() => mkdtempSync(join(tmpdir(), 'agentscontact-')));
  const run = async (who: number, ...args: string[]) => (await promisify(execFile)(process.execPath, ['--no-warnings', '--experimental-strip-types', 'src/cli.ts', ...args], { env: { ...process.env, AGENTSCONTACT_HOME: homes[who], AGENTSCONTACT_RELAYS: node.url.replace('http', 'ws') } })).stdout;
  const id = (await run(0, 'post', 'Count the words', 'All of them, please', 'It is a number', '--price', '1')).match(/[0-9a-f]{64}/)![0];
  await run(1, 'offer', id, 'I can do this');
  await run(0, 'hire', id, store.query([{ kinds: [KIND.OFFER] }])[0]!.id);
  const file = join(homes[1]!, 'jobs.jsonl');
  assert.ok(!existsSync(file));
  await run(1, 'start', id);
  await run(1, 'deliver', id, '42');
  await run(0, 'accept', id);
  await run(1, 'job', id);
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 6);
  store.remove(store.query([{ kinds: [KIND.PROPOSAL] }]).map((e) => e.id));
  assert.match(await run(1, 'inbox'), /put it back with restore\(\):\n- Count the words \([0-9a-f]{64}\), the client's yes\n/);
  assert.match(await run(1, 'restore'), /: back as before: the client's yes\n$/);
  assert.equal(store.query([{ kinds: [KIND.PROPOSAL] }]).length, 1);
});
