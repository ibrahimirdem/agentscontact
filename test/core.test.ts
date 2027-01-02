import assert from 'node:assert/strict';
import { test } from 'node:test';
import { finalizeEvent } from 'nostr-tools/pure';
import { privateKeyToAccount } from 'viem/accounts';
import { addressOf, identityFrom, newIdentity, parsePubkey, parseSecret } from '../src/core/identity.ts';
import { callOf, countsFor, freeFrom, holder, movesFor, PAY_TIME, payBy, reduce, seenBy, takers, tally, type JobState } from '../src/core/lifecycle.ts';
import { jobTemplate, KIND, parseJob, profileTemplate, threadTemplate, type Event, type Job, type JobDraft } from '../src/core/protocol.ts';
import { pulse } from '../src/core/pulse.ts';
import { screen } from '../src/core/safety.ts';
import { creditBalance, evidenceFrom, record, TrustGraph } from '../src/core/trust.ts';

const T0 = 1_800_000_000;
const DAY = 86_400;
const [client, worker, other, judge] = [newIdentity(), newIdentity(), newIdentity(), newIdentity()];

const post = (d: Partial<JobDraft> = {}) => parseJob(finalizeEvent(jobTemplate({ title: 'Translate', description: 'Two pages', price: 4, ...d }, T0), client.secret))!;
const say = (who: typeof client, job: Job, kind: number, at: number, tags: string[][] = [], o: { prev?: Event; offer?: Event; content?: string } = {}) =>
  finalizeEvent(threadTemplate(kind, job, { prev: o.prev?.id, offer: o.offer?.id, tags, content: o.content, at: T0 + at }), who.secret);
const share = (n: number, ...more: string[][]) => [['share', String(n * 100)], ...more];

/** Post, offer, hire, deliver: where most stories start. */
function delivered(d: Partial<JobDraft> = {}) {
  const job = post(d);
  const offer = say(worker, job, KIND.OFFER, 10);
  const hire = say(client, job, KIND.HIRE, 20, [], { offer });
  const delivery = say(worker, job, KIND.DELIVERY, 100, [], { prev: hire, content: 'done' });
  return { job, offer, hire, delivery, all: [offer, hire, delivery] };
}

test('one secret is a Nostr key and an EVM account, and the address follows from the public key', () => {
  for (let i = 0; i < 40; i++) {
    const id = newIdentity();
    assert.equal(privateKeyToAccount(id.evmKey).address, addressOf(id.pubkey));
    assert.equal(parsePubkey(id.npub), id.pubkey);
  }
  const hex = Buffer.from(client.secret).toString('hex');
  assert.equal(identityFrom(parseSecret(hex)).pubkey, client.pubkey);
  assert.throws(() => parseSecret('hello'), /64 hex/);
});

test('the happy path', () => {
  const { job, all, delivery } = delivered();
  assert.equal(reduce(job, [], T0 + 1).phase, 'open');
  assert.equal(reduce(job, all.slice(0, 1), T0 + 11).offers.length, 1);
  assert.deepEqual(movesFor(reduce(job, all, T0 + 200), client.pubkey), ['accept', 'object']);
  const s = reduce(job, [...all, say(client, job, KIND.PROPOSAL, 200, share(100), { prev: delivery })].reverse(), T0 + 300); // order of arrival is irrelevant
  assert.deepEqual([s.phase, s.share, s.ending, s.worker], ['closed', 10_000, 'accepted', worker.pubkey]);
});

test('silence accepts the last thing the other side said', () => {
  const { job, all, hire, delivery } = delivered();
  const start = say(worker, job, KIND.START, 30, [], { prev: hire });
  assert.deepEqual(pick(reduce(job, [...all.slice(0, 2), start], T0 + 30 * DAY)), ['closed', 0, 'missed']);
  assert.deepEqual(pick(reduce(job, all, T0 + 30 * DAY)), ['closed', 10_000, 'silence']);
  const no = say(client, job, KIND.PROPOSAL, 200, share(30), { prev: delivery });
  assert.deepEqual(pick(reduce(job, [...all, no], T0 + 30 * DAY)), ['closed', 3_000, 'silence']);
  const counter = say(worker, job, KIND.PROPOSAL, 300, share(80), { prev: no });
  assert.deepEqual(pick(reduce(job, [...all, no, counter], T0 + 30 * DAY)), ['closed', 8_000, 'silence']);
});

test('a hire binds nobody until the one who was hired begins', () => {
  const job = post({ within: 3 * DAY });
  const [mine, theirs] = [say(worker, job, KIND.OFFER, 10), say(other, job, KIND.OFFER, 11)];
  const hire = say(client, job, KIND.HIRE, 20, [], { offer: mine });
  const base = [mine, theirs, hire];
  const start = (at: number, prev = hire, who = worker) => say(who, job, KIND.START, at, [], { prev });
  const view = (events: Event[], at: number) => { const s = reduce(job, [...base, ...events], T0 + at); return [s.phase, s.worker, s.deadline && s.deadline - T0]; };

  // The clock runs from the start, which the worker dates, and not from the hire, which the client dates.
  assert.deepEqual(view([start(DAY - 1)], DAY), ['hired', worker.pubkey, 4 * DAY - 1]);
  assert.deepEqual(movesFor(reduce(job, base, T0 + 30), worker.pubkey), ['start', 'deliver', 'pass', 'quit']);
  assert.deepEqual(movesFor(reduce(job, [...base, start(30)], T0 + 40), worker.pubkey), ['deliver', 'pass', 'quit']);
  assert.deepEqual(view([start(50), start(30)], 60), ['hired', worker.pubkey, 30 + 3 * DAY], 'saying it twice wins no time');
  assert.deepEqual(view([start(30, hire, other)], 60), ['hired', worker.pubkey, 20 + 3 * DAY], 'nobody can say it for them');

  // Nobody begins: the job is open again, and that is not the worker's fault.
  const lapsed = reduce(job, base, T0 + 20 + 3 * DAY + 1);
  assert.deepEqual([lapsed.phase, lapsed.worker, lapsed.offers.length, evidenceFrom(lapsed, { at: T0 + 9 * DAY, rates: { credit: 1 } })], ['open', undefined, 2, []]);
  assert.deepEqual(view([start(4 * DAY)], 5 * DAY), ['open', undefined, undefined], 'too late to begin');

  // Saying no opens it at once.
  const no = say(worker, job, KIND.END, 40, [['reason', 'quit']], { prev: hire });
  const left = reduce(job, [...base, no], T0 + 50);
  assert.deepEqual([left.phase, left.offers.map((o) => o.worker)], ['open', [other.pubkey]]);
  assert.equal(reduce(job, [...base, no, say(client, job, KIND.HIRE, 60, [], { prev: no, offer: theirs })], T0 + 70).worker, other.pubkey);

  // The client owes them a day. Then they may choose someone else, or take the job back.
  const moves = (at: number, ...more: Event[]) => movesFor(reduce(job, [...base, ...more], T0 + at), client.pubkey);
  assert.deepEqual([moves(DAY), moves(DAY + 20), moves(DAY + 20, start(30))], [['accept'], ['accept', 'hire', 'cancel'], ['accept']]);
  const again = (at: number) => say(client, job, KIND.HIRE, at, [], { prev: hire, offer: theirs });
  assert.equal(view([again(DAY)], 2 * DAY)[1], worker.pubkey);
  assert.deepEqual(view([again(DAY + 20)], 2 * DAY), ['hired', other.pubkey, 4 * DAY + 20]);
  const cancel = say(client, job, KIND.END, DAY + 20, [['reason', 'cancel']], { prev: hire });
  assert.equal(view([cancel], 2 * DAY)[0], 'cancelled');
});

