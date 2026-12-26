// Does the arithmetic hold? Four questions, answered with the same code the network runs on.
//   node sim/run.ts            prints tables and writes sim/results.json
import { writeFileSync } from 'node:fs';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { TrustGraph } from '../src/core/trust.ts';
import { gangOnTour } from './view.ts';

let seed = 42;
const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
const pick = <T>(xs: T[]) => xs[Math.floor(rnd() * xs.length)]!;
const r = (x: number, d = 4) => Number(x.toFixed(d));
const out: Record<string, unknown[]> = {};

// 1 ─ Can a jury be bought? An attacker owns a share q of all stake and needs a majority of n seats.
const logC = (n: number, k: number) => { let s = 0; for (let i = 1; i <= k; i++) s += Math.log(n - k + i) - Math.log(i); return s; };
const captured = (n: number, q: number) => { let p = 0; for (let k = (n + 1) / 2; k <= n; k++) p += Math.exp(logC(n, k) + k * Math.log(q) + (n - k) * Math.log(1 - q)); return p; };
if (isMainThread) out.jury = [0.1, 0.2, 0.3, 0.4].map((q) => ({ attacker_stake: q, seats_3: r(captured(3, q), 7), seats_7: r(captured(7, q), 7), seats_15: r(captured(15, q), 7), seats_31: r(captured(31, q), 7) }));

// 2 ─ Does "pick one of the two numbers" make people reasonable? Each juror sees the fair share with an
// error; the client names a number expecting the worker's best answer; the majority picks the closer one.
const cdf = (x: number) => { const t = 1 / (1 + 0.2316419 * Math.abs(x)); const d = 0.3989423 * Math.exp(-x * x / 2) * t * (0.3193815 + t * (-0.3565638 + t * (1.781478 + t * (-1.821256 + t * 1.330274)))); return x > 0 ? 1 - d : d; };
const fair = 60, noise = 15;
const workerWins = (a: number, b: number, n: number) => { const p = 1 - cdf(((a + b) / 2 - fair) / noise); return captured(n, Math.min(1 - 1e-12, Math.max(1e-12, p))); };
const best = (n: number) => {
  const reply = (a: number) => { let top = -1, at = 100; for (let b = a + 1; b <= 100; b++) { const w = workerWins(a, b, n); const v = w * b + (1 - w) * a; if (v > top) { top = v; at = b; } } return { b: at, value: top }; };
  let low = Infinity, choice = { a: 0, b: 100 };
  for (let a = 0; a < 100; a++) { const x = reply(a); if (x.value < low) { low = x.value; choice = { a, b: x.b }; } }
  return { ...choice, expected: low };
};
if (isMainThread) out.offers = [1, 3, 7, 15, 31].map((n) => { const e = best(n); return { seats: n, client_says: e.a, worker_says: e.b, gap: e.b - e.a, worker_expects: r(e.expected, 1), extreme_claims_would_give: r(workerWins(0, 100, n) * 100, 1) }; });

// 3 ─ A gang invents reviews. How much would a careful person entrust to it, by average rating and by flow?
if (isMainThread) out.gang = [0, 10, 100, 1_000].map((fakes) => {
  const honest = Array.from({ length: 60 }, (_, i) => `h${i}`);
  const g = new TrustGraph({ at: 0 });
  const stars = new Map<string, number[]>();
  const review = (from: string, to: string, value: number, share: number) => { g.add({ from, to, good: value * share, bad: value * (1 - share), at: 0 }); stars.set(to, [...(stars.get(to) ?? []), share]); };
  for (let i = 0; i < 400; i++) { const [a, b] = [pick(honest), pick(honest)]; if (a !== b) review(a, b, 1 + 3 * rnd(), rnd() < 0.93 ? 1 : 0.4); }
  review('h1', 'crook', 2, 1); // two credits of real work, the entrance fee
  for (let i = 0; i < 4; i++) review(pick(honest), 'crook', 3, 0); // then four real people were cheated
  for (let i = 0; i < fakes; i++) review(`fake${i}`, 'crook', 1_000, 1);
  const mean = (x: string) => { const s = stars.get(x) ?? []; return s.reduce((a, b) => a + b, 0) / s.length; };
  const ratingRank = [...honest, 'crook'].sort((a, b) => mean(b) - mean(a)).indexOf('crook') + 1;
  const viewers = honest.slice(0, 12);
  return { fake_reviewers: fakes, average_rating: r(5 * mean('crook'), 2), rank_by_rating_of_61: ratingRank, trusted_by_flow: r(viewers.reduce((s, v) => s + g.assess(v, 'crook').limit, 0) / viewers.length, 2), typical_honest: r(viewers.reduce((s, v) => s + honest.slice(12, 24).reduce((t, x) => t + g.assess(v, x).limit, 0) / 12, 0) / viewers.length, 1) };
});

