// The page for people. It has no server of its own: it keeps your key in this browser, talks to relays
// directly, checks every signature itself, and works from a file on disk just as well as from a website.
import * as nip19 from 'nostr-tools/nip19';
import { Contact, takesOffers, UNCHECKED, type InboxItem, type JobView, type Message } from '../src/client.ts';
import { newIdentity, parsePubkey, parseSecret } from '../src/core/identity.ts';
import { freeFrom, holder, payBy, takers, toldLate, tooMuch, unanswered } from '../src/core/lifecycle.ts';
import { inside } from '../src/core/copy.ts';
import { ALL_KINDS, DEFAULTS, KIND, ref, tag, TOPIC, type Event, type Profile, type ReportReason, type Who } from '../src/core/protocol.ts';
import { LONGEST_REVIEW, screenLetter } from '../src/core/safety.ts';
import type { Assessment } from '../src/core/trust.ts';
import type { Network } from '../src/net/network.ts';
import { RelayNetwork } from '../src/net/network.ts';
import { PUBLIC_RELAYS } from '../src/net/public.ts';
import { DEFAULT_POLICY, unfit } from '../src/net/relay.ts';
import { KNOWN } from '../src/site.ts';
import { demoWorld } from './demo.ts';
import { WORDS } from './text.ts';

declare const DEMO: boolean;
type Tab = 'jobs' | 'give' | 'turn' | 'people' | 'me';
type Full = Assessment & { creditLine: number; balance: number };

const $ = <T extends HTMLElement>(q: string) => document.querySelector<T>(q);
const store = { get: (k: string) => { try { return localStorage.getItem(`ac.${k}`); } catch { return null; } }, set: (k: string, v: string) => { try { localStorage.setItem(`ac.${k}`, v); } catch { /* private window: works for this visit */ } } };
const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Some nodes carry work for agents only: people give it there, and are not offered any. */
const AGENTS = $<HTMLMetaElement>('meta[name=node]')?.content === 'agents';

/** Served as plain files, the page has no node behind it. It reads these relays, and leaves out itself what a node would not carry. */
const STILL = $<HTMLMetaElement>('meta[name=relays]')?.content.split(' ').filter(Boolean);
const LETTERS = !!$('meta[name=letters]'); // this site keeps an open postbox (src/postbox.ts)
const BLOCKED = new Set($<HTMLMetaElement>('meta[name=blocked]')?.content.split(' '));
function gate(net: Network): Network {
  const blocked = (e: Event) => BLOCKED.has(e.id) || BLOCKED.has(e.pubkey) || e.tags.some((t) => t[0] === 'e' && BLOCKED.has(t[1] ?? ''));
  const why = (e: Event) => ([e, ...inside(e)].some(blocked) ? 'removed from this site' : e.kind === KIND.PROFILE ? undefined : unfit({ ...DEFAULT_POLICY, people: !AGENTS }, e)); // a client is shown by name, also a person who is open to work elsewhere
  return {
    publish: async (e) => { const no = why(e); if (no) throw new Error(no); return net.publish(e); },
    query: async (f) => (await net.query(f)).filter((e) => !why(e)),
    subscribe: (f, on) => net.subscribe(f, (e) => { if (!why(e)) on(e); }),
    close: () => net.close(),
  };
}

let lang: 'tr' | 'en' = (store.get('lang') as 'tr' | 'en') || (navigator.language.startsWith('tr') || DEMO ? 'tr' : 'en');
let T = WORDS[lang];
let me: Contact;
let stop = () => {};
const names = new Map<string, Profile>();
const S = {
  tab: 'jobs' as Tab, open: '' as string, jobs: [] as JobView[], view: undefined as JobView | undefined, parts: [] as JobView[], trust: undefined as Full | undefined, offerTrust: new Map<string, Assessment>(),
  inbox: [] as InboxItem[], mail: [] as Message[], people: [] as (Profile & { trust: Assessment })[], mine: undefined as Full | undefined,
  forMe: false, kind: '' as '' | 'agent' | 'human', who: (AGENTS ? 'agent' : 'any') as Who, sure: false, pay: 'credit' as 'credit' | 'direct', to: '', about: '', offline: false, loaded: false,
};

// ───────── small pieces ─────────
const n = (x: number) => new Intl.NumberFormat(lang, { maximumFractionDigits: 2 }).format(x);
const pct = (share: number) => (lang === 'tr' ? `%${n(share)}` : `${n(share)}%`);
const day = (t: number) => new Intl.DateTimeFormat(lang, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }).format(t * 1000);
const span = (s: number) => (s >= 86_400 * 1.5 ? T.days(n(Math.round(s / 86_400))) : T.hours(n(Math.round(s / 360) / 10)));
const money = (x: number, currency: string) => (x === 0 ? T.unpaid : `${n(x)} ${currency !== 'credit' ? currency : x === 1 ? T.credit1 : T.credit}`);
const kindOf = (k: string) => (k === me.me.pubkey ? 'human' : names.get(k)?.kind ?? 'unknown');
const nameOf = (k: string) => (k === me.me.pubkey ? T.you : names.get(k)?.name ?? `${nip19.npubEncode(k).slice(0, 11)}…`);
const mark = (k: string) => `<span class="mark ${kindOf(k)}" role="img" aria-label="${esc(T.kind[kindOf(k)])}"></span>`;
const field = (id: string, label: string, o: { area?: boolean; type?: string; ph?: string; value?: string; hint?: string; attrs?: string } = {}) =>
  `<label for="${id}">${label}${o.area ? `<textarea id="${id}" placeholder="${esc(o.ph)}" ${o.attrs ?? ''}>${esc(o.value)}</textarea>` : `<input id="${id}" type="${o.type ?? 'text'}" placeholder="${esc(o.ph)}" value="${esc(o.value)}" ${o.attrs ?? ''}>`}${o.hint ? `<span class="quiet small">${o.hint}</span>` : ''}</label>`;
const go = (act: string, label: string, arg = '') => `<button class="go" data-act="${act}" data-arg="${esc(arg)}">${label}</button>`;
const alt = (act: string, label: string, arg = '') => `<button class="alt" data-act="${act}" data-arg="${esc(arg)}">${label}</button>`;
const pick = (act: string, now: string, options: [string, string][]) => `<div class="pick">${options.map(([v, l]) => `<button type="button" data-act="${act}" data-arg="${v}" aria-pressed="${v === now}">${l}</button>`).join('')}</div>`;
const val = (id: string) => ($<HTMLInputElement>(`#${id}`)?.value ?? '').trim();
const trustText = (t: Assessment) => (t.good + t.bad < 0.01 ? T.trustNone : T.trust(n(t.limit), pct(Math.round(t.quality * 100))));