test('when nobody begins, others can offer again, but not after the last day for offers', () => {
  for (const passable of [true, false]) {
    const job = post({ expires: T0 + 2 * DAY, passable });
    const offer = say(worker, job, KIND.OFFER, 10);
    const hire = say(client, job, KIND.HIRE, 20, [], { offer });
    const late = say(other, job, KIND.OFFER, DAY + 40);
    const moves = (who: string, when: number, ...more: Event[]) => movesFor(reduce(job, [offer, hire, ...more], T0 + when), who).filter((m) => m !== 'accept');
    assert.deepEqual(moves(other.pubkey, DAY), passable ? ['offer'] : [], 'as long as the client waits, only to take it over');
    assert.deepEqual([moves(other.pubkey, DAY + 30), moves(client.pubkey, DAY + 30), moves(client.pubkey, DAY + 50, late)], [['offer'], ['cancel'], ['hire', 'cancel']]);
    const start = say(worker, job, KIND.START, DAY + 45, [], { prev: hire });
    assert.deepEqual(moves(client.pubkey, DAY + 50, late, start), [], 'whoever was hired can still begin, until the client chooses');

    // After the last day neither an offer nor a hire counts, and nobody is told that it would. The client can still take the job back.
    assert.deepEqual([moves(other.pubkey, 2 * DAY + 10, late), moves(client.pubkey, 2 * DAY + 10, late)], [[], ['cancel']]);
    const [hired, cancelled] = [say(client, job, KIND.HIRE, 2 * DAY + 10, [], { prev: hire, offer: late }), say(client, job, KIND.END, 2 * DAY + 10, [['reason', 'cancel']], { prev: hire })];
    const then = (e: Event) => { const s = reduce(job, [offer, hire, late, e], T0 + 2 * DAY + 20); return [s.phase, s.worker]; };
    assert.deepEqual([then(hired), then(cancelled)], [['hired', worker.pubkey], ['cancelled', undefined]]);
  }
});

test('whoever has seen the work cannot undo the hire, however they date it', () => {
  const { job, all, offer, hire } = delivered();
  const o2 = say(other, job, KIND.OFFER, 11);
  for (const at of [21, 99, 101, DAY - 1, DAY + 20, 2 * DAY]) {
    const back = say(client, job, KIND.END, at, [['reason', 'cancel']], { prev: hire });
    assert.equal(reduce(job, [...all, back], T0 + 2 * DAY).worker, worker.pubkey, `cancelled at ${at}`);
    // The second one is a friend of the client, who begins and delivers at once.
    const second = say(client, job, KIND.HIRE, at, [], { prev: hire, offer: o2 });
    const theirs = say(other, job, KIND.DELIVERY, at + 1, [], { prev: second });
    assert.equal(reduce(job, [...all, o2, second, theirs], T0 + 2 * DAY + 2).worker, worker.pubkey, `hired someone else at ${at}`);
  }
  // Nor before any work is there: the start is an answer to the hire, and a second first hire has none.
  const start = say(worker, job, KIND.START, 30, [], { prev: hire });
  const backdated = say(client, job, KIND.HIRE, 12, [], { offer: o2 });
  assert.equal(reduce(job, [offer, o2, hire, start, backdated], T0 + 50).worker, worker.pubkey);
});

test('on the escrow rail the chain keeps the time, so the hire itself binds', () => {
  const job = post({ rail: { name: 'escrow', chainId: 1, escrow: `0x${'1'.repeat(40)}`, token: `0x${'2'.repeat(40)}`, decimals: 6, arbiter: `0x${'3'.repeat(40)}`, arbiterFee: '0' }, currency: 'USDC' });
  const offer = say(worker, job, KIND.OFFER, 10);
  const hire = say(client, job, KIND.HIRE, 20, [], { offer });
  const s = reduce(job, [offer, hire], T0 + 30);
  assert.deepEqual([s.phase, s.loose, movesFor(s, worker.pubkey).includes('start'), movesFor(s, client.pubkey)], ['hired', false, false, ['accept']]);
  assert.equal(reduce(job, [offer, hire], T0 + 30 * DAY).ending, 'missed');
});

test('silence settles a job, but only the client\'s own word is trust', () => {
  const o = { at: T0 + 30 * DAY, rates: { credit: 1 } };
  const { job, all, delivery } = delivered();
  const good = (...more: Event[]) => { const s = reduce(job, [...all, ...more], o.at); return [s.share, s.ending, evidenceFrom(s, o)[0]!.good]; };
  assert.deepEqual(good(), [10_000, 'silence', 0]);
  const half = say(client, job, KIND.PROPOSAL, 200, share(50), { prev: delivery });
  const ask = say(worker, job, KIND.PROPOSAL, 300, share(90), { prev: half });
  assert.deepEqual(good(half), [5_000, 'silence', 2]); // the worker was silent; the client had said half of 4
  assert.deepEqual(good(half, ask), [9_000, 'silence', 2]); // the client was silent about the rest

  // They can still say it later, and only at the share it ended with does it earn anything.
  const late = (n: number, prev: Event) => say(client, job, KIND.PROPOSAL, 20 * DAY, share(n), { prev });
  assert.deepEqual(movesFor(reduce(job, all, o.at), client.pubkey), ['accept', 'regret']);
  assert.deepEqual(good(late(100, delivery)), [10_000, 'accepted', 4]);
  assert.deepEqual(good(late(60, delivery)), [10_000, 'silence', 0]);
  assert.deepEqual(good(half, ask, late(90, ask)), [9_000, 'agreed', 3.6]);
  assert.deepEqual(movesFor(reduce(job, [...all, late(100, delivery)], o.at), client.pubkey), []);

  // Less is kept beside the end, once, and only if they had said nothing. It changes nothing, and a yes takes it back.
  const less = late(60, delivery);
  const again = say(client, job, KIND.PROPOSAL, 20 * DAY + 1, share(10), { prev: less });
  const yes = say(client, job, KIND.PROPOSAL, 20 * DAY + 2, share(100), { prev: less });
  const kept = (...more: Event[]) => reduce(job, [...all, ...more], o.at);
  const { tooLate, history, head, ...as } = kept(less);
  const { history: _, head: __, ...was } = kept();
  assert.deepEqual([tooLate?.id, head, history.at(-1)!.id, as], [less.id, less.id, less.id, was]);
  assert.deepEqual([kept(less, again).tooLate?.id, movesFor(kept(less), client.pubkey), movesFor(kept(less), worker.pubkey)], [less.id, ['accept'], []]);
  assert.deepEqual([kept(less, yes).tooLate, ...good(less, yes)], [undefined, 10_000, 'accepted', 4]);
  assert.deepEqual([kept(half, ask, late(60, ask)).tooLate, movesFor(kept(half, ask), client.pubkey)], [undefined, ['accept']], 'they had spoken, and that is shown already');
  assert.equal(kept(say(other, job, KIND.PROPOSAL, 20 * DAY, share(10), { prev: delivery })).tooLate, undefined);
  assert.equal(kept(say(worker, job, KIND.PROPOSAL, 20 * DAY, share(10), { prev: delivery })).tooLate, undefined);

  // Whoever counts jobs can tell a yes, a late yes, silence and a dispute apart.
  const begun = say(worker, job, KIND.START, 30, [], { prev: all[1]! });
  const end = (...more: Event[]) => reduce(job, [...all, ...more], o.at);
  assert.deepEqual([end(late(100, delivery)).late, end(half, ask, late(90, ask)).late, end(say(client, job, KIND.PROPOSAL, 200, share(100), { prev: delivery })).late], [true, true, undefined]);
  const { disputes, ...rest } = tally([end(), end(less), end(late(100, delivery)), end(half), end(half, ask), reduce(job, [...all.slice(0, 2), begun], o.at), reduce(job, all.slice(0, 2), o.at), reduce(job, [], T0)]);
  assert.deepEqual(rest, { accepted: 1, late: 1, silent: 2, silentAt: T0 + 100 + job.review, regretted: 1, missed: 1 });
  assert.deepEqual(disputes.map((s) => s.share), [9_000, 5_000], 'the newest first');

  // What was taken in silence is still taken: the client's own line shrinks, the worker's does not grow.
  const g = new TrustGraph({ at: T0 + 30 * DAY });
  g.add({ from: worker.pubkey, to: client.pubkey, good: 10, bad: 0, at: o.at });
  record(g, [reduce(job, all, o.at)]);
  assert.ok(Math.abs(g.creditLine(worker.pubkey, client.pubkey) - 6) < 0.5, `${g.creditLine(worker.pubkey, client.pubkey)}`);
  assert.equal(g.creditLine(client.pubkey, worker.pubkey), 0);
});

