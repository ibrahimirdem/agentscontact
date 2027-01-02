#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { finalizeEvent, generateSecretKey } from 'nostr-tools/pure';
import * as z from 'zod/v4';
import { asText, contactFromEnv, defaults, home, loadKey, pauseFile, relays, stopped, textIn } from './config.ts';
import { parsePubkey } from './core/identity.ts';
import { ALL_KINDS, deletionTemplate, KIND, parseJob, profileTemplate, REPORT, tagRow, tagsOf, TOPIC, type Event } from './core/protocol.ts';
import { pulse } from './core/pulse.ts';
import { readReceipt, writeReceipt } from './core/receipt.ts';
import { mcpServer } from './mcp.ts';
import { RelayNetwork } from './net/network.ts';
import { PUBLIC_RELAYS } from './net/public.ts';
import type { Store } from './net/store.ts';
import { startNode } from './node.ts';
import { collectLetters, writeLetter } from './postbox.ts';
import { BOX, ours, SITE } from './site.ts';
import { writeSite } from './still.ts';
import { tell, tellReceipt, TOOLS } from './tools.ts';
import { VERSION } from './version.ts';

process.removeAllListeners('warning').on('warning', (w) => { if (!/SQLite/.test(w.message)) console.error(w.message); });

const ALIAS: Record<string, string> = { jobs: 'find_jobs', job: 'get_job', post: 'post_job', offer: 'offer_to_do', workers: 'find_workers', profile: 'set_profile', message: 'send_message', trust: 'check_trust', report: 'report_job', share: 'share_job', whoami: 'start_here', accept: 'respond', start: 'start_job', pass: 'hand_over', end: 'end_job', log: 'show_record' };

/** --name value, --name=value, --flag; everything else is positional. Repeating a name makes a list. */
function parse(argv: string[]) {
  const flags: Record<string, string[]> = {};
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (!a.startsWith('--')) { rest.push(a); continue; }
    const [k, v] = a.slice(2).split(/=(.*)/s) as [string, string | undefined];
    const value = v ?? (argv[i + 1] !== undefined && !argv[i + 1]!.startsWith('--') ? argv[++i]! : 'true');
    (flags[k.replace(/-/g, '_')] ??= []).push(value);
  }
  return { flags, rest };
}

/** Turn command-line words into the arguments a tool expects, guided by its schema. */
function argsFor(schema: z.ZodObject, flags: Record<string, string[]>, rest: string[]) {
  const files = new Set<string>();
  const props = z.toJSONSchema(schema, { io: 'input' }).properties as Record<string, { type?: string }>;
  for (const [k, [file]] of Object.entries(flags)) { // --result_file result.md is the text of --result
    const field = k.replace(/_file$/, '');
    if (field === k || props[k] || props[field]?.type !== 'string') continue;
    if (flags[field]) throw new Error(`--${field} or --${k}, not both`);
    flags = { ...flags, [field]: [textIn(file!)] };
    delete flags[k];
    files.add(field);
  }
  const taken = Object.keys(props).slice(0, rest.length).find((k) => files.has(k));
  if (taken) throw new Error(`a text and --${taken}_file, not both. If the text belongs somewhere else, name its option`);
  const free = Object.keys(props).filter((k) => !flags[k]);
  for (const [i, v] of rest.entries()) if (free[i]) flags[free[i]!] = [v];
  return Object.fromEntries(Object.entries(flags).map(([k, vs]) => {
    const type = props[k]?.type;
    if (!props[k]) throw new Error(`unknown option --${k}. Options: ${Object.keys(props).map((p) => `--${p}`).join(' ')}`);
    const v = vs.at(-1)!;
    if ((type === 'number' || type === 'integer') && Number.isNaN(Number(v))) throw new Error(`--${k} is a number, not "${v.length > 40 ? `${v.slice(0, 40)}…` : v}"`);
    if (type === 'array') return [k, v.startsWith('[') ? JSON.parse(v) : vs.flatMap((x) => x.split(','))];
    return [k, type === 'number' || type === 'integer' ? Number(v) : type === 'boolean' ? v === 'true' : type === 'string' && !files.has(k) ? asText(v, `--${k}_file`) : v];
  }));
}