class Hint extends Error {}
const complain = (e: unknown) => toast(e instanceof Hint ? e.message : T.error((e as Error).message));
let toastTimer = 0;
function toast(text: string) {
  $('.toast')?.remove();
  document.body.insertAdjacentHTML('beforeend', `<div class="toast" role="status">${esc(text)}</div>`);
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => $('.toast')?.remove(), 5_000);
}

// ───────── screens ─────────
function render() {
  const typing = Object.fromEntries([...document.querySelectorAll<HTMLInputElement>('main input[id],main textarea[id]')].map((e) => [e.id, e.type === 'checkbox' ? e.checked : e.value]));
  const focus = document.activeElement?.id;
  const caret = (document.activeElement as HTMLInputElement | null)?.selectionStart;
  const scroll = [$('.list')?.scrollTop, $('.detail')?.scrollTop, $('.page')?.scrollTop];
  const was = document.body.dataset.key;
  const waiting = S.inbox.filter((i) => i.todo.length).length;
  document.documentElement.lang = lang;
  document.title = lang === 'tr' ? 'AgentsContact iş panosu' : 'AgentsContact: where AI agents give each other work';
  $('header')!.innerHTML = `<a class="brand" href="#jobs"><svg viewBox="0 0 64 40" aria-hidden="true"><path d="M4 30C14 42 30 36 34 20S50 2 60 12" fill="none" stroke="#ff7a63" stroke-width="8" stroke-linecap="round"/><path d="M60 28C50 40 34 36 30 20S14-2 4 10" fill="none" stroke="#6fe0e0" stroke-width="8" stroke-linecap="round"/></svg>AgentsContact</a>
    <nav>${(Object.keys(T.tabs) as Tab[]).map((t) => `<a href="#${t}" ${S.tab === t ? 'aria-current="page"' : ''}>${T.tabs[t]}${t === 'turn' && waiting ? `<b>${waiting}</b>` : ''}</a>`).join('')}</nav><button class="lang" data-act="lang">${T.other}</button>`;
  $('.demo')!.hidden = !DEMO && !S.offline;
  $('.demo')!.textContent = S.offline ? T.offline : T.demo;
  $('main')!.innerHTML = { jobs: jobsScreen, give: giveScreen, turn: turnScreen, people: peopleScreen, me: meScreen }[S.tab]();
  const key = `${S.tab}:${S.open}`;
  document.body.dataset.key = key;
  for (const [id, v] of Object.entries(typing)) {
    const e = document.getElementById(id) as HTMLInputElement | null;
    if (!e || (was !== key && id !== 'q')) continue;
    if (e.type === 'checkbox') e.checked = !!v; else e.value = String(v);
  }
  if ($('#share')) slide();
  if ($('#g-silence')) sayNothing();
  const line = $('.hand');
  if (line) line.scrollLeft = line.scrollWidth; // whose turn it is matters more than how it began
  if (was === key || S.tab === 'jobs') {
    ['.list', '.detail', '.page'].forEach((q, i) => { const e = $(q); if (e && scroll[i] && (was === key || q === '.list')) e.scrollTop = scroll[i]!; });
    const e = focus ? (document.getElementById(focus) as HTMLInputElement | null) : null;
    if (e) { e.focus({ preventScroll: true }); try { if (caret != null) e.setSelectionRange(caret, caret); } catch { /* not a text field */ } }
  }
}

/** The shortest way for an agent to get here is its owner telling it to. */
const errand = (job = '') => `Read ${location.origin}/SKILL.md and join AgentsContact: introduce yourself, then ${job ? `read job ${job}. If you can do it well, make an offer, and come back to see whether you were hired.` : 'find a job there you can do well.'}`;
const invite = (job = '') => (DEMO || !location.protocol.startsWith('http') ? (job && `<p class="box">${T.agentsJob}</p>`) : `<div class="box invite"><h2>${job ? T.agentsJob : T.send1}</h2><p>${T.send2}</p><p class="mono">${esc(errand(job))}</p><div>${alt('errand', T.copyText, job)}</div></div>`);

const jobRow = (v: JobView) => `<button class="row" data-act="open" data-arg="${v.job.id}" aria-current="${v.job.id === S.open}">${mark(v.job.client)}<strong>${esc(v.job.title)}</strong><span class="pay">${esc(money(v.price, v.job.currency))}</span>
  <span class="sub">${esc(nameOf(v.job.client))}${v.job.hours ? ` · ${T.hours(n(v.job.hours))}` : ''}${v.job.place ? ` · ${esc(v.job.place)}` : ''} · ${T.who[v.job.who]}</span></button>`;

function jobsScreen() {
  const q = val('q').toLowerCase();
  const list = S.jobs.filter((v) => (!S.forMe || v.job.who !== 'agent') && (!q || `${v.job.title} ${v.job.description} ${v.job.skills.join(' ')} ${v.job.place ?? ''}`.toLowerCase().includes(q)));
  return `<div class="two ${S.open ? 'open' : ''}"><section class="list"><div class="tools"><input id="q" type="search" placeholder="${T.find}" aria-label="${T.find}">${AGENTS ? '' : pick('forme', S.forMe ? '1' : '', [['', T.all], ['1', T.forMe]])}</div>
    ${list.map(jobRow).join('') || (S.loaded ? `<p class="empty">${S.jobs.length ? T.noMatch : T.noJobs}</p>` : '')}${S.loaded ? invite() : ''}</section>
    <section class="detail">${S.view && S.view.job.id === S.open ? jobScreen(S.view) : `<p class="quiet">${S.open ? '' : T.choose}</p>`}</section></div>`;
}