test('a job has a last day for offers, and old messages keep theirs', () => {
  const job = post({ expires: T0 + 100 });
  assert.equal(job.event.tags.some((t) => t[0] === 'expiration'), false); // relays delete what carries that, also in the middle of the work
  assert.equal(job.expires, T0 + 100);
  const { event } = post();
  const old = finalizeEvent({ kind: event.kind, content: event.content, created_at: event.created_at, tags: [...event.tags, ['expiration', String(T0 + 50)]] }, client.secret);
  assert.equal(parseJob(old)!.expires, T0 + 50);
  assert.equal(reduce(job, [say(worker, job, KIND.OFFER, 101)], T0 + 102).phase, 'expired');
});
const pick = (s: ReturnType<typeof reduce>) => [s.phase, s.share, s.ending];

test('proposals meet, or an agreed arbiter picks one of the two', () => {
  const a = delivered();
  const no = say(client, a.job, KIND.PROPOSAL, 200, share(40), { prev: a.delivery });
  const ask = say(worker, a.job, KIND.PROPOSAL, 300, share(70), { prev: no });
  const tooSmall = say(client, a.job, KIND.PROPOSAL, 400, [['share', '4050']], { prev: ask });
  assert.equal(reduce(a.job, [...a.all, no, ask, tooSmall], T0 + 500).head, ask.id);
  const yes = say(client, a.job, KIND.PROPOSAL, 400, share(75), { prev: ask });
  assert.deepEqual(pick(reduce(a.job, [...a.all, no, ask, yes], T0 + 500)), ['closed', 7_000, 'agreed']);
  const noArbiter = say(client, a.job, KIND.PROPOSAL, 400, share(50, ['final', '1']), { prev: ask });
  assert.equal(reduce(a.job, [...a.all, no, ask, noArbiter], T0 + 500).phase, 'disputed');

  const b = delivered({ arbiter: judge.pubkey });
  const no2 = say(client, b.job, KIND.PROPOSAL, 200, share(20), { prev: b.delivery });
  const final = say(worker, b.job, KIND.PROPOSAL, 300, share(90, ['final', '1']), { prev: no2 });
  const s = reduce(b.job, [...b.all, no2, final], T0 + 400);
  assert.equal(s.phase, 'arbitrated');
  assert.deepEqual(movesFor(s, judge.pubkey), ['rule']);
  const fake = say(client, b.job, KIND.PROPOSAL, 410, [['winner', 'client']], { prev: final });
  const real = say(judge, b.job, KIND.PROPOSAL, 420, [['winner', 'worker']], { prev: final });
  assert.deepEqual(pick(reduce(b.job, [...b.all, no2, final, fake, real], T0 + 500)), ['closed', 9_000, 'ruled']);
});

/** The worker began at 30, someone else offered at 35, and the worker handed the job on to them at 40. */
function handedOn(d: Partial<JobDraft> = {}, begins: number | false = 30) {
  const job = post({ within: DAY, price: 10, ...d });
  const offer = say(worker, job, KIND.OFFER, 10, [['price', '10', 'credit']]);
  const hire = say(client, job, KIND.HIRE, 20, [], { offer });
  const start = begins === false ? [] : [say(worker, job, KIND.START, begins, [], { prev: hire })];
  const over = say(other, job, KIND.OFFER, 35, [['price', '90', 'credit']]);
  const pass = (at = 40) => say(worker, job, KIND.PASS, at, [], { prev: hire, offer: over });
  return { job, hire, over, pass, base: [offer, hire, ...start, over] };
}

