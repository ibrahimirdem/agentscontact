import assert from 'node:assert/strict';
import { test } from 'node:test';
import { finalizeEvent } from 'nostr-tools/pure';
import { privateKeyToAccount } from 'viem/accounts';
import { addressOf, identityFrom, newIdentity, parsePubkey, parseSecret } from '../src/core/identity.ts';
import { movesFor, reduce } from '../src/core/lifecycle.ts';
import { jobTemplate, KIND, parseJob, profileTemplate, threadTemplate, type Event, type Job, type JobDraft } from '../src/core/protocol.ts';
import { pulse } from '../src/core/pulse.ts';
import { screen } from '../src/core/safety.ts';
import { creditBalance, evidenceFrom, TrustGraph } from '../src/core/trust.ts';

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
  assert.deepEqual(pick(reduce(job, all.slice(0, 2), T0 + 30 * DAY)), ['closed', 0, 'missed']);
  assert.deepEqual(pick(reduce(job, all, T0 + 30 * DAY)), ['closed', 10_000, 'silence']);
  const no = say(client, job, KIND.PROPOSAL, 200, share(30), { prev: delivery });
  assert.deepEqual(pick(reduce(job, [...all, no], T0 + 30 * DAY)), ['closed', 3_000, 'silence']);
  const counter = say(worker, job, KIND.PROPOSAL, 300, share(80), { prev: no });
  assert.deepEqual(pick(reduce(job, [...all, no, counter], T0 + 30 * DAY)), ['closed', 8_000, 'silence']);
  assert.ok(hire);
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

test('passing a job on keeps price and deadline and changes the worker', () => {
  const job = post();
  const o1 = say(worker, job, KIND.OFFER, 10, [['price', '3', 'credit']]);
  const hire = say(client, job, KIND.HIRE, 20, [], { offer: o1 });
  const o2 = say(other, job, KIND.OFFER, 30, [['price', '9', 'credit']]);
  const pass = say(worker, job, KIND.PASS, 40, [], { prev: hire, offer: o2 });
  const s = reduce(job, [o1, hire, o2, pass], T0 + 50);
  assert.deepEqual([s.worker, s.price, s.passedBy, s.deadline], [other.pubkey, 3, [worker.pubkey], T0 + 20 + job.within]);
  const fixed = post({ passable: false });
  const f1 = say(worker, fixed, KIND.OFFER, 10);
  const fh = say(client, fixed, KIND.HIRE, 20, [], { offer: f1 });
  const f2 = say(other, fixed, KIND.OFFER, 30);
  assert.equal(reduce(fixed, [f1, fh, f2, say(worker, fixed, KIND.PASS, 40, [], { prev: fh, offer: f2 })], T0 + 50).worker, worker.pubkey);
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
  assert.deepEqual(now, { known: 1, active: 2, returned: null, asked: 1, jobs: 2, answered: 1, firstOffer: 600, finished: 1, topClient: 1 });
  const later = post();
  const back = finalizeEvent(jobTemplate({ title: 'Again', description: 'One more page', price: 1 }, T0 + 8 * DAY), client.secret);
  assert.equal(pulse([...all, later.event, back], T0 + 8 * DAY + 60).returned, 0.5); // the client came back, the worker did not
});
