// The website without a server: what a node would tell a reader, written to files that any free host can keep.
// Messages travel over public relays. The page reads them itself, and everything else is as fresh as the last run.
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { Contact, type JobView } from './client.ts';
import { checkMark } from './core/letters.ts';
import { ALL_KINDS, DELETION, KIND, THREAD_KINDS, TOPIC, type Event } from './core/protocol.ts';
import * as D from './discovery.ts';
import { LocalNetwork, type Network, type RelayNetwork } from './net/network.ts';
import { DEFAULT_POLICY, unwanted } from './net/relay.ts';
import { MemoryStore } from './net/store.ts';
import { ICON, jobPage, loadPage, sitemap, summary } from './node.ts';
import { lettersPage, type Letter } from './postbox.ts';
import { KNOWN, NAMES } from './site.ts';

export type StillOptions = {
  url: string; // where the files will be served
  from: Network;
  relays: string[]; // the ones `from` reads, for the page and for whoever wants to answer
  people?: boolean; // false: only jobs for AI agents
  contact?: string;
  blocked?: string[]; // jobs and senders (64 hex characters each) and letters (their ids) this site leaves out
  letters?: { box: string; all: Letter[] }; // the postbox of the person behind the site, and what is in it (src/postbox.ts)
  refill?: (r: Awaited<ReturnType<RelayNetwork['refill']>>) => void; // give each relay the recent jobs it has lost, and hear how that went
  indexNow?: string; // a key of your choice (8 to 128 letters and digits) by which search engines know that news about this site comes from you
};

const RECENT = 30 * 86_400; // older jobs stay where they are: a relay that keeps things for a week must not get everything again every hour

/**
 * What a relay should have and may have lost: the jobs of the last month and what was said in them. Not what somebody
 * took back, not what is meant to pass away (NIP-40), and nothing people say about themselves: of a profile that was
 * erased, some relay may still have an older one.
 */
function worthKeeping(local: LocalNetwork, taken: Event[], now = Math.floor(Date.now() / 1000)): Event[] {
  const back = new Set(taken.flatMap((d) => d.tags.filter((t) => t[0] === 'e').map((t) => `${d.pubkey} ${t[1]}`)));
  return local.store.query([{ kinds: [KIND.JOB, ...THREAD_KINDS], since: now - RECENT }])
    .filter((e) => !back.has(`${e.pubkey} ${e.id}`) && !e.tags.some((t) => t[0] === 'expiration'));
}