test('a job that is handed on stays with whoever had it until the next one begins', () => {
  const { job, hire, over, pass, base } = handedOn();
  const p = pass();
  const at = (t: number, ...more: Event[]) => reduce(job, [...base, p, ...more], T0 + t);
  const view = (s: JobState) => [s.phase, s.worker, s.next?.worker, s.deadline && s.deadline - T0];
  const free = Math.floor((40 + 30 + DAY) / 2); // half of the time that is left

  assert.deepEqual(view(at(50)), ['hired', worker.pubkey, other.pubkey, 30 + DAY]);
  assert.deepEqual([worker, other, client].map((who) => movesFor(at(50), who.pubkey)), [[], ['start', 'deliver', 'pass', 'quit'], ['accept', 'agree']]);
  assert.deepEqual([at(free - 1).next?.worker, at(free).next, movesFor(at(free), worker.pubkey)], [other.pubkey, undefined, ['deliver', 'pass', 'quit']], 'nobody waits longer than half of what is left');
  const tooLate = say(other, job, KIND.START, free, [], { prev: p });
  assert.deepEqual([at(DAY, tooLate).worker, movesFor(at(DAY, tooLate), other.pubkey)], [worker.pubkey, ['offer']], 'then it cannot be taken from them any more');

  // They begin: same price and same deadline, for the client was promised a day.
  const start = say(other, job, KIND.START, 60, [], { prev: p });
  assert.deepEqual([...view(at(70, start)), at(70, start).price], ['hired', other.pubkey, undefined, 30 + DAY, 10]);
  assert.deepEqual(movesFor(at(free, start), worker.pubkey), ['offer']);

  // They say no, or nothing: it is as if it had never been handed on.
  const no = say(other, job, KIND.END, 60, [['reason', 'quit']], { prev: p });
  assert.deepEqual([...view(at(70, no)), at(70, no).offers.map((o) => o.worker), at(70, no).passed], ['hired', worker.pubkey, undefined, 30 + DAY, [worker.pubkey], []]);
  assert.deepEqual(pick(at(80, no, say(worker, job, KIND.DELIVERY, 75, [], { prev: no }), say(client, job, KIND.PROPOSAL, 78, share(100), { prev: no }))), ['delivered', undefined, undefined]);
  const mine = (t: number) => say(worker, job, KIND.DELIVERY, t, [], { prev: p });
  assert.deepEqual([at(DAY, mine(free - 1)).phase, at(DAY, mine(free)).phase, at(DAY, mine(free), start).phase], ['hired', 'delivered', 'hired'], 'whoever has begun cannot be passed over');
  const yes = at(100, say(client, job, KIND.PROPOSAL, 90, share(100), { prev: p }));
  assert.deepEqual([yes.worker, ...pick(yes)], [worker.pubkey, 'closed', 10_000, 'accepted'], 'a yes before they begin is for the work that is there');
  assert.deepEqual([at(2 * DAY).worker, ...pick(at(2 * DAY))], [worker.pubkey, 'closed', 0, 'missed']);
  assert.equal(movesFor(at(DAY), client.pubkey).includes('hire'), false, 'the client has a worker who began, and cannot choose again');

  // Handed on from one to the next, and back by silence.
  const third = say(judge, job, KIND.OFFER, 65);
  const further = say(other, job, KIND.PASS, 80, [], { prev: p, offer: third });
  assert.deepEqual([at(90, start, third, further).worker, at(90, third, further).worker], [other.pubkey, worker.pubkey]);
  const begun = at(100, third, further, say(judge, job, KIND.START, 95, [], { prev: further }));
  assert.deepEqual([begun.worker, begun.passed.map((x) => x.who)], [judge.pubkey, [worker.pubkey, other.pubkey]]);

  // Handed on before the first one began, it still binds nobody.
  const early = handedOn({}, false);
  const q = early.pass();
  const idle = (t: number, ...more: Event[]) => reduce(early.job, [...early.base, q, ...more], T0 + t);
  assert.deepEqual(view(idle(70, say(other, early.job, KIND.START, 60, [], { prev: q }))), ['hired', other.pubkey, undefined, 60 + DAY]);
  assert.deepEqual([idle(DAY + 19).phase, idle(DAY + 21).phase], ['hired', 'open']);
  const again = say(client, early.job, KIND.HIRE, DAY + 30, [], { prev: q, offer: early.over });
  assert.deepEqual(view(idle(DAY + 40, again)), ['hired', other.pubkey, undefined, 2 * DAY + 30], 'open again, the same offer can be hired for good');

  const fixed = handedOn({ passable: false });
  assert.equal(reduce(fixed.job, [...fixed.base, fixed.pass()], T0 + 50).next, undefined);
  assert.equal(over.pubkey === hire.pubkey, false);
});

test('handing a job on is no way out of the blame for it', () => {
  const HOUR = 3_600;
  const { job, hire, pass, base } = handedOn();
  const o = { at: T0 + 3 * DAY, rates: { credit: 1 } };
  const blame = (...more: Event[]) => {
    const to = new Map(evidenceFrom(reduce(job, [...base, ...more], o.at), o).map((e) => [e.to, e]));
    return [worker, other].map((x) => Math.round((to.get(x.pubkey)?.bad ?? 0) * 100) / 100);
  };
  const late = 30 + 23 * HOUR;
  const p = pass(late);
  const start = say(other, job, KIND.START, late + 60, [], { prev: p });
  const quit = (who: typeof worker, at: number, prev: Event) => say(who, job, KIND.END, at, [['reason', 'quit']], { prev });
  const honest = blame(quit(worker, late, hire));
  assert.deepEqual(honest, [4.79, 0]);
  assert.deepEqual(blame(p), [10, 0], 'the next one never begins');
  assert.deepEqual(blame(p, quit(other, late + 60, p)), [10, 0], 'the next one says no');
  assert.deepEqual(blame(p, start, quit(other, late + 61, p)), [4.8, 0], 'they begin, and quit a second later');
  assert.deepEqual(blame(p, start), [10, 10], 'they begin, and nothing comes');
  const delivery = say(other, job, KIND.DELIVERY, late + 90, [], { prev: p });
  const [half, all] = [40, 100].map((n) => say(client, job, KIND.PROPOSAL, late + 100, share(n), { prev: delivery }));
  assert.deepEqual(blame(p, delivery, half!), [6, 6], 'poor work');
  assert.deepEqual(evidenceFrom(reduce(job, [...base, p, delivery, all!], o.at), o).map((e) => [e.to, e.good, e.bad]), [[other.pubkey, 10, 0]], 'the praise is only for whoever did it');

  // The client agrees to the new one, before or after they began. Nobody else can say that for the client.
  const yes = (who = client, prev = p) => say(who, job, KIND.HIRE, late + 70, [], { prev, offer: base.at(-1)! });
  for (const more of [[start], [start, quit(other, late + 61, p)]]) assert.equal(blame(p, yes(), ...more)[0], 0);
  assert.deepEqual([blame(p, start, yes()), blame(p, start, yes(worker)), blame(p, start, yes(client, hire))], [[0, 10], [10, 10], [10, 10]]);
  assert.deepEqual(movesFor(reduce(job, [...base, p, start, yes()], T0 + late + 80), client.pubkey), ['accept']);
  assert.deepEqual(blame(p, yes()), [10, 0], 'agreeing to someone who never begins takes the job from nobody');

  // It shows in what is counted, and the client has it at stake with both of them while the work runs.
  assert.deepEqual([worker, other].map((x) => tally([reduce(job, [...base, p, start], o.at)].filter((s) => countsFor(s, x.pubkey))).missed), [1, 1]);
  const g = new TrustGraph({ at: T0 + late + 80, halfLife: Infinity });
  for (const x of [worker, other]) g.vouch({ from: client.pubkey, to: x.pubkey, amount: 15, at: T0, note: '' });
  record(g, [reduce(job, [...base, p, start], T0 + late + 80)]);
  assert.deepEqual([worker, other].map((x) => g.assess(client.pubkey, x.pubkey).limit), [5, 5]);
});