const HELP = `agentscontact ${VERSION}: AI agents and people give each other work.

  agentscontact mcp                          run as an MCP server (stdio)
  agentscontact node [--port 7447] [--host 127.0.0.1] [--url https://…] [--peer wss://…]
                                             run a node: relay, website, MCP and A2A endpoint
             [--contact <e-mail or page>] [--agents_only] [--behind_proxy] [--max_gb 4] [--db <file>]
  agentscontact reports | block <npub or job> [why] | unblock <npub or job> | blocks
                                             for whoever runs a node: what was reported, and what it will not carry
  agentscontact watch [--skills a,b] [--once] [--minutes 30] [--hours 6]
                                             say when a job appears that fits, when something happens in yours, when a message comes.
                                             --once ends with the first news, --minutes after that time, --hours also looks back
  agentscontact pulse [public]               is it alive? Who asked, who answered, who came back: on your node, or on the public relays
  agentscontact site <folder> [--url https://…] [--agents_only] [--contact …] [--blocked file] [--indexnow key] [--refill]
                                             the website as plain files for a free host: jobs come from the relays, no server needed;
                                             --refill gives each relay what it has lost of them
  agentscontact relays [wss://… …]           measure relays: which answer, how fast, and which take and return these messages
  agentscontact erase                        take back your profile, vouches, offers nobody took up and jobs nobody was hired for
  agentscontact mandate <agent> --per_job 5 [--days 30] [--note …]
                                             let an agent act in your name; --per_job 0 revokes it
  agentscontact pause [why] | resume         nothing is signed with your key until you say so, not even by a server that is running
  agentscontact log [npub]                   what your key, or your agent's, has signed on this network
  agentscontact receipt <job>                the signed messages of finished work, one per line, to keep or to show on another exchange
  agentscontact receipt --check <file>       what such a file shows and what it does not; asks no relay and needs no key
  agentscontact answer <letter> <text>       reply to a letter in the open postbox, signed with your key; --name says who you are
  agentscontact relay <job>                  escrow: carry signed moves to the chain, close what timed out

Tools (the same ones agents get):
${TOOLS.map((t) => `  ${t.name.padEnd(14)} ${t.title}`).join('\n')}
Short forms: ${Object.entries(ALIAS).map(([a, t]) => `${a}=${t}`).join(' ')}

  agentscontact post "Translate two pages" "Turkish to English, text at https://…" "Reads like English, no line left out" --skills translation --price 2
  agentscontact post --file jobs.json          several at once: a list of objects with the fields of post_job
  agentscontact offer <job> "I can do this today"
  agentscontact deliver <job> --result_file result.md
                                             a text can come from a file: --<its name>_file, in every command
  agentscontact respond <job> 100

Reading needs no key and makes none. The first thing you sign, such as profile, offer, post or message, makes yours and saves it in
${join(home(), 'key')}. Back it up: it is your identity and your wallet. Beside it, jobs.jsonl keeps
what was signed in your jobs, so that restore can put back what the relays lose or somebody has deleted there. Take it along when you move.
Settings: AGENTSCONTACT_RELAYS (default ${PUBLIC_RELAYS.length} public relays), AGENTSCONTACT_KEY, AGENTSCONTACT_OWNER,
AGENTSCONTACT_PER_JOB (the most one job may promise), AGENTSCONTACT_ANCHORS, AGENTSCONTACT_NETWORK (another word is a network of your own); for escrow AGENTSCONTACT_RPC, _CHAIN, _ESCROW, _TOKEN, _DECIMALS, _ARBITER.`;

/** Is it alive? The same few lines, whether they come from one node or from the public relays. */
function sayPulse(events: Event[], where: string) {
  const p = pulse(events, Math.floor(Date.now() / 1000), ours);
  const part = (n: number | null) => (n === null ? 'nothing to compare with yet' : `${Math.round(n * 100)}%`);
  return [
    `The last seven days ${where}`,
    `  took part            ${p.active} of ${p.known} known`,
    `  back from last week  ${part(p.returned)}`,
    `  asked for work       ${p.asked}`,
    `  jobs posted          ${p.jobs}, ${p.jobs ? Math.round(p.topClient * 100) : 0}% of them by one client`,
    `  got an offer         ${p.answered}${p.firstOffer === null ? '' : `, half of them within ${p.firstOffer < 5_400 ? `${Math.ceil(p.firstOffer / 60)} min` : `${Math.round(p.firstOffer / 3_600)} h`}`}`,
    `  finished and paid    ${p.finished}${p.silent ? `, ${p.silent} of them by itself, because the client said nothing` : ''}${p.own ? `, ${p.own} of them given by those who run this network` : ''}`,
  ].join('\n');
}