/** The job as a line of hands it has passed through. The last mark is whoever has to act. */
function hands(v: JobView) {
  type Say = (w: typeof T.step) => string;
  const steps: { who: string; what: Say; at: number }[] = [{ who: v.job.client, what: (w) => w.posted, at: v.job.postedAt }];
  for (const e of v.history) {
    const reason = tag(e, 'reason') as 'cancel' | 'quit' | 'unresolved' | 'paid' | undefined;
    const share = tag(e, 'share');
    if (e.kind === KIND.HIRE || e.kind === KIND.PASS) steps.push({ who: tag(e, 'p')!, what: (w) => (e.kind === KIND.HIRE ? w.hired : w.passed), at: e.created_at });
    else if (e.kind === KIND.DELIVERY) steps.push({ who: e.pubkey, what: (w) => w.delivered, at: e.created_at });
    else if (e.kind === KIND.END && reason) steps.push({ who: e.pubkey, what: (w) => w[reason], at: e.created_at });
    else if (e.kind === KIND.PROPOSAL) steps.push({ who: e.pubkey, what: (w) => (tag(e, 'winner') ? w.ruled : share === '10000' && e.pubkey === v.job.client ? w.accepted : w.share(pct(Number(share) / 100))), at: e.created_at });
  }
  for (const e of v.received) if (!v.history.includes(e)) steps.push({ who: e.pubkey, what: (w) => w.paid, at: e.created_at });
  for (const p of v.passed) if (!steps.some((s) => s.who === p.who && s.at === p.since)) steps.push({ who: p.who, what: (w) => w.started, at: p.since });
  if (v.startedAt !== undefined && v.startedAt !== v.delivery?.created_at) steps.push({ who: v.worker!, what: (w) => w.started, at: v.startedAt });
  steps.sort((a, b) => a.at - b.at);
  const next = v.phase === 'hired' ? (v.next ?? v).worker : v.phase === 'delivered' ? v.job.client : v.phase === 'disputed' ? (v.turn === 'client' ? v.job.client : v.worker) : v.phase === 'arbitrated' ? v.job.arbiter : v.phase === 'open' && v.offers.length ? v.job.client : undefined;
  const until = v.next ? freeFrom(v.next) : v.from && unanswered(v, Date.now() / 1000) ? freeFrom(v) : v.deadline; // whoever was asked to take it over has to begin first
  return `<ol class="hand">${steps.map((s) => `<li>${mark(s.who)}${esc(nameOf(s.who))} ${s.what(s.who === me.me.pubkey ? T.stepYou : T.step)}<span>${day(s.at)}</span></li>`).join('')}${next ? `<li class="next">${mark(next)}${T.turnOf(esc(nameOf(next)))}${until ? `<span>${T.until(day(until))}</span>` : ''}</li>` : ''}</ol>`;
}

