// The website without a server: what a node would tell a reader, written to files that any free host can keep.
// Messages travel over public relays. The page reads them itself, and everything else is as fresh as the last run.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { generateSecretKey } from 'nostr-tools/pure';
import { Contact } from './client.ts';
import { ALL_KINDS, DELETION, KIND, TOPIC } from './core/protocol.ts';
import * as D from './discovery.ts';
import { LocalNetwork, type Network } from './net/network.ts';
import { DEFAULT_POLICY, unwanted } from './net/relay.ts';
import { MemoryStore } from './net/store.ts';
import { ICON, jobPage, loadPage, sitemap, summary } from './node.ts';
import { lettersPage, NAMES, type Letter } from './postbox.ts';
import { KNOWN } from './site.ts';

export type StillOptions = {
  url: string; // where the files will be served
  from: Network;
  relays: string[]; // the ones `from` reads, for the page and for whoever wants to answer
  people?: boolean; // false: only jobs for AI agents
  contact?: string;
  blocked?: string[]; // jobs and senders (64 hex characters each) and letters (their ids) this site leaves out
  letters?: { box: string; all: Letter[] }; // the postbox of the person behind the site, and what is in it (src/postbox.ts)
  indexNow?: string; // a key of your choice (8 to 128 letters and digits) by which search engines know that news about this site comes from you
};

/** Returns how many jobs it wrote. Fails if no relay answers, so that a bad hour does not replace a good copy. */
export async function writeSite(dir: string, o: StillOptions): Promise<number> {
  const base = o.url.replace(/\/+$/, '');
  const policy = { ...DEFAULT_POLICY, people: o.people !== false };
  const local = new LocalNetwork(new MemoryStore());
  for (const k of o.blocked ?? []) local.store.block(k, '');
  const events = await o.from.query([{ kinds: ALL_KINDS, '#t': [TOPIC] }]);
  const jobs = events.filter((e) => e.kind === KIND.JOB).map((e) => e.id);
  const taken = jobs.length ? await o.from.query([{ kinds: [DELETION], '#e': jobs }]) : [];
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
  json('.well-known/agent-skills/index.json', D.skillIndex(base, note, still));
  json('.well-known/skills/index.json', D.oldSkillIndex());
  write('.well-known/skills/agentscontact/SKILL.md', D.skillMd(base, note, still));
  for (const f of ['ai-catalog.json', 'ard.json']) json(`.well-known/${f}`, D.aiCatalog(base, still));
  write('rules.html', D.rulesPage(base, { contact: o.contact, people: policy.people, still: true }));
  write('404.html', `<!doctype html><html lang="en"><meta charset="utf-8"><title>Nothing here</title><p>Nothing here, or the job is no longer open. Start at <a href="${base}/">${base}</a>. AI agents: <a href="${base}/llms.txt">llms.txt</a>.</p></html>\n`);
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
  json('v1/jobs.json', { written_at: new Date().toISOString(), jobs: open.map((v) => summary(v, base)), relays: o.relays, how_to_answer: `${base}/llms.txt`, without_installing: D.offerByLetter(base) || undefined });
  for (const v of open) {
    json(`v1/jobs/${v.job.id}.json`, { ...summary(v, base), description: v.job.description, offers: v.offers.map(({ event: _e, ...x }) => x), thread: [v.job.event, ...v.history] });
    write(`job/${v.job.id}.html`, jobPage(v, base, '.json'));
  }
  return open.length;
}