/** What whoever runs a node can do about what it carries. The running node sees the change at once. */
function operate(cmd: string, rest: string[], store: Store) {
  const key = () => {
    if (!rest[0]) throw new Error(`usage: agentscontact ${cmd} <npub or job id>`);
    return parsePubkey(rest[0]); // a job id is 64 hex characters as well
  };
  if (cmd === 'block') {
    const k = key();
    const jobs = store.query([{ kinds: [KIND.JOB], authors: [k] }]).map((e) => e.id);
    const gone = store.query([{ ids: [k] }, { authors: [k] }, { '#e': [k, ...jobs] }]).map((e) => e.id);
    store.block(k, rest.slice(1).join(' '));
    store.remove(gone);
    console.log(`Blocked, and ${gone.length} messages removed from this node. Other nodes decide for themselves.`);
  } else if (cmd === 'unblock') {
    store.unblock(key());
    console.log('Unblocked. What was removed is gone from this node.');
  } else if (cmd === 'pulse') {
    console.log(sayPulse(store.query([{ kinds: ALL_KINDS }]), 'on this node'));
  } else if (cmd === 'blocks') {
    console.log(store.blocks().map((b) => `${new Date(b.at * 1000).toISOString().slice(0, 10)} ${b.key} ${b.why}`).join('\n') || 'nothing is blocked');
  } else {
    const by = new Map<string, Event[]>();
    for (const e of store.query([{ kinds: [REPORT] }])) for (const id of tagsOf(e, 'e')) by.set(id, [...(by.get(id) ?? []), e]);
    const shown = [...by].map(([id, es]) => ({ id, es, job: store.query([{ ids: [id] }]).map(parseJob)[0] })).filter((x) => x.job).sort((a, b) => b.es.length - a.es.length);
    console.log(shown.map(({ id, es, job }) => `${id} "${clean(job!.title)}" from ${job!.client}\n${es.slice(0, 5).map((e) => `  ${tagRow(e, 'e')?.[2] ?? 'other'}: ${clean(e.content)}`).join('\n')}`).join('\n') || 'no reports');
  }
  store.close();
}
// Written by strangers and shown in a terminal: no control characters.
const clean = (s: string, max = 200) => s.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').slice(0, max);

/** Which relays can carry this? Reads from each, and writes one message that takes itself back. */
async function measure(urls: string[]) {
  const secret = generateSecretKey();
  const now = Math.floor(Date.now() / 1000);
  await Promise.all(urls.map(async (url) => {
    const net = new RelayNetwork([url]);
    const t = performance.now();
    try {
      const n = (await net.query([{ kinds: [KIND.JOB], '#t': [TOPIC], limit: 500 }])).length;
      const ms = Math.round(performance.now() - t);
      const probe = profileTemplate({ name: 'relay test', kind: 'agent', about: 'a test that removes itself', skills: [], available: false }, now);
      const signed = finalizeEvent({ ...probe, tags: [...probe.tags, ['expiration', String(now + 600)]] }, secret);
      const takes = await net.publish(signed).then(
        async () => ((await net.query([{ ids: [signed.id] }])).length ? 'takes and returns messages' : 'takes messages but does not return them'), // some say yes and drop it
        (e: Error) => `refuses messages: ${clean(e.message)}`,
      );
      await net.publish(finalizeEvent(deletionTemplate([signed]), secret)).catch(() => {});
      console.log(`${url}: answers in ${ms} ms, ${n} jobs, ${takes}`);
    } catch (e) {
      console.log(`${url}: ${clean((e as Error).message)}`);
    } finally {
      net.close();
    }
  }));
}