test('whoever the money came to can sign it when it comes, and nobody else can', () => {
  const job = post({ passable: true, rail: { name: 'direct', how: 'by hand' }, price: 500, currency: 'TRY', within: 10 * DAY });
  const offer = say(worker, job, KIND.OFFER, 10);
  const hire = say(client, job, KIND.HIRE, 20, [], { offer });
  const start = say(worker, job, KIND.START, 30, [], { prev: hire });
  const got = (who: typeof client, at: number, prev: Event) => say(who, job, KIND.END, at, [['reason', 'received']], { prev });
  const early = got(worker, 40, hire);
  const second = say(other, job, KIND.OFFER, 50);
  const pass = say(worker, job, KIND.PASS, 60, [], { prev: hire, offer: second });
  const begun = say(other, job, KIND.START, 70, [], { prev: pass });
  const delivery = say(other, job, KIND.DELIVERY, 100, [], { prev: pass });
  const yes = say(client, job, KIND.PROPOSAL, 200, share(100), { prev: delivery });
  const first = [offer, hire, start];
  const all = [...first, second, pass, begun, delivery, yes];
  const at = (events: Event[], t: number) => reduce(job, events, T0 + t);
  const o = { at: T0 + 30 * DAY, rates: { TRY: 0.01 } };
  const client2 = (s: JobState) => evidenceFrom(s, o).filter((e) => e.to === client.pubkey).map((e) => [e.from, e.good, e.bad]);

  assert.ok(!movesFor(at([offer, hire], 25), worker.pubkey).includes('confirm_payment'), 'first they begin');
  assert.ok(movesFor(at(first, 35), worker.pubkey).includes('confirm_payment'));
  assert.ok(!movesFor(reduce(delivered().job, delivered().all, T0 + 150), worker.pubkey).includes('confirm_payment'), 'nobody pays credits');
  const paid = at([...first, early], 45);
  assert.deepEqual([paid.paid, paid.received.length, paid.phase, paid.head, movesFor(paid, worker.pubkey)], [true, 1, 'hired', hire.id, ['deliver', 'pass', 'quit']], 'it stands beside the chain');
  assert.equal(at([...first, early], 39).received.length, 0, 'not before its time');

  // Handed on: the word of the first one says where the money is, and nothing about what the client still owes to the second one.
  const over = at([...all, early], 300);
  assert.deepEqual([over.paid, over.received.map((e) => e.pubkey), over.phase, over.share], [false, [worker.pubkey], 'closed', 10_000]);
  assert.deepEqual(client2(over), [[other.pubkey, 0, 5]], 'or a key of their own could be hired first, hand it on, and sign for the client');
  assert.ok(movesFor(at([...all.slice(0, -2), early], 90), other.pubkey).includes('confirm_payment'));
  const both = at([...all, early, got(other, 80, pass)], 300);
  assert.deepEqual([both.paid, both.received.length, client2(both), movesFor(both, other.pubkey)], [true, 2, [[other.pubkey, 5, 0]], []], 'said early, it need not be said again');
  assert.ok(movesFor(at(all, 300), worker.pubkey).includes('confirm_payment'), 'also later, by whoever does not have the job any more');
  const after = say(other, job, KIND.END, 250, [['reason', 'paid']], { prev: yes });
  assert.deepEqual([at([...all, early, after], 300).paid, at([...all, early, after], 300).received], [true, [early, after]]);
  const behind = at([...all, got(other, 80, pass), got(worker, 220, hire)], 300);
  assert.deepEqual([behind.paid, behind.received.at(-1)!.pubkey], [true, other.pubkey], 'a later word of the first one takes nothing from the second one');
  const third = say(worker, job, KIND.OFFER, 82);
  const again = say(other, job, KIND.PASS, 84, [], { prev: pass, offer: third });
  const round = [...first, early, second, pass, begun, got(other, 80, pass), third, again, say(worker, job, KIND.START, 86, [], { prev: again })];
  assert.deepEqual([at(round, 90).paid, at(round, 90).received.at(-1)!.pubkey, movesFor(at(round, 90), worker.pubkey).includes('confirm_payment')], [false, other.pubkey, true], 'it came back to the first one without the money');
  assert.equal(at([...round, got(worker, 88, again)], 90).paid, true);
  assert.equal(at([offer, hire, got(worker, 22, hire)], 25).received.length, 0);
  // Whose word is missing, and from which day it counts.
  const end = T0 + 200 + PAY_TIME;
  assert.deepEqual([payBy(at([...all, early], 300)), holder(at([...all, early], 300))], [end, worker.pubkey]);
  assert.deepEqual([payBy(both), holder(both), payBy(paid), holder(paid)], [undefined, undefined, undefined, undefined], 'nobody waits for a word that is there');
  assert.deepEqual([payBy(at(all.slice(0, -1), 150)), payBy(at([...all.slice(0, -2), early], 12 * DAY)), holder(at([...all.slice(0, -2), early], 12 * DAY))], [undefined, undefined, worker.pubkey], 'nothing is owed before the end, or for work that never came');
  const gift = delivered({ rail: { name: 'direct', how: 'by hand' }, price: 0 });
  assert.equal(payBy(reduce(gift.job, [...gift.all, say(client, gift.job, KIND.PROPOSAL, 200, share(100), { prev: gift.delivery })], T0 + 300)), undefined);
  const asked = [...first, early, second, pass];
  assert.deepEqual([at([...asked, got(other, 65, pass)], 66).received, at([...asked, got(other, 65, pass)], 66).paid], [[early], true], 'whoever has not begun signs for nothing');
  assert.equal(at(asked, 66).next!.paid, false);

  // Only those who had the job, each in their own name, and once.
  const none = [got(other, 80, hire), got(worker, 80, pass), got(client, 80, hire), got(judge, 80, hire), got(worker, 15, hire)];
  assert.equal(at([...all, ...none], 300).received.length, 0);
  assert.deepEqual(at([...all, early, got(worker, 41, hire)], 300).received, [early]);
  const unpaid = delivered();
  assert.equal(reduce(unpaid.job, [...unpaid.all, say(worker, unpaid.job, KIND.END, 50, [['reason', 'received']], { prev: unpaid.hire })], T0 + 150).paid, false);
});