// 3b ─ The same gang is cleverer: one member does 10 credits of honest work, then every face asks for as much as it is trusted with.
// The first number is what the helpers would offer in all if nobody deducted what the last face drew. It is not work anyone did.
if (isMainThread) out.faces = [1, 10, 100, 1_000].map((faces) => {
  const make = () => {
    const g = new TrustGraph({ at: 0 });
    for (let i = 0; i < 60; i++) for (let k = 1; k < 5; k++) g.add({ from: `h${i}`, to: `h${(i * 7 + k * 11) % 60}`, good: 20, bad: 0, at: 0 });
    g.add({ from: 'h3', to: 'boss', good: 10, bad: 0, at: 0 });
    for (let i = 0; i < faces; i++) g.add({ from: 'boss', to: `f${i}`, good: 1e6, bad: 0, at: 0 });
    return g;
  };
  const [naive, real] = [make(), make()];
  let [byName, byFlow] = [0, 0];
  for (let i = 0; i < faces; i++) {
    const helper = `h${i % 60}`;
    byName += naive.creditLine(helper, `f${i}`); // each name has its own account, and nothing is drawn from it
    const x = real.creditLine(helper, `f${i}`);
    real.owe(helper, `f${i}`, x, 0);
    byFlow += x;
  }
  return { faces, honest_work_done_by_gang: 10, credit_lines_of_all_names_added_up: r(byName, 0), drawn_when_every_draw_is_deducted: r(byFlow, 1) };
});