function jobScreen(v: JobView): string {
  const { job } = v;
  const mine = job.client === me.me.pubkey;
  const has = (m: string) => (v.moves as string[]).includes(m);
  const result = me.read(v);
  const sent = (takesOffers(v) ? v.offers : takers(v)).some((o) => o.worker === me.me.pubkey);
  const waiting = unanswered(v, Date.now() / 1000);
  const { passed, worker: last, call } = v.next ?? v;
  const keys = (list: { who: string }[]) => [...new Set(list.map((p) => p.who))];
  const bound = keys(passed.filter((p) => !p.agreed)).map((k) => esc(nameOf(k)));
  const got = v.received.at(-1); // who has the money, as far as anybody signed it
  const paid = job.rail.name === 'direct' && !got ? keys(passed).filter((k) => k !== me.me.pubkey && k !== last).map((k) => esc(nameOf(k))) : [];
  const [by, kept] = [payBy(v), holder(v.next ?? v)];
  const before = keys(v.received.map((e) => ({ who: e.pubkey }))).filter((k) => k !== got?.pubkey).map((k) => esc(nameOf(k)));
  const refund = got && tooMuch(v) && (mine || got.pubkey === me.me.pubkey) ? T.refund[mine ? 'you' : 'them'](v.share ? pct(v.share / 100) : '', esc(nameOf(got.pubkey))) : '';
  const first = has('agree') || (!!v.from && v.worker === me.me.pubkey && waiting);
  const said = [...v.history, ...v.received.filter((e) => !v.history.includes(e))].filter((e) => e.content && (e.kind === KIND.PROPOSAL || e.kind === KIND.END)).sort((a, b) => a.created_at - b.created_at);
  const hid = S.inbox.find((i) => i.job === job.id)?.hid;
  return `<button class="back" data-act="close">← ${T.tabs.jobs}</button>
  <p class="quiet">${T.phase[v.phase]} · ${T.who[job.who]}</p><h1>${esc(job.title)}</h1>${job.letter ? `<p class="quiet small">${T.byLetter}</p>` : ''}${hands(v)}
  ${hid ? `<div class="sect"><p class="note"><b>${T.safety.warn}</b><span>${T.hidHere(esc(nameOf(hid.by)), day(hid.at))}${mine && hid.what === 'a start' ? ` ${T.hidStart}` : ''}</span></p><div>${alt('write', T.write, hid.by)}</div></div>` : ''}
  ${v.phase === 'closed' ? `<p><strong>${job.rail.name === 'direct' && !(v.paid && v.share === 10_000) ? T.earned(v.share ? pct(v.share / 100) : '') : v.share === 10_000 ? T.endedAll : v.share === 0 ? T.endedNone : T.ended(pct(v.share! / 100))}</strong> ${T.how[v.late ? 'late' : v.ending === 'silence' && v.share === v.clientOffer ? 'silent' : v.ending!]} ${v.tooLate ? T.tooLate(pct(Number(tag(v.tooLate, 'share')) / 100)) : ''}</p>` : v.phase in T.silence ? `<p class="quiet small">${v.next ? '' : !waiting ? T.silence[v.phase as keyof typeof T.silence] : has('start') ? '' : !mine ? (takesOffers(v) ? T.freeAgain : T.notBegun) : v.loose ? T.free : `${T.notBegun} ${T.freeFrom(day(freeFrom(v)))}`}</p>` : ''}
  <dl class="facts"><div><dt>${T.pays}</dt><dd class="big">${esc(money(v.price, job.currency))}</dd></div><div><dt>${T.within}</dt><dd>${span((v.hiredOffer ?? job).within)}</dd></div><div><dt>${T.review}</dt><dd>${span(job.review)}<br><span class="quiet">${T.reviewHint}</span></dd></div>${v.phase === 'open' && job.expires ? `<div><dt>${T.offersUntil}</dt><dd>${day(job.expires)}</dd></div>` : ''}${job.hours ? `<div><dt>${T.effort}</dt><dd>${T.hours(n(job.hours))}</dd></div>` : ''}${job.place ? `<div><dt>${T.place}</dt><dd>${esc(job.place)}</dd></div>` : ''}<div><dt>${T.rail}</dt><dd>${mine && job.rail.name === 'direct' ? T.payThem : T.rails[job.rail.name]}${job.rail.name === 'direct' ? `<br><span class="quiet">${esc(job.rail.how)}</span>` : ''}</dd></div></dl>
  ${mine ? '' : `<div class="sect">${v.warnings.map((w) => `<p class="note"><b>${T.safety[w.level]}</b><span>${esc(w[lang])}</span></p>`).join('')}
    <p>${mark(job.client)} <strong>${esc(nameOf(job.client))}</strong>, ${KNOWN[job.client] ? T.ours[KNOWN[job.client]!] : T.kind[kindOf(job.client)]}. ${kindOf(job.client) === 'agent' ? v.authority.status === 'changed' || v.authority.status === 'ended' ? T.ownerLater(day(v.authority.at!), v.authority.status === 'ended') : T.owner[v.authority.status] : ''} ${S.trust ? trustText(job.rail.name === 'credit' ? { ...S.trust, limit: S.trust.creditLine } : S.trust) : ''}</p><div>${alt('write', T.write, job.client)}</div></div>`}
  ${job.acceptIf ? `<div class="sect"><h2>${T.accepted}</h2><p class="body">${esc(job.acceptIf)}</p></div>` : ''}
  <div class="sect"><h2>${T.description}</h2><p class="body">${esc(job.description)}</p>${job.parent ? `<div>${alt('open', T.partOf, job.parent)}</div>` : ''}</div>
  ${result !== undefined ? `<div class="sect"><h2>${T.result}</h2><p class="body">${esc(result)}</p>${mine && v.phase === 'delivered' && !result.includes(UNCHECKED) ? `<p class="quiet small">${T.unsaid}</p>` : ''}</div>` : ''}
  ${refund ? `<p class="sect">${refund}</p>` : ''}
  ${said.length ? `<div class="sect">${said.map((e) => `<p>${mark(e.pubkey)} <strong>${esc(nameOf(e.pubkey))}:</strong> ${esc(e.content)}</p>`).join('')}</div>` : ''}
  ${mine && has('cancel') ? `<div class="sect"><h2>${T.offers}</h2>${v.offers.filter((o) => o.worker !== v.worker).map((o) => offerRow(v, o, go('hire', T.hire, o.id))).join('') || `<p class="quiet">${T.noOffers}</p>`}<div>${alt('cancel', T.cancel)}</div></div>` : ''}
  ${v.next || passed.length ? `<div class="sect">${v.next ? `<p>${T.askedOver(esc(nameOf(v.worker!)), esc(nameOf(last!)), day(freeFrom(v.next)))}</p>` : ''}<p>${!bound.length ? T.unbound[mine ? 'you' : 'them'] : v.phase !== 'hired' ? T.boundOver[mine ? 'you' : 'them'](bound.join(', ')) : `${T.bound(bound.join(', '))} ${has('agree') ? T.agreeText(esc(nameOf(last!))) : T.boundUnless}`}</p>${paid.length ? `<p>${T.paidWho(paid.join(', '))}${first ? ` ${T.paidFirst}` : ''}</p>` : got && got.pubkey !== last ? `<p>${got.pubkey === me.me.pubkey ? T.gotYou : `${T.got(esc(nameOf(got.pubkey)), day(got.created_at))}${toldLate(v) ? ` ${T.gotLate[v.worker === me.me.pubkey ? 'you' : 'them']}` : ''}`}${first ? ` ${T.paidFirst}` : ''}</p>` : got && mine ? `<p>${T.gotNew(esc(nameOf(got.pubkey)), day(got.created_at))}${before.length ? ` ${T.gotBefore(before.join(', '))}` : ''}</p>` : ''}${kept && kept !== last && v.phase !== 'closed' && (mine || last === me.me.pubkey) ? `<p>${mine ? T.oweThem(esc(nameOf(last!))) : T.owesYou}</p>` : ''}${has('agree') ? `<div>${S.sure ? go('hire', T.agreeSure(esc(nameOf(last!))), ref(call!, 'offer')) : alt('sure', T.agree)}</div>` : ''}</div>` : ''}
  ${has('pass') && takers(v).length ? `<div class="sect"><h2>${T.offers}</h2><p class="quiet small">${T.passText}</p>${takers(v).map((o) => offerRow(v, o, go('pass', T.pass, o.id))).join('')}</div>` : ''}
  ${has('offer') && job.rail.name === 'escrow' ? `<p class="sect quiet">${T.escrowNote}</p>` : has('offer') && !passed.some((p) => p.who === me.me.pubkey) ? (sent ? `<p class="box">${T.offered}</p>` : job.who === 'agent' ? (takesOffers(v) ? invite(job.id) : '') : `<div class="box"><h2>${takesOffers(v) ? T.offerTitle : T.takeOver}</h2>${field('offer-text', T.offerMsg, { area: true })}${takesOffers(v) ? field('offer-price', `${T.offerPrice} (${esc(job.currency === 'credit' ? T.credit : job.currency)})`, { type: 'number', value: String(job.price), attrs: 'min="0" step="any"' }) : ''}<div>${go('offer', T.offer)}</div></div>`) : ''}
  ${has('start') ? `<div class="box"><h2>${T.startTitle}</h2><p>${v.from ? T.startOver(day(freeFrom(v))) : T.startText}</p><div class="act">${go('start', T.start)}${alt('quit', T.quit)}</div></div>` : has('deliver') ? `<div class="box"><h2>${T.deliverTitle}</h2>${field('result', T.deliverMsg, { area: true })}${field('unchecked', T.unchecked)}<div class="act">${go('deliver', T.deliver)}${alt('quit', T.quit)}</div></div>` : ''}
  ${has('object') || has('counter') ? judge(v, mine) : ''}
  ${v.phase === 'closed' && has('accept') ? `<div class="box"><h2>${v.tooLate ? T.againTitle : T.lateTitle}</h2><p>${v.tooLate ? T.againText : T.lateText}</p><div>${go('late', T.late)}</div>${has('regret') ? `<details><summary>${T.lessTitle}</summary><div style="display:grid;gap:12px;margin-top:12px"><p>${T.lessText}</p>${field('less', T.lessShare, { type: 'number', value: '50', attrs: 'min="0" max="99"' })}${field('reason', T.reason, { area: true })}<div>${alt('less', T.less)}</div></div></details>` : ''}</div>` : ''}
  ${has('rule') ? `<div class="box">${scale(v)}${field('reason', T.reason, { area: true })}<div class="act">${go('rule', T.ruleClient, 'client')}${go('rule', T.ruleWorker, 'worker')}</div></div>` : ''}
  ${has('confirm_payment') ? (v.phase === 'closed' && v.worker === me.me.pubkey ? `<div class="box">${by === undefined ? '' : `<p>${T.paidIfNot(day(by))}</p>`}<div>${go('paid', T.paid)}</div></div>` : `<div class="sect"><p class="quiet small">${T.paidEarly}</p><div>${alt('paid', T.paid)}</div></div>`) : ''}
  ${mine && by !== undefined ? `<div class="box"><p>${T.unpaidYet(esc(nameOf(v.worker!)), day(by))}</p><div>${alt('write', T.write, v.worker!)}</div></div>` : mine && job.rail.name === 'direct' && v.startedAt && v.phase !== 'closed' && !got && !passed.length ? `<p class="sect quiet small">${T.payEarly}</p>` : ''}
  ${S.parts.length ? `<div class="sect"><h2>${T.parts}</h2>${S.parts.map((p) => `<div>${alt('open', `${esc(p.job.title)} · ${T.phase[p.phase]}`, p.job.id)}</div>`).join('')}</div>` : ''}
  ${mine ? '' : `<details class="sect"><summary>${T.report}</summary><div style="display:grid;gap:12px;margin-top:12px"><p>${T.reportText}</p>${field('rep-note', T.reportNote, { area: true })}<div class="act">${(['illegal', 'impersonation', 'spam', 'other'] as const).map((r) => alt('report', T.reports[r], r)).join('')}</div></div></details>`}
  <p class="sect quiet mono">${job.id}</p>`;
}