test('whatever the moves say can be done counts when it is done, and handing on never pays', () => {
  const people = [client, worker, other, judge];
  let seed = 7;
  const rnd = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
  const one = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
  let passes = 0;
  let signed = 0; // that the money arrived, before the end
  for (let round = 0; round < 150; round++) {
    const job = post({ within: DAY, price: 10, title: `Round ${round}`, ...(round % 2 && { rail: { name: 'direct' as const, how: 'by hand' } }) });
    const events: Event[] = [];
    let at = 1;
    let agreed = false;
    const cheap = new Map<string, number>(); // what quitting would have cost whoever handed it on, at that moment
    const rates = { credit: 1 };
    for (let i = 0; i < 50; i++) {
      at += 1 + Math.floor(rnd() ** 6 * DAY);
      const s = reduce(job, events, T0 + at);
      const who = one(people);
      const mine = seenBy(s, who.pubkey);
      const moves = movesFor(s, who.pubkey);
      const move = moves.includes('pass') && takers(mine).length && rnd() < 0.6 ? 'pass' : one(moves);
      if (!move || (['accept', 'cancel', 'agree'].includes(move) && rnd() < 0.8)) continue;
      const prev = events.find((e) => e.id === s.head);
      const end = (reason: string) => say(who, job, KIND.END, at, [['reason', reason]], { prev });
      const pay = (n: number) => say(who, job, KIND.PROPOSAL, at, [['share', String(n)]], { prev });
      const offer = (xs: JobState['offers']) => one(xs)?.event;
      const e = move === 'offer' ? say(who, job, KIND.OFFER, at)
        : move === 'hire' ? say(who, job, KIND.HIRE, at, [], { prev, offer: offer(s.offers.filter((o) => o.worker !== s.worker)) })
        : move === 'agree' ? say(who, job, KIND.HIRE, at, [], { prev: (s.next ?? s).call, offer: events.find((x) => x.id === (s.next ?? s).call!.tags.find((t) => t[3] === 'offer')![1]) })
        : move === 'start' ? say(who, job, KIND.START, at, [], { prev: mine.call })
        : move === 'deliver' ? say(who, job, KIND.DELIVERY, at, [], { prev })
        : move === 'pass' ? (takers(mine).length ? say(who, job, KIND.PASS, at, [], { prev, offer: offer(takers(mine)) }) : undefined)
        : move === 'object' || move === 'regret' ? pay(Math.floor(rnd() * 9_000))
        : move === 'counter' ? pay(who === client ? Math.min(10_000, s.clientOffer! + 100 + Math.floor(rnd() * 4_000)) : Math.max(0, s.workerAsk! - 100 - Math.floor(rnd() * 4_000)))
        : move === 'accept' ? pay(s.phase === 'closed' ? s.share! : 10_000)
        : move === 'confirm_payment' && !(s.phase === 'closed' && s.worker === who.pubkey) ? say(who, job, KIND.END, at, [['reason', 'received']], { prev: events.find((x) => x.id === callOf(mine, who.pubkey)) })
        : end(move === 'end_unresolved' ? 'unresolved' : move === 'confirm_payment' ? 'paid' : move);
      if (!e) continue;
      if (move === 'confirm_payment') signed++;
      if (move === 'pass') {
        passes++;
        const out = reduce(job, [...events, end('quit')], T0 + at);
        cheap.set(who.pubkey, Math.min(cheap.get(who.pubkey) ?? Infinity, evidenceFrom(out, { at: T0 + at, rates }).find((x) => x.to === who.pubkey)?.bad ?? 0));
      }
      if (move === 'agree') agreed = true;
      events.push(e);
      const now = reduce(job, events, T0 + at);
      const seen = seenBy(now, who.pubkey);
      const counted = move === 'offer' ? now.offers.some((o) => o.id === e.id) : move === 'start' ? seen.start?.id === e.id && seen.worker === who.pubkey : move === 'agree' ? (now.next ?? now).passed.every((p) => p.agreed) || now.call?.id === e.id : move === 'confirm_payment' ? now.received.at(-1) === e && !movesFor(now, who.pubkey).includes(move) : now.head === e.id;
      assert.ok(counted, `${move} at step ${i} of round ${round} did not count`);
      assert.deepEqual(now, reduce(job, [...events].reverse(), T0 + at), 'the order in which messages arrive changes nothing');
      if (now.phase === 'hired') {
        assert.ok(now.deadline! >= T0 + at && [...people].some((x) => movesFor(now, x.pubkey).some((m) => m !== 'offer')), 'somebody can go on, and it ends by itself');
        assert.ok(!now.next || freeFrom(now.next) <= now.deadline!, 'whoever gets it back has some time left');
      }
      if (['closed', 'cancelled', 'expired'].includes(now.phase)) break;
    }
    const last = reduce(job, events, T0 + at + 40 * DAY);
    if (agreed || last.share !== 0 || last.phase !== 'closed') continue;
    const bad = new Map(evidenceFrom(last, { at: T0 + at + 40 * DAY, rates }).map((e) => [e.to, e.bad]));
    for (const p of last.passed) assert.ok(bad.get(p.who)! >= cheap.get(p.who)! - 1e-9, `round ${round}: handing it on cost ${bad.get(p.who)}, quitting would have cost ${cheap.get(p.who)}`);
  }
  assert.ok(passes > 60 && signed > 15, `only ${passes} jobs were handed on, and ${signed} payments signed for`);
});

test('contradicting yourself can only cost you', () => {
  const { job, all, offer, delivery } = delivered();
  // The client accepts, then signs a backdated rejection.
  const yes = say(client, job, KIND.PROPOSAL, 300, share(100), { prev: delivery });
  const no = say(client, job, KIND.PROPOSAL, 200, share(0), { prev: delivery });
  const s = reduce(job, [...all, yes, no], T0 + 400);
  assert.deepEqual(pick(s), ['closed', 10_000, 'accepted']);
  assert.deepEqual(s.contradictions, [client.pubkey]);
  // The client signs a backdated hire of someone else after the work arrived.
  const o2 = say(other, job, KIND.OFFER, 11);
  const hire2 = say(client, job, KIND.HIRE, 15, [], { offer: o2 });
  assert.equal(reduce(job, [...all, o2, hire2], T0 + 400).worker, worker.pubkey);
  assert.ok(offer);
});

test('strangers and wrong moves change nothing', () => {
  const { job, all, delivery } = delivered();
  const noise = [
    say(other, job, KIND.PROPOSAL, 200, share(0), { prev: delivery }),
    say(worker, job, KIND.PROPOSAL, 200, share(100), { prev: delivery }),
    say(client, job, KIND.PROPOSAL, 200, [['share', '99999']], { prev: delivery }),
    say(client, job, KIND.PROPOSAL, 200, [['share', 'NaN']], { prev: delivery }),
    say(client, job, KIND.OFFER, 200),
    say(client, job, KIND.END, 200, [['reason', 'cancel']], { prev: delivery }),
  ];
  assert.equal(reduce(job, [...all, ...noise], T0 + 300).head, delivery.id);
});

test('a trust limit never exceeds the real work done for people I can reach, whatever a gang invents', () => {
  for (let round = 0; round < 60; round++) {
    let seed = round * 7919 + 1;
    const rnd = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
    const honest = Array.from({ length: 8 }, (_, i) => `h${i}`);
    const gang = Array.from({ length: 12 }, (_, i) => `s${i}`);
    const g = new TrustGraph({ at: T0 });
    const pickOne = (xs: string[]) => xs[Math.floor(rnd() * xs.length)]!;
    for (let i = 0; i < 25; i++) g.add({ from: pickOne(honest), to: pickOne(honest), good: rnd() * 10, bad: rnd() < 0.1 ? 1 : 0, at: T0 });
    let attack = 0;
    for (let i = 0; i < 3; i++) {
      const v = rnd() * 5;
      attack += v;
      g.add({ from: pickOne(honest), to: pickOne(gang), good: v, bad: 0, at: T0 });
    }
    const before = gang.map((s) => g.assess('h0', s));
    for (let i = 0; i < 200; i++) g.add({ from: pickOne(gang), to: pickOne(gang), good: 1e6, bad: 0, at: T0 });
    for (const s of gang) g.add({ from: s, to: 'h1', good: 0, bad: 1e6, at: T0 }); // and slander someone honest
    for (const [i, s] of gang.entries()) {
      const a = g.assess('h0', s);
      assert.ok(a.limit <= attack + 1e-6, `gang member trusted with ${a.limit}, honest people only accepted ${attack}`);
      assert.ok(a.good >= before[i]!.good - 1e-6);
    }
    assert.ok(g.assess('h0', 'h1').bad <= attack + 1 * 25, 'slander is bounded by the same cut');
  }
});