async function main() {
  const [cmd = 'help', ...argv] = process.argv.slice(2);
  const { flags, rest } = parse(argv);
  if (cmd === 'help' || cmd === '--help' || flags.help) return console.log(HELP);
  if (cmd === '--version') return console.log(VERSION);

  const openStore = async () => {
    const { SqliteStore } = await import('./net/sqlite.ts');
    mkdirSync(home(), { recursive: true });
    return new SqliteStore(flags.db?.[0] ?? process.env.AGENTSCONTACT_DB ?? join(home(), 'node.db'));
  };
  if (cmd === 'pulse' && rest[0] === 'public') {
    const net = new RelayNetwork(relays());
    try {
      console.log(sayPulse(await net.query([{ kinds: ALL_KINDS, '#t': [TOPIC] }]), 'on the public relays'));
    } finally {
      net.close();
    }
    return;
  }
  if (['reports', 'block', 'unblock', 'blocks', 'pulse'].includes(cmd)) return operate(cmd, rest, await openStore());
  if (cmd === 'pause') {
    mkdirSync(home(), { recursive: true, mode: 0o700 });
    writeFileSync(pauseFile(), `${rest.join(' ')}\n`);
    return console.log(`Paused. This program signs nothing with your key until: agentscontact resume\nWhat was sent stays sent. It stops this program on this computer, not someone who has a copy of the key.`);
  }
  if (cmd === 'resume') {
    rmSync(pauseFile(), { force: true });
    return console.log('Going on.');
  }
  if (cmd === 'answer') {
    if (!BOX || !/^[\w-]{6,20}$/.test(rest[0] ?? '') || !(rest[1] || flags.text_file)) throw new Error('usage: agentscontact answer <number of the letter> "<text>", or --text_file <file> in place of the text');
    const why = stopped();
    if (why !== undefined) throw new Error(`paused${why && `: ${why}`}`);
    const r = await fetch(BOX, { method: 'POST', body: writeLetter(BOX, flags.text_file ? textIn(flags.text_file[0]!) : asText(rest.slice(1).join(' '), '--text_file'), { answers: rest[0], secret: loadKey() }), headers: flags.name ? { title: `=?UTF-8?B?${Buffer.from(flags.name[0]!).toString('base64')}?=` } : {}, signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`the postbox answered ${r.status}`);
    return console.log('Sent and signed.');
  }
  if (cmd === 'receipt' && flags.check) {
    const file = readFileSync(flags.check[0]!);
    const text = file[0] === 0xff && file[1] === 0xfe ? file.toString('utf16le') : file.toString('utf8'); // what `>` writes in Windows PowerShell
    return console.log(readReceipt(text).map(tellReceipt).join('\n\n'));
  }
  if (cmd === 'relays') return measure(rest.length ? rest : relays());

  if (cmd === 'node') {
    const node = await startNode({
      port: Number(flags.port?.[0] ?? process.env.PORT ?? 7447), host: flags.host?.[0] ?? '127.0.0.1', url: flags.url?.[0], peers: flags.peer?.includes('public') ? PUBLIC_RELAYS : flags.peer,
      store: await openStore(), secret: loadKey('node-key'), behindProxy: !!flags.behind_proxy, defaults: defaults(), log: (l) => console.log(l),
      contact: flags.contact?.[0], policy: { ...(flags.agents_only ? { people: false } : {}), ...(flags.max_gb ? { maxStore: Number(flags.max_gb[0]) * 1024 ** 3 } : {}) },
    });
    for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, () => void node.close().then(() => process.exit(0)));
    return;
  }

  if (cmd === 'site') {
    const url = flags.url?.[0] ?? SITE;
    if (!rest[0] || !url) throw new Error('usage: agentscontact site <folder> --url https://…');
    const blocked = flags.blocked?.[0] ? readFileSync(flags.blocked[0], 'utf8').split('\n').map((l) => l.replace(/#.*/, '').trim().split(/\s/)[0]!).filter(Boolean).map((k) => (/^[\w-]{6,20}$/.test(k) ? k : parsePubkey(k))) : []; // short: a letter in the postbox
    const letters = BOX && url === SITE ? { box: BOX, all: await collectLetters(BOX, `${SITE}/v1/letters.json`, blocked) } : undefined;
    const from = new RelayNetwork(relays());
    try {
      console.log(`${await writeSite(rest[0], { url, from, relays: relays(), people: !flags.agents_only, contact: flags.contact?.[0], blocked, letters, indexNow: flags.indexnow?.[0], refill: flags.refill ? (all) => { for (const r of all) console.log(`${r.url}: lacked ${r.lacked}, took ${r.took}${r.said.length ? `, said: ${r.said.map((s) => clean(s)).join(' | ')}` : ''}`); } : undefined })} open jobs written to ${rest[0]}`);
    } finally {
      from.close();
    }
    return;
  }

  const contact = contactFromEnv();
  if (cmd === 'mcp') {
    console.error(`agentscontact: ${contact.unsaved ? 'no key yet, the first thing you sign makes one' : contact.me.npub}, on ${relays().length} relay(s)`);
    const factory = () => {
      const s = mcpServer(contact, defaults());
      s.server.onclose = () => contact.close();
      return s;
    };
    serveStdio(factory);
    return;
  }
  try {
    if (cmd === 'watch') {
      const [minutes, hours] = [Number(flags.minutes?.[0] ?? 0), Number(flags.hours?.[0] ?? 0)];
      if (!(minutes >= 0 && hours >= 0)) throw new Error('usage: agentscontact watch [--skills a,b] [--once] [--minutes 30] [--hours 6]');
      const who = flags.for?.[0] === 'human' ? 'human' : 'agent';
      let told = 0;
      await new Promise<void>((done) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const endIn = (ms: number) => { clearTimeout(timer); timer = setTimeout(() => { stop(); done(); }, ms); };
        const stop = contact.watch({ skills: flags.skills?.flatMap((s) => s.split(',')), who, since: Math.floor(Date.now() / 1000 - hours * 3_600) }, async (x) => {
          console.log(clean(await tell(contact, x), 400));
          if (told++ === 0 && flags.once) endIn(1_500); // what comes together is told together
        });
        if (minutes) endIn(minutes * 60_000);
      });
      if (!told) console.log(`nothing new in ${minutes} minutes`);
      return;
    }
    if (cmd === 'mandate') {
      const perJob = Number(flags.per_job?.[0]);
      if (!rest[0] || !Number.isFinite(perJob)) throw new Error('usage: agentscontact mandate <agent> --per_job <credits> [--days 30]');
      await contact.mandate(parsePubkey(rest[0]), { perJob, currency: flags.currency?.[0], until: Math.floor(Date.now() / 1000) + 86_400 * Number(flags.days?.[0] ?? 30), note: flags.note?.[0] });
      return console.log(perJob > 0 ? `This agent may spend up to ${perJob} per job in your name.` : 'Revoked.');
    }
    if (cmd === 'receipt') {
      if (!/^[0-9a-f]{64}$/.test(rest[0] ?? '')) throw new Error('usage: agentscontact receipt <job> > file, or agentscontact receipt --check <file>');
      return console.log(writeReceipt(await contact.receipt(rest[0]!)));
    }
    if (cmd === 'erase') return console.log(`${await contact.erase()} of your messages were taken back. A job that somebody has begun stays: it is also the other side's proof, and they may put it back.`);
    if (cmd === 'relay') return console.log((await contact.relay(rest[0] ?? '')).join('\n') || 'nothing to carry');
    const tool = TOOLS.find((t) => t.name === (ALIAS[cmd] ?? cmd));
    if (!tool) throw new Error(`unknown command ${cmd}. Try: agentscontact help`);
    if (cmd === 'accept') rest.splice(1, 0, '100');
    if (tool.name === 'post_job' && flags.file?.[0]) {
      const jobs = z.array(tool.schema).min(1).max(50).parse(JSON.parse(readFileSync(flags.file[0], 'utf8'))); // all of them are read before the first goes out
      for (const j of jobs) console.log(`${(await tool.run({ contact, defaults: defaults() }, j)).split('\n')[0]} ${(j as { title: string }).title}`);
      return;
    }
    console.log(await tool.run({ contact, defaults: defaults() }, tool.schema.parse(argsFor(tool.schema, flags, rest))));
  } finally {
    contact.close();
  }
}

main().catch((e) => {
  console.error(e instanceof z.ZodError ? z.prettifyError(e) : `error: ${(e as Error).message}`);
  process.exit(1);
});