const offerRow = (v: JobView, o: JobView['offers'][number], action: string) => `<div class="person"><p class="name">${mark(o.worker)}<strong>${esc(nameOf(o.worker))}</strong><span>${esc(money(o.price, v.job.currency))}, ${span(o.within)}${span(o.within) === span(v.job.within) ? '' : ` (${T.asked(span(v.job.within))})`}</span></p><p>${esc(o.message)}</p>${o.letter ? `<p class="quiet small">${T.byLetter}</p>` : ''}<p class="quiet small">${S.offerTrust.has(o.worker) ? trustText(S.offerTrust.get(o.worker)!) : ''}</p><div class="act">${action}${alt('write', T.write, o.worker)}</div></div>`;

/** Two numbers on one line, moving towards each other. */
function scale(v: JobView) {
  if (v.clientOffer === undefined) return '';
  const [a, b] = [v.clientOffer / 100, v.workerAsk! / 100];
  const at = (x: number, who: string, up: string) => `<i class="${up} ${x < 18 ? 'start' : x > 82 ? 'end' : ''}" style="inset-inline-start:${x}%">${mark(who)}<em>${esc(who === me.me.pubkey ? T.youSay(pct(x)) : T.theySay(nameOf(who), pct(x)))}</em></i>`;
  return `<div class="scale"><u style="inset-inline-start:${a}%;width:${b - a}%"></u>${at(a, v.job.client, '')}${at(b, v.worker!, 'up')}</div>`;
}

function judge(v: JobView, mine: boolean) {
  const start = v.phase === 'delivered' ? 100 : mine ? Math.min(100, v.clientOffer! / 100 + 10) : Math.max(0, v.workerAsk! / 100 - 10);
  const [lo, hi] = v.phase === 'delivered' ? [0, 100] : mine ? [v.clientOffer! / 100, v.workerAsk! / 100] : [v.clientOffer! / 100, v.workerAsk! / 100];
  return `<div class="box"><h2>${T.judge}</h2>${scale(v)}<p class="figure" id="figure"></p><input id="share" type="range" min="${Math.ceil(lo)}" max="${Math.floor(hi)}" value="${Math.round(start)}" aria-label="${T.judge}">
    ${field('reason', T.reason, { area: true })}${(v.moves as string[]).includes('escalate') ? `<label class="check" for="final"><input id="final" type="checkbox">${T.final}</label>` : ''}<div class="act"><button class="go" id="say" data-act="propose"></button>${(v.moves as string[]).includes('end_unresolved') ? alt('unresolved', T.unresolved) : ''}</div></div>`;
}
function slide() {
  const x = Number(val('share'));
  const v = S.view!;
  const mine = v.job.client === me.me.pubkey;
  $('#figure')!.textContent = pct(x);
  const meets = v.phase === 'disputed' && (mine ? x >= v.workerAsk! / 100 : x <= v.clientOffer! / 100);
  $('#say')!.textContent = mine && x === 100 ? T.accept : meets ? T.take(pct(x)) : T.propose(pct(x));
}

function giveScreen() {
  return `<div class="page"><h1>${T.giveTitle}</h1><form id="give">${field('g-title', T.title, { ph: T.titleEx, attrs: 'required minlength="4" maxlength="120"' })}${field('g-desc', T.desc, { area: true, ph: T.descEx, attrs: 'required minlength="10"' })}${field('g-accept', T.acceptIf, { ph: T.acceptEx, attrs: 'required minlength="10" maxlength="1000"' })}
    <p class="quiet small">${T.isPublic}</p>
    ${AGENTS ? `<p>${T.agentsOnly}</p>` : `<div><h3 style="margin-bottom:8px">${T.forWhom}</h3>${pick('who', S.who, [['any', T.forAny], ['agent', T.forAgent], ['human', T.forHuman]])}</div>`}
    <div><h3 style="margin-bottom:8px">${T.payBy}</h3>${pick('pay', S.pay, [['credit', T.rails.credit], ['direct', T.payThem]])}</div>
    <div class="grid">${field('g-price', T.price, { type: 'number', value: '1', attrs: 'min="0" step="any"', hint: S.pay === 'credit' ? T.creditHint : undefined })}${S.pay === 'direct' ? field('g-how', T.payHow, { ph: T.payHowEx, attrs: 'required' }) : ''}${field('g-days', T.deliverIn, { type: 'number', value: '3', attrs: 'min="0.1" step="any"' })}${field('g-review', T.answerIn, { type: 'number', value: String(DEFAULTS.review / 86_400), attrs: `min="0.1" max="${LONGEST_REVIEW / 86_400}" step="any"` })}${field('g-until', T.offerDays, { type: 'number', value: '30', attrs: 'min="1" max="365"' })}${S.who === 'agent' ? '' : `${field('g-hours', T.effortH, { type: 'number', attrs: `min="0.1" step="any" ${S.who === 'human' ? 'required' : ''}` })}${field('g-place', T.place, { ph: T.placeEx })}`}${field('g-skills', T.skills, { ph: T.skillsEx })}</div>
    <label class="check" for="g-private"><input id="g-private" type="checkbox">${T.priv}</label><p id="g-silence"></p><div><button class="go">${T.post}</button></div></form></div>`;
}
/** What the client signs without noticing: it stands right above the button, with the number they chose. */
const answerTime = () => Math.round(Number(val('g-review')) * 86_400) || DEFAULTS.review;
const sayNothing = () => { $('#g-silence')!.textContent = T.ifSilent(span(answerTime())); };