// 4 ─ Does the mutual-aid economy feed itself, or do free riders eat it? Everyone needs work done (worth 1)
// and can do work (costs 0.5). Free riders only take, and take a new name whenever nobody serves them.
// Every generation the better-off strategy grows. `openness` is the part of their time people give to strangers.
type Rule = 'serve everyone' | 'average rating' | 'trust flow';
function economy(rule: Rule, openness: number, generations = 24) {
  const N = 80, NEED = 12;
  let riders = 0.3;
  const history = [r(riders, 3)];
  let served = 0;
  for (let gen = 0; gen < generations; gen++) {
    const count = Math.round(N * riders);
    const kind = Array.from({ length: N }, (_, i) => (i < count ? 'rider' : 'honest'));
    const name = kind.map((_, i) => `${gen}-${i}-0`);
    const pay = kind.map(() => 0);
    const g = new TrustGraph({ at: 0 });
    const rated = new Map<string, number[]>();
    const spare = kind.map(() => 0); // time for strangers saved up so far
    let renamed = 0;
    // People bring some history with them; free riders bring only names.
    for (let i = count; i < N; i++) for (let k = 0; k < 3; k++) { const j = count + Math.floor(rnd() * (N - count)); if (j !== i) g.add({ from: name[i]!, to: name[j]!, good: 1.5, bad: 0, at: 0 }); }
    served = 0;
    for (let t = 0; t < N * NEED; t++) {
      const c = Math.floor(rnd() * N);
      for (let tries = 0; tries < 3; tries++) {
        const w = Math.floor(rnd() * N);
        if (w === c || kind[w] === 'rider') continue; // riders never help
        let yes = rule === 'serve everyone';
        if (rule === 'average rating') { const s = rated.get(name[c]!) ?? []; yes = s.length === 0 || s.reduce((a, b) => a + b, 0) / s.length > 0.5; }
        if (rule === 'trust flow') {
          spare[w]! += openness;
          yes = g.creditLine(name[w]!, name[c]!) >= 1;
          if (!yes && spare[w]! >= 1) { yes = true; spare[w]!--; }
        }
        if (!yes) continue;
        pay[c]! += 1; pay[w]! -= 0.5; served++;
        if (rule === 'trust flow') g.owe(name[w]!, name[c]!, 1, 0); // what was received uses up the way it came
        g.add({ from: name[c]!, to: name[w]!, good: 1, bad: 0, at: 0 }); // working earns the right to ask
        if (kind[c] === 'rider' && rule === 'average rating') rated.set(name[c]!, [...(rated.get(name[c]!) ?? []), 1, 1, 0]); // a friend's praise outweighs the complaint
        break;
      }
      if (kind[c] === 'rider' && rnd() < 0.3) name[c] = `${gen}-${c}-${++renamed}`;
    }
    const mean = (k: string) => { const xs = pay.filter((_, i) => kind[i] === k); return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0; };
    const [fr, fh] = [mean('rider') + 8, mean('honest') + 8]; // a life outside the network keeps fitness positive
    riders = Math.min(0.98, Math.max(0.01, (riders * fr) / (riders * fr + (1 - riders) * fh)));
    history.push(r(riders, 3));
  }
  return { history, served: served / (N * NEED) };
}
const show = (rule: string, runs: ReturnType<typeof economy>[]) => ({
  rule, free_riders_start: 0.3, free_riders_end: r(runs.reduce((x, e) => x + e.history.at(-1)!, 0) / runs.length, 2),
  runs_that_collapsed: `${runs.filter((e) => e.history.at(-1)! > 0.5).length}/${runs.length}`, needs_met_at_end: r(runs.reduce((x, e) => x + e.served, 0) / runs.length, 2),
});
const thrice = (rule: Rule, openness: number) => [1, 2, 3].map((k) => { seed = k * 1_000 + openness * 100; return economy(rule, openness, 18); });
if (!isMainThread) {
  parentPort!.postMessage(workerData.sight ? await gangOnTour(workerData.sight, workerData.towns) : thrice(workerData.rule, workerData.openness));
  process.exit(0);
}
const cases: [Rule, number][] = [['serve everyone', 0], ['average rating', 0], ...[0.02, 0.05, 0.08, 0.11, 0.14, 0.2].map((x): [Rule, number] => ['trust flow', x])];
const inWorker = <T,>(data: object) => new Promise<T>((done, no) => new Worker(new URL(import.meta.url), { workerData: data }).once('message', done).once('error', no));
// 3c ─ In a large network nobody sees everything. Does a gang that travels take the same amount again in every corner?
out.tour = await Promise.all([[500, 8], [24, 8], [12, 8], [30, 16]].map(([sight, towns]) => inWorker<object>({ sight, towns })));
const results: ReturnType<typeof economy>[][] = [];
const queue = cases.entries();
await Promise.all(Array.from({ length: 4 }, async () => {
  for (const [i, [rule, openness]] of queue) results[i] = await inWorker({ rule, openness });
}));
const label = ([rule, x]: [Rule, number]) => (rule === 'trust flow' ? `${rule}, ${Math.round(x * 100)}% of time for strangers` : rule);
out.economy = cases.map((c, i) => show(label(c), results[i]!));
out.economy_history = cases.map((c, i) => ({ rule: label(c), history: results[i]![0]!.history }));

for (const [k, rows] of Object.entries(out)) if (k !== 'economy_history') { console.log(`\n${k}`); console.table(rows); }
writeFileSync(new URL('results.json', import.meta.url), `${JSON.stringify(out, null, 1)}\n`);