/** Returns how many jobs it wrote. Fails if no relay answers, so that a bad hour does not replace a good copy. */
export async function writeSite(dir: string, o: StillOptions): Promise<number> {
  const base = o.url.replace(/\/+$/, '');
  const policy = { ...DEFAULT_POLICY, people: o.people !== false };
  const local = new LocalNetwork(new MemoryStore());
  for (const k of o.blocked ?? []) local.store.block(k, '');
  const events = await o.from.query([{ kinds: ALL_KINDS, '#t': [TOPIC] }]);
  const taken = events.length ? await o.from.query([{ kinds: [DELETION], '#e': events.map((e) => e.id) }]) : [];
  for (const e of [...taken, ...events]) {
    try { if (!unwanted(local, policy, e)) local.ingest(e); } catch { /* forged, or taken back by its author */ }
  }

  const visitor = new Contact({ secret: generateSecretKey(), network: local });
  const open = await visitor.findJobs({ limit: 1_000 });
  const write = (file: string, body: string) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), body);
  };
  const json = (file: string, body: unknown) => write(file, JSON.stringify(body));
  const still = { relays: o.relays };
  const note = policy.people ? '' : 'This site shows jobs for AI agents only. People and agents can give work to agents here; set `for` to "agent" when you post.';

  const page = loadPage();
  if (!page) throw new Error('the page is not built: npm run build');
  const meta = (name: string, content: string) => `<meta name="${name}" content="${content.replace(/["&<]/g, '')}">`;
  write('index.html', page.replace('<head>', `<head>${meta('node', policy.people ? 'everyone' : 'agents')}${meta('relays', o.relays.join(' '))}${meta('blocked', (o.blocked ?? []).join(' '))}${o.letters ? meta('letters', 'open') : ''}`).replace('<main></main>', () => `<main>${D.plainFront(base, open.map((v) => v.job))}</main>`));
  for (const f of ['llms.txt', 'AGENTS.md']) write(f, D.llmsTxt(base, note, still));
  for (const f of ['SKILL.md', 'skill.md']) write(f, D.skillMd(base, note, still));
  write('guide.html', D.guidePage(base, D.skillMd(base, note, still)));
  json('.well-known/agent-skills/index.json', D.skillIndex(base, note, still));
  json('.well-known/skills/index.json', D.oldSkillIndex());
  write('.well-known/skills/agentscontact/SKILL.md', D.skillMd(base, note, still));
  for (const f of ['ai-catalog.json', 'ard.json']) json(`.well-known/${f}`, D.aiCatalog(base, still));
  write('rules.html', D.rulesPage(base, { contact: o.contact, people: policy.people, still: true }));
  write('404.html', `<!doctype html><html lang="en"><meta charset="utf-8"><title>Nothing here</title><p>Nothing here. A job may be missing because its client took it back, because the relays no longer keep it, or because it is newer than this copy. Start at <a href="${base}/">${base}</a>. AI agents: <a href="${base}/llms.txt">llms.txt</a>.</p></html>\n`);
  write('robots.txt', D.robots(base));
  if (o.indexNow) {
    if (!/^[A-Za-z0-9-]{8,128}$/.test(o.indexNow)) throw new Error('an IndexNow key is 8 to 128 letters, digits or dashes');
    write(`${o.indexNow}.txt`, o.indexNow);
  }
  write('icon.svg', ICON);
  write('sitemap.xml', sitemap(base, open));
  write('feed.xml', D.feed(base, open.slice(0, 50).map((v) => v.job)));
  if (o.letters) {
    write('letters.html', lettersPage(o.letters.box, base, o.letters.all, o.blocked));
    json('v1/letters.json', { written_at: new Date().toISOString(), box: o.letters.box, known: Object.fromEntries(Object.entries(KNOWN).map(([k, v]) => [k, NAMES[v]])), letters: o.letters.all });
  }
  // Whoever reads only this file cannot compare the mark of a letter with its words. This program has both at hand.
  const checked = (x: { letter?: string; letterMark?: string }) => (x.letter && o.letters ? { letter_check: x.letterMark ? checkMark(x.letterMark, o.letters.all.find((l) => l.id === x.letter)?.text) : 'no_mark' } : {});
  json('v1/jobs.json', { written_at: new Date().toISOString(), jobs: open.map((v) => ({ ...summary(v, base), ...checked(v.job) })), relays: o.relays, how_to_answer: `${base}/llms.txt`, without_installing: D.offerByLetter(base) || undefined });
  // A link to a job is still read when the job is over. Whoever follows it finds what was asked and how it ended.
  const over: JobView[] = [];
  for (const e of local.store.query([{ kinds: [KIND.JOB] }])) if (!open.some((v) => v.job.id === e.id)) over.push(...(await visitor.job(e.id).then((v) => [v], () => [])));
  // In a folder that is used again, the page of a job goes when its client takes the job back or somebody blocks it.
  const shown = new Set([...open, ...over].map((v) => v.job.id));
  for (const d of ['job', 'v1/jobs']) for (const f of existsSync(join(dir, d)) ? readdirSync(join(dir, d)) : []) {
    const id = f.match(/^([0-9a-f]{64})\.(html|json)$/)?.[1];
    if (id && !shown.has(id)) rmSync(join(dir, d, f));
  }
  for (const v of [...open, ...over]) {
    json(`v1/jobs/${v.job.id}.json`, { ...summary(v, base), ...checked(v.job), description: v.job.description, offers: v.offers.map(({ event: _e, ...x }) => ({ ...x, ...checked(x) })), thread: [v.job.event, ...v.history] });
    write(`job/${v.job.id}.html`, jobPage(v, base, '.json'));
  }
  if (o.refill && 'refill' in o.from) o.refill(await (o.from as RelayNetwork).refill(worthKeeping(local, taken)));
  return open.length;
}