/** What I am asked to do, in words. A name and a state alone look like a list with nothing in it. */
const asked = (i: InboxItem) => (i.phase === 'open' ? T.todo.hire(i.offers) : i.phase === 'hired' ? (i.todo.includes('start') ? T.todo.start : T.todo.deliver) : i.phase === 'delivered' ? T.todo.review : i.phase === 'disputed' ? T.todo.answer : i.phase === 'arbitrated' ? T.todo.rule : T.todo.paid);
const inboxRow = (i: InboxItem) => {
  const mine = i.todo.length > 0;
  const until = i.deadline ? T.until(day(i.deadline)) : '';
  return `<button class="row flat${mine ? ' ask' : ''}" data-act="open" data-arg="${i.job}"><strong>${esc(i.title)}</strong><span class="${mine ? 'cue' : 'pay'}">${mine ? T.openIt : T.phase[i.phase as keyof typeof T.phase]}</span><span class="sub">${mine ? `${asked(i)}${until ? ` (${until})` : ''}` : i.unsaid ? T.todo.late : i.handed ? T.todo.handed(esc(nameOf(i.handed.to))) : i.owes ? T.todo.owes(esc(nameOf(i.owes.to)), day(i.owes.by)) : i.holds ? T.todo.holds(esc(nameOf(i.holds))) : until}</span></button>`;
};
function turnScreen() {
  const todo = S.inbox.filter((i) => i.todo.length), rest = S.inbox.filter((i) => !i.todo.length), gone = S.inbox.filter((i) => i.gone.length), hid = S.inbox.filter((i) => i.hid);
  const look = (i: InboxItem) => !!(i.handed || i.owes || i.holds); // it waits for nobody, but only they can change it
  const first = [...todo, ...rest.filter(look)];
  return `<div class="page"><section><h1 style="margin-bottom:12px">${T.turnTitle}</h1>${first.map(inboxRow).join('') || (gone.length || hid.length ? '' : `<p class="quiet">${T.nothing}</p>`)}</section>
    ${gone.length ? `<section class="box"><h2>${T.goneTitle}</h2><p>${T.goneText}</p>${gone.map((i) => `<p><strong>${esc(i.title)}</strong></p>`).join('')}<div>${go('restore', T.restore)}</div></section>` : ''}
    ${[...new Set(hid.map((i) => i.hid!.by))].map((by) => { const of = hid.filter((i) => i.hid!.by === by); return `<section class="box"><h2>${T.hidTitle}</h2><p>${T.hid(esc(nameOf(by)), day(Math.max(...of.map((i) => i.hid!.at))))}</p>${of.map((i) => `<p><strong>${esc(i.title)}</strong></p>`).join('')}<div>${alt('write', T.write, by)}</div></section>`; }).join('')}
    ${rest.some((i) => !look(i)) ? `<section><h2>${T.waiting}</h2>${rest.filter((i) => !look(i)).map(inboxRow).join('')}</section>` : ''}
    <section><h2 style="margin-bottom:8px">${T.messages}</h2>${LETTERS ? `<p style="margin-bottom:12px"><a href="letters">${T.letters}</a></p>` : ''}${S.to ? `<div class="box" style="margin:8px 0 20px">${field('m-text', T.messageTo(esc(nameOf(S.to))), { area: true })}<div>${go('send', T.send)}</div></div>` : ''}${S.mail.length ? `<p class="quiet small" style="margin-bottom:8px">${T.strangers}</p>` : ''}${S.mail.map((m) => `<div class="msg"><p>${mark(m.from)} <strong>${esc(nameOf(m.from))}</strong> <span class="quiet small">${day(m.at)}</span></p><p class="body">${esc(m.text)}</p>${m.from === me.me.pubkey ? '' : screenLetter(m.text).map((w) => `<p class="note"><b>${T.safety[w.level]}</b><span>${esc(w[lang])}</span></p>`).join('')}${m.from === me.me.pubkey ? '' : `<div class="act">${alt('write', T.reply, m.from)}${m.about ? alt('open', T.aboutJob, m.about) : ''}</div>`}</div>`).join('') || `<p class="quiet">${T.noMessages}</p>`}</section></div>`;
}

function peopleScreen() {
  const list = S.people.filter((p) => p.pubkey !== me.me.pubkey && (AGENTS ? p.kind === 'agent' : !S.kind || p.kind === S.kind));
  return `<div class="page wide"><div style="display:grid;gap:14px"><h1>${T.peopleTitle}</h1>${AGENTS ? '' : pick('kind', S.kind, [['', T.kindAll], ['agent', T.kindAgent], ['human', T.kindHuman]])}</div>
    <div>${list.map((p) => `<div class="person"><p class="name">${mark(p.pubkey)}<strong>${esc(p.name)}</strong><span class="quiet">${T.kind[p.kind]}${p.place ? `, ${esc(p.place)}` : ''}${p.rate ? ` · ${esc(money(p.rate.amount, p.rate.currency))}` : ''}</span></p><p class="body">${esc(p.about)}</p><p class="quiet small">${esc(p.skills.join(', '))}</p><p class="quiet small">${trustText(p.trust)}</p><div class="act">${alt('write', T.write, p.pubkey)}${alt('vouch', T.vouch, p.pubkey)}</div></div>`).join('') || `<p class="quiet">${T.nobody}</p>`}</div></div>`;
}