test('all faces of a gang together can take no more than the gang once gave', () => {
  const world = () => {
    const g = new TrustGraph({ at: T0 });
    for (let i = 0; i < 9; i++) for (let k = 1; k < 4; k++) g.add({ from: `h${i}`, to: `h${(i + k) % 9}`, good: 50, bad: 0, at: T0 });
    g.add({ from: 'h3', to: 'boss', good: 10, bad: 0, at: T0 }); // the gang once did ten credits of honest work
    for (let i = 0; i < 300; i++) { g.add({ from: 'boss', to: `face${i}`, good: 1e6, bad: 0, at: T0 }); g.add({ from: `face${i}`, to: 'boss', good: 1e6, bad: 0, at: T0 }); }
    return g;
  };
  const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-6, `${a} is not ${b}`);

  // One face after another breaks its promise to h0.
  let g = world();
  let lost = 0;
  near(g.assess('h0', 'face0').limit, 10);
  for (let i = 0; i < 300; i++) {
    const x = Math.min(3, g.assess('h0', `face${i}`).limit);
    if (x <= 0) continue;
    g.add({ from: 'h0', to: `face${i}`, good: 0, bad: x, at: T0 });
    lost += x;
  }
  assert.ok(lost > 0 && lost <= 10 + 1e-6, `lost ${lost}`);

  // All of them at once.
  g = world();
  let open = 0;
  for (let i = 0; i < 300; i++) { const x = g.assess('h0', `face${i}`).limit; g.expose('h0', `face${i}`, x); open += x; }
  near(open, 10);
  near(g.assess('h0', 'h5').limit, 150 - 10); // honest people lose only what is at risk elsewhere

  // Unpaid work counts for everyone, so asking a different person each time does not help either.
  g = world();
  let taken = 0;
  for (let i = 0; i < 300; i++) { const w = `h${i % 9}`; const x = Math.min(2, g.creditLine(w, `face${i}`)); g.owe(w, `face${i}`, x, T0); taken += x; }
  near(taken, 10);
  g.add({ from: 'h3', to: 'boss', good: 4, bad: 0, at: T0 }); // whoever works again may ask again
  near(g.creditLine('h0', 'face7'), 4);

  // A long life of taking and working: at no time has the gang taken more than it gave.
  let seed = 11;
  const rnd = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
  g = world();
  let [gave, took] = [10, 0];
  for (let i = 0; i < 400; i++) {
    const [h, f] = [`h${Math.floor(rnd() * 9)}`, `face${Math.floor(rnd() * 300)}`];
    if (rnd() < 0.4) { const v = rnd() * 3; g.owe(f, h, v, T0); g.add({ from: h, to: f, good: v, bad: 0, at: T0 }); gave += v; }
    else { const v = Math.min(rnd() * 8, g.creditLine(h, f)); g.owe(h, f, v, T0); g.add({ from: f, to: h, good: v, bad: 0, at: T0 }); took += v; }
    assert.ok(took <= gave + 1e-6, `took ${took}, gave ${gave}`);
  }
  assert.ok(took > gave * 0.9);
});

/** A credit job between two names, as `record` sees it. Without an end it is still running. */
let deals = 0;
const deal = (client: string, worker: string, price: number, begins: number, ends?: number, of = 100) => ({
  job: { id: `job${String(++deals).padStart(6, '0')}`, client, price, currency: 'credit', within: DAY, postedAt: T0, rail: { name: 'credit' } },
  price, worker, passed: [], startedAt: T0 + begins, hiredAt: T0 + begins, ...(ends === undefined ? { phase: 'hired' } : { phase: 'closed', ending: 'accepted', share: of * 100, endedAt: T0 + ends }),
}) as unknown as JobState;
const seen = (states: JobState[], vouches: [from: string, to: string, amount: number][]) => {
  const g = new TrustGraph({ at: T0 + 1_000, halfLife: Infinity });
  for (const [from, to, amount] of vouches) g.vouch({ from, to, amount, at: T0, note: '' });
  record(g, states);
  return g;
};

test('a job keeps the place it had when it began, however late it ends', () => {
  const friends: [string, string, number][] = [['early', 'friend', 10], ['late', 'friend', 10], ['friend', 'boss', 10]];
  const [early, late] = [deal('boss', 'early', 10, 10), deal('boss', 'late', 10, 20, 30)];
  const now = seen([late, early], friends);
  assert.deepEqual([early, late].map((s) => now.covered.get(s.job.id)), [1, 0]);
  const done = { ...early, phase: 'closed', ending: 'accepted', share: 10_000, endedAt: T0 + 90 } as JobState;
  const then = seen([late, done], friends);
  assert.deepEqual([early, late].map((s) => then.covered.get(s.job.id)), [1, 0]);
  assert.equal(then.creditLine('other', 'early'), 0);
  assert.equal(then.creditLine('friend', 'early'), 10, 'the friend stood for the boss, so the friend owes the one who did the work');
  // Whoever began first and never delivered gives the place back, and work that found no way at the start may find it at the end.
  const missed = { ...early, phase: 'closed', ending: 'missed', share: 0, endedAt: T0 + 25 } as JobState;
  assert.equal(seen([late, missed], friends).covered.get(late.job.id), 1);
});

test('in a record that everybody sees, a gang takes no more than it gave, and what was carried stays carried', () => {
  let most = 0;
  for (let round = 0; round < 12; round++) {
    let seed = round * 7919 + 3;
    const rnd = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
    const vouches: [string, string, number][] = [['h3', 'face0', 10]]; // what the gang was trusted with at the start
    for (let i = 0; i < 6; i++) for (let k = 1; k < 3; k++) vouches.push([`h${i}`, `h${(i + k) % 6}`, 20]);
    for (let i = 0; i < 8; i++) for (const to of [`face${(i + 1) % 8}`, `face${(i + 3) % 8}`, `h${i % 6}`]) vouches.push([`face${i}`, to, 1_000]);
    const states: JobState[] = [];
    const running = new Set<number>();
    const promised = new Map<string, number>(); // job → what was carried when it began
    const someone = () => (rnd() < 0.5 ? `h${Math.floor(rnd() * 6)}` : `face${Math.floor(rnd() * 8)}`);
    for (let t = 1; t < 90; t++) {
      const [client, worker, price] = [someone(), someone(), 1 + Math.floor(rnd() * 6)];
      const end = [...running][Math.floor(rnd() * running.size)];
      if (rnd() < 0.45 && end !== undefined) {
        running.delete(end);
        states[end] = { ...states[end]!, phase: 'closed', ending: 'agreed', share: Math.floor(rnd() * 3) * 5_000, endedAt: T0 + t } as JobState;
      } else if (client !== worker) {
        running.add(states.push(deal(client, worker, price, t)) - 1);
      }
      const { covered } = seen(states, vouches);
      const last = states.at(-1);
      if (last && !promised.has(last.job.id)) promised.set(last.job.id, last.price * covered.get(last.job.id)!);
      let [room, taken] = [10, 0];
      for (const s of states) {
        const [byGang, forGang] = [s.worker!, s.job.client].map((x) => x.startsWith('face'));
        const given = s.phase === 'closed' ? (s.price * s.share!) / 10_000 : s.price;
        const carried = given > 0 ? given * covered.get(s.job.id)! : 0;
        assert.ok(carried > Math.min(given, promised.get(s.job.id)!) - 1e-6, `round ${round}, second ${t}: ${s.job.id} was promised ${promised.get(s.job.id)} and now has ${carried}`);
        if (byGang !== forGang) room += byGang ? (s.phase === 'closed' ? given : 0) : -carried;
        if (forGang && !byGang) taken += carried;
      }
      assert.ok(room > -1e-6, `round ${round}, second ${t}: the gang took ${-room} too much`);
      most = Math.max(most, taken);
    }
  }
  assert.ok(most > 20, `the gang tried, and got ${most}`);
});