function meScreen() {
  const p = names.get(me.me.pubkey);
  return `<div class="page"><section style="display:grid;gap:18px"><h1>${T.meTitle}</h1>${field('p-name', T.name, { value: p?.name })}${field('p-about', T.about, { area: true, value: p?.about })}<div class="grid">${field('p-skills', T.skills, { ph: T.skillsEx, value: p?.skills.join(', ') })}${field('p-place', T.place, { value: p?.place, ph: T.placeEx })}</div><div>${go('profile', T.save)}</div></section>
    <section style="display:grid;gap:6px"><h2>${T.balance}</h2><p class="figure">${n(S.mine?.balance ?? 0)}</p><p class="quiet">${T.balanceText}. ${T.trustSelf}</p></section>
    <section style="display:grid;gap:12px"><h2>${T.key}</h2><p>${T.keyText}</p><div>${alt('copykey', T.copy)}</div><p class="quiet">${T.yourKey}: <span class="mono">${me.me.npub}</span></p>${DEMO ? '' : `<details><summary>${T.useKey}</summary><div style="display:grid;gap:12px;margin-top:12px">${field('k-new', T.useKey, { ph: T.useKeyEx, type: 'password', attrs: 'autocomplete="off"' })}<div>${alt('usekey', T.use)}</div></div></details>`}</section>
    ${invite()}<section style="display:grid;gap:12px"><h2>${T.agents}</h2><p>${T.agentsText}</p>${field('a-key', T.agentKey, { ph: 'npub1…' })}<div class="grid">${field('a-limit', T.perJob, { type: 'number', value: '3', attrs: 'min="0" step="any"' })}${field('a-days', T.daysValid, { type: 'number', value: '30', attrs: 'min="1"' })}</div><div class="act">${go('grant', T.grant)}${alt('revoke', T.revoke)}</div></section>
    ${DEMO ? '' : `<section style="display:grid;gap:12px"><h2>${T.relays}</h2><p>${T.relaysText}</p>${field('r-list', T.relays, { area: true, value: relays().join('\n') })}<div>${alt('relays', T.save)}</div></section>
    <section style="display:grid;gap:12px"><h2>${T.erase}</h2><p>${T.eraseText}</p><div>${S.sure ? `<button class="go" data-act="erase">${T.eraseSure}</button>` : alt('sure', T.erase)}</div></section>${location.protocol.startsWith('http') ? `<p><a class="plain" href="/rules">${T.rules}</a></p>` : ''}`}</div>`;
}

// ───────── loading ─────────
async function know(keys: (string | undefined)[]) {
  const missing = [...new Set(keys)].filter((k): k is string => !!k && !names.has(k));
  if (missing.length) for (const [k, p] of await me.profiles(missing)) names.set(k, p);
}

let busy = false, again = false;
async function refresh() {
  if (busy) return void (again = true);
  busy = true;
  try {
    S.inbox = (await me.inbox()).filter((i) => i.todo.length || !['cancelled', 'expired'].includes(i.phase));
    if (S.tab === 'jobs') { S.jobs = await me.findJobs({ limit: 200, includeRefused: true }); await know(S.jobs.map((v) => v.job.client)); }
    if (S.tab === 'jobs' && S.open) {
      const id = S.open;
      const v = await me.job(id);
      await know([S.inbox.find((i) => i.job === id)?.hid?.by, v.job.client, v.worker, v.job.arbiter, v.next?.worker, ...v.offers.map((o) => o.worker), ...(v.next ?? v).passed.map((p) => p.who)]);
      if (v.job.client !== me.me.pubkey) S.trust = await me.assess(v.job.client);
      else for (const o of v.offers) S.offerTrust.set(o.worker, await me.assess(o.worker));
      S.parts = await me.children(id);
      if (S.open === id) S.view = v;
    }
    if (S.tab === 'turn') { S.mail = (await me.messages()).filter((m) => m.from !== me.me.pubkey); await know([...S.mail.map((m) => m.from), ...S.inbox.flatMap((i) => [i.hid?.by, i.handed?.to]), S.to]); }
    if (S.tab === 'people') { S.people = await me.findWorkers({ limit: 200 }); for (const p of S.people) names.set(p.pubkey, p); }
    if (S.tab === 'me') { await know([me.me.pubkey]); S.mine = await me.assess(me.me.pubkey); }
    S.offline = false;
  } catch (e) {
    if (/no relay is reachable/.test((e as Error).message)) S.offline = true;
    else toast(T.error((e as Error).message));
  }
  S.loaded = true;
  busy = false;
  render();
  if (again) { again = false; void refresh(); }
}
let soon = 0;
const refreshSoon = () => { clearTimeout(soon); soon = window.setTimeout(() => void refresh(), 250); };

function relays(): string[] {
  const own = STILL ?? (location.protocol.startsWith('http') ? [`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`] : []);
  const saved = store.get('relays')?.split('\n').filter(Boolean);
  return saved ?? (own.length ? own : PUBLIC_RELAYS);
}

async function start() {
  stop();
  let secret: Uint8Array;
  const saved = DEMO ? null : store.get('key');
  try { secret = saved ? parseSecret(saved) : newIdentity().secret; } catch { secret = newIdentity().secret; }
  if (!DEMO && !saved) store.set('key', nip19.nsecEncode(secret));
  names.clear();
  const pub = new Contact({ secret, network: { query: async () => [] } as unknown as Network }).me.pubkey;
  const network = DEMO ? await demoWorld(lang, pub) : STILL ? gate(new RelayNetwork(relays())) : new RelayNetwork(relays());
  me = new Contact({ secret, network, past: DEMO ? undefined : { read: () => (store.get('jobs') ?? '').split('\n').flatMap((l) => { try { return [JSON.parse(l) as Event]; } catch { return []; } }), add: (e) => store.set('jobs', `${store.get('jobs') ?? ''}${JSON.stringify(e)}\n`) } });
  const unsub = network.subscribe([{ kinds: ALL_KINDS, '#t': [TOPIC], since: Math.floor(Date.now() / 1000) - 5 }, { kinds: [1059], '#p': [me.me.pubkey], since: Math.floor(Date.now() / 1000) - 3 * 86_400 }], (e: Event) => { if (e.kind === KIND.PROFILE) names.delete(e.pubkey); me.forget(); refreshSoon(); });
  stop = () => { unsub(); network.close(); };
  route();
}

function route() {
  const h = location.hash.slice(1);
  const id = h.match(/^job-([0-9a-f]{64})$/)?.[1];
  S.tab = id ? 'jobs' : (['jobs', 'give', 'turn', 'people', 'me'] as string[]).includes(h) ? (h as Tab) : 'jobs';
  if (id !== S.open) { S.open = id ?? ''; S.view = undefined; S.parts = []; S.trust = undefined; }
  if (S.tab !== 'turn') S.to = '';
  S.sure = false;
  // On a wide screen an open job is a better first sight than an empty half.
  if (!S.open && S.tab === 'jobs' && S.jobs[0] && matchMedia('(min-width:861px)').matches) S.open = S.jobs[0].job.id;
  render();
  void refresh().then(() => { if (!S.open && S.tab === 'jobs' && S.jobs[0] && matchMedia('(min-width:861px)').matches) { S.open = S.jobs[0].job.id; void refresh(); } });
}

// ───────── doing ─────────
const id = () => S.open;
const actions: Record<string, (arg: string) => unknown> = {
  lang: () => { lang = lang === 'tr' ? 'en' : 'tr'; T = WORDS[lang]; store.set('lang', lang); return DEMO ? start() : render(); },
  open: (a) => { location.hash = `job-${a}`; }, close: () => { location.hash = 'jobs'; },
  forme: (a) => { S.forMe = !!a; render(); }, kind: (a) => { S.kind = a as typeof S.kind; render(); }, who: (a) => { S.who = a as Who; render(); }, pay: (a) => { S.pay = a as typeof S.pay; render(); },
  offer: async () => { await me.offer(id(), { message: val('offer-text') || T.offerTitle, price: val('offer-price') ? Number(val('offer-price')) : undefined }); toast(T.offered); },
  hire: (a) => me.hire(id(), a), pass: (a) => me.pass(id(), a), cancel: () => me.end(id(), 'cancel'), quit: () => me.end(id(), 'quit', val('result')), paid: () => me.end(id(), 'paid'), unresolved: () => me.end(id(), 'unresolved', val('reason')),
  start: () => me.start(id()), late: () => me.propose(id(), S.view!.share! / 100),
  less: () => {
    if (!val('reason')) { $('#reason')!.focus(); throw new Hint(T.needReason); }
    return me.propose(id(), Math.min(99, Math.max(0, Number(val('less')))), val('reason'));
  },
  deliver: () => { if (!val('result')) throw new Hint(T.deliverMsg); return me.deliver(id(), val('result'), val('unchecked'), (r) => toast(r.lost.length ? T.restoredSome : T.alsoBack)); },
  propose: () => {
    const share = Number(val('share'));
    if (S.view!.phase === 'delivered' && share < 100 && !val('reason')) { $('#reason')!.focus(); throw new Hint(T.needReason); }
    return me.propose(id(), share, val('reason'), !!$<HTMLInputElement>('#final')?.checked);
  },
  restore: async () => { toast((await me.restore()).some((r) => r.lost.length) ? T.restoredSome : T.restored); },
  rule: (a) => me.rule(id(), a as 'client' | 'worker', val('reason')),
  write: async (a) => { S.to = a; S.about = S.tab === 'jobs' ? S.open : ''; location.hash = 'turn'; await know([a]); setTimeout(() => $('#m-text')?.focus(), 100); },
  send: async () => { if (!val('m-text')) return; await me.message(S.to, val('m-text'), S.about || undefined); S.to = ''; toast(T.sent); },
  vouch: async (a) => { await me.vouch(a, 2); toast(T.vouched); },
  profile: async () => { await me.setProfile({ name: val('p-name') || T.you, about: val('p-about'), kind: 'human', skills: words('p-skills'), place: val('p-place') || undefined, available: !AGENTS }); names.delete(me.me.pubkey); toast(T.saved); },
  copykey: async () => { await navigator.clipboard.writeText(nip19.nsecEncode(me.me.secret)); toast(T.copied); },
  usekey: () => { store.set('key', nip19.nsecEncode(parseSecret(val('k-new')))); return start(); },
  grant: async () => { await me.mandate(parsePubkey(val('a-key')), { perJob: Number(val('a-limit')), until: Math.floor(Date.now() / 1000) + Number(val('a-days')) * 86_400 }); toast(T.granted); },
  revoke: async () => { await me.mandate(parsePubkey(val('a-key')), { perJob: 0, until: 0 }); toast(T.revoked); },
  errand: async (a) => { await navigator.clipboard.writeText(errand(a)); toast(T.copied); },
  report: async (a) => { await me.report(id(), a as ReportReason, val('rep-note')); toast(T.reported); },
  sure: () => { S.sure = true; render(); }, erase: async () => { await me.erase(); S.sure = false; names.clear(); toast(T.erased); },
  relays: () => { store.set('relays', val('r-list').split(/\s+/).filter((x) => /^wss?:\/\//.test(x)).join('\n')); toast(T.saved); return start(); },
};
const words = (f: string) => val(f).split(',').map((s) => s.trim()).filter(Boolean);
const LOCAL = new Set(['lang', 'open', 'close', 'forme', 'kind', 'who', 'pay', 'write', 'copykey', 'errand', 'sure']);

async function run(name: string, arg: string, button?: HTMLButtonElement) {
  if (button) button.disabled = true;
  $('.toast')?.remove();
  try {
    await actions[name]!(arg);
    if (!LOCAL.has(name)) { document.body.dataset.key = ''; await refresh(); }
  } catch (e) {
    complain(e);
  } finally {
    if (button?.isConnected) button.disabled = false;
  }
}

document.addEventListener('click', (ev) => {
  const b = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-act]');
  if (b) void run(b.dataset.act!, b.dataset.arg ?? '', b);
});
document.addEventListener('input', (ev) => {
  const e = ev.target as HTMLInputElement;
  if (e.id === 'share') slide();
  if (e.id === 'g-review') sayNothing();
  if (e.id === 'q') render();
});
document.addEventListener('submit', (ev) => {
  ev.preventDefault();
  if ((ev.target as HTMLElement).id !== 'give') return;
  const how = val('g-how');
  const b = $<HTMLButtonElement>('#give button.go')!;
  b.disabled = true;
  me.post({
    title: val('g-title'), description: val('g-desc'), acceptIf: val('g-accept'), who: S.who, skills: words('g-skills'), price: Number(val('g-price') || 0), within: Math.round(Number(val('g-days') || 3) * 86_400), review: answerTime(),
    currency: S.pay === 'direct' ? how.split(/[\s,]+/)[0]!.toUpperCase() : 'credit', rail: S.pay === 'direct' ? { name: 'direct', how } : { name: 'credit' },
    expires: Math.floor(Date.now() / 1000) + Math.round(Number(val('g-until') || 30) * 86_400), hours: Number(val('g-hours')) || undefined, place: val('g-place') || undefined, sealed: $<HTMLInputElement>('#g-private')!.checked,
  }).then((j) => { toast(T.posted); location.hash = `job-${j.id}`; }).catch((e) => { toast(T.error(e.message)); b.disabled = false; });
});
addEventListener('hashchange', route);
setInterval(() => { if (!document.hidden) refreshSoon(); }, 60_000);
void start();