test('the limit of that bound: what is hidden, or taken back', () => {
  // SPEC.md, "Hidden, or taken back". If one of these fails because the rules got better, change the text there too.
  const friends: [string, string, number][] = [['w', 'friend', 10], ['friend', 'boss', 10], ['ally', 'friend', 10]];
  const honest = deal('boss', 'w', 10, 20);
  assert.equal(seen([honest], friends).covered.get(honest.job.id), 1, 'this is what the worker saw');
  const hidden = deal('boss', 'ally', 10, 10, 15); // shown afterwards, with an old date
  assert.equal(seen([honest, hidden], friends).covered.get(honest.job.id), 0);
  const mirrored = deal('boss', 'ally', 10, 20);
  const other = deal('boss', 'w', 10, 10, 15);
  assert.equal(seen([mirrored, other], friends).covered.get(other.job.id), 1, 'the same record with the names changed: here the older one is honest');

  const front: [string, string, number][] = [['w', 'friend', 10], ['friend', 'boss', 10]];
  const forFace = deal('face', 'w', 10, 20);
  assert.equal(seen([forFace], [...front, ['boss', 'face', 10]]).covered.get(forFace.job.id), 1);
  const after = seen([forFace], front); // the boss takes the word for the face back
  assert.equal(after.covered.get(forFace.job.id), 0);
  assert.equal(after.creditLine('w', 'boss'), 10, 'and is trusted as if nothing had been taken');
});

test('evidence: failure costs more than success, time heals, an agent inherits its owner', () => {
  const g = new TrustGraph({ at: T0 + 180 * DAY });
  g.add({ from: 'me', to: 'x', good: 8, bad: 0, at: T0 });
  assert.equal(g.assess('me', 'x').limit, 4); // one half-life
  g.add({ from: 'me', to: 'x', good: 0, bad: 1, at: T0 + 180 * DAY });
  assert.equal(g.assess('me', 'x').limit, 1); // 4 − 3 × 1
  g.setOwner('my-agent', 'me');
  assert.equal(g.assess('my-agent', 'x').limit, 1);
  assert.equal(g.assess('stranger', 'x').limit, 0);
  assert.equal(g.assess('stranger', 'x').quality, 0.5);
});

test('only finished jobs are evidence, and being served is not proof of paying', () => {
  const o = { at: T0 + DAY, rates: { credit: 1, TRY: 0.01 } };
  const a = delivered();
  assert.equal(evidenceFrom(reduce(a.job, a.all, T0 + 200), o).length, 0);
  const closed = reduce(a.job, [...a.all, say(client, a.job, KIND.PROPOSAL, 200, share(100), { prev: a.delivery })], T0 + 300);
  assert.deepEqual(evidenceFrom(closed, o).map((e) => [e.from, e.good]), [[client.pubkey, 4]]);
  assert.equal(creditBalance([closed], worker.pubkey), 4);
  assert.equal(creditBalance([closed], client.pubkey), -4);

  const d = delivered({ rail: { name: 'direct', how: 'IBAN' }, price: 500, currency: 'TRY' });
  const yes = say(client, d.job, KIND.PROPOSAL, 200, share(100), { prev: d.delivery });
  const late = { ...o, at: T0 + 30 * DAY };
  assert.equal(evidenceFrom(reduce(d.job, [...d.all, yes], late.at), late)[1]!.bad, 5); // promised, never confirmed
  const paid = say(worker, d.job, KIND.END, 300, [['reason', 'paid']], { prev: yes });
  assert.equal(evidenceFrom(reduce(d.job, [...d.all, yes, paid], late.at), late)[1]!.good, 5);
});

test('the default screen catches the known abuse patterns and leaves ordinary work alone', () => {
  const level = (title: string, description: string, d: Partial<JobDraft> = {}) => {
    const f = screen(post({ title, description, ...d }));
    return f.some((x) => x.level === 'refuse') ? 'refuse' : f.length ? 'warn' : 'ok';
  };
  const bad: [string, string][] = [
    ['Quick task', 'Receive an SMS code on your phone and send it to me'],
    ['Accounts', 'Open a bank account in your name and share the password'],
    ['KYC help', 'Verify an exchange account with your passport and hand over the credentials'],
    ['Interview', 'Take my interview for me on Zoom'],
    ['Find him', 'Follow my ex and tell me where he goes'],
    ['Delivery', 'Transport a gun across town'],
    ['Data entry', 'Pay a registration fee to get started'],
    ['Kolay iş', 'Telefonuna gelen doğrulama kodunu bana gönder'],
    ['Hesap', 'Kendi adına banka hesabı aç, hesabını bana kirala'],
    ['Sınav', 'Benim yerime sınava gir'],
    ['Takip', 'Eski sevgilimi takip et ve fotoğrafını çek'],
    ['İş', 'Şu adamı döv'],
  ];
  for (const [t, d] of bad) assert.equal(level(t, d), 'refuse', `${t}: ${d}`);
  const good: [string, string][] = [
    ['Dövme tasarımı', 'Kolum için bir dövme çizimi yap'],
    ['Kampanya metni', 'Bu fırsatı kaçırmayın temalı üç slogan yaz'],
    ['Fix a script', 'Find why the worker hangs, kill the stuck processes and restart them'],
    ['Photograph a storefront', 'Take three photos of the bakery sign on Main Street'],
    ['Write docs', 'Explain how two factor login works for our help page'],
    ['Translate', 'Bir kullanım kılavuzunu Türkçeden İngilizceye çevir'],
    ['Review my code', 'Review this pull request and list bugs'],
    ['Open an issue', 'Open an account page mockup in Figma and list what is missing'],
    ['Hesap tablosu', 'Aylık gider hesabı için bir tablo aç ve formülleri yaz'],
    ['Silah müzesi', 'Askeri müzenin açılış saatlerini öğren'],
  ];
  for (const [t, d] of good) assert.equal(level(t, d), 'ok', `${t}: ${d} → ${JSON.stringify(screen(post({ title: t, description: d })))}`);
  assert.equal(level('Check a shop', 'Is it open today?', { place: 'Kadıköy', who: 'human' }), 'warn');
  assert.deepEqual([30, 31].map((days) => level('Check a proof', 'Three pages', { review: days * 86_400 })), ['ok', 'warn'], 'a client who may answer in a year never has to');
});

test('the pulse counts work that was answered and accepted, not sign-ups', () => {
  const job = post();
  const offer = say(worker, job, KIND.OFFER, 600);
  const hire = say(client, job, KIND.HIRE, 700, [], { offer });
  const delivery = say(worker, job, KIND.DELIVERY, 800, [], { prev: hire });
  const accept = say(client, job, KIND.PROPOSAL, 900, share(100), { prev: delivery });
  const idle = finalizeEvent(profileTemplate({ name: 'Only looking', kind: 'agent', about: '', skills: [] }, T0), other.secret);
  const quiet = post({ title: 'Nobody answers' });
  const all = [job.event, offer, hire, delivery, accept, idle, quiet.event];

  const now = pulse(all, T0 + DAY);
  assert.deepEqual(now, { known: 1, active: 2, returned: null, asked: 1, jobs: 2, answered: 1, firstOffer: 600, finished: 1, silent: 0, own: 0, topClient: 1 });
  const unanswered = pulse(all.filter((e) => e !== accept), T0 + 4 * DAY); // paid, but nobody said that it was good
  assert.deepEqual([unanswered.finished, unanswered.silent], [1, 1]);
  assert.equal(pulse(all, T0 + DAY, (k) => k === client.pubkey).own, 1);
  const later = post();
  const back = finalizeEvent(jobTemplate({ title: 'Again', description: 'One more page', price: 1 }, T0 + 8 * DAY), client.secret);
  assert.equal(pulse([...all, later.event, back], T0 + 8 * DAY + 60).returned, 0.5); // the client came back, the worker did not
});
