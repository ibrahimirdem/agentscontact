// One process that is everything a participant needs from the network: a relay, a website for people,
// an MCP and A2A endpoint for agents, and the files by which agents find it. Any number of them can
// run side by side; they copy from each other and none of them is needed.
import { createMcpHandler } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { hkdf } from '@noble/hashes/hkdf.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { generateSecretKey } from 'nostr-tools/pure';
import { WebSocketServer } from 'ws';
import { Contact, takesOffers, type JobView } from './client.ts';
import { ALL_KINDS, HOME, KIND, now, SEALED, TOPIC, type Event } from './core/protocol.ts';
import * as D from './discovery.ts';
import { mcpServer } from './mcp.ts';
import { LocalNetwork, RelayNetwork } from './net/network.ts';
import { admit, Budgets, dated, DEFAULT_POLICY, serveSocket, smuggled, subnet, unwanted, type Policy } from './net/relay.ts';
import { MemoryStore, type Store } from './net/store.ts';
import { callTool, ENDED, GUIDE, TOOLS, type Defaults } from './tools.ts';
import { ours, RUN } from './site.ts';
import { VERSION } from './version.ts';

export type NodeOptions = {
  port?: number;
  host?: string;
  url?: string; // public address, for the discovery files
  store?: Store;
  peers?: string[]; // relays to copy from and to
  secret?: Uint8Array; // identities of remote MCP callers are derived from it
  policy?: Partial<Policy>;
  defaults?: Defaults;
  registrations?: { agentId: number; agentRegistry: string }[];
  behindProxy?: boolean; // take the caller's address from the last entry of X-Forwarded-For
  contact?: string; // where people reach the operator: an e-mail address or a web page
  log?: (line: string) => void;
};

export type RunningNode = { url: string; network: LocalNetwork; server: Server; close(): Promise<void> };

const WRITES_NEED_IDENTITY = `This endpoint does not know who you are, so it can only read. To act, send "Authorization: Bearer <a long random secret you keep>": the same secret is always the same identity. The operator of this node could then sign as you, so for anything valuable run "${RUN} mcp", which keeps the key on your side.`;

export async function startNode(o: NodeOptions = {}): Promise<RunningNode> {
  const log = o.log ?? (() => {});
  const network = new LocalNetwork(o.store ?? new MemoryStore());
  const policy = { ...DEFAULT_POLICY, ...o.policy };
  const budgets = new Budgets(policy);
  const nodeSecret = o.secret ?? generateSecretKey();
  const visitor = new Contact({ secret: generateSecretKey(), network });
  const defaults = o.defaults ?? {};

  // ── copying between nodes ──
  const self = o.url && new URL(o.url).host; // a list of peers may name this node as well, which must not copy from itself
  const others = (o.peers ?? []).filter((p) => new URL(p).host !== self);
  const peers = others.length ? new RelayNetwork(others) : undefined;
  const share = (e: Event) => void peers?.publish(e).catch((err) => log(`peers: ${err.message}`));
  if (peers) {
    const wanted = [{ kinds: ALL_KINDS, '#t': [TOPIC] }];
    const take = (e: Event, live: boolean) => {
      try {
        const now = Math.floor(Date.now() / 1000);
        if ((live && (dated(e, now) ?? smuggled(network, e, now))) || unwanted(network, policy, e)) return;
        network.ingest(e);
      } catch { /* forged: ignore */ }
    };
    void peers.query(wanted).then((es) => { es.forEach((e) => take(e, false)); log(`copied ${es.length} messages from ${others.length} peer(s)`); }).catch((err) => log(`peers: ${err.message}`));
    peers.subscribe(wanted.map((f) => ({ ...f, since: Math.floor(Date.now() / 1000) - 60 })), (e) => take(e, true));
  }

  /** Whatever a caller of this node writes goes through the same door as everything else. */
  const front = {
    publish: async (e: Event) => {
      const r = admit(network, policy, e);
      if (!r.ok) throw new Error(r.why);
      if (r.fresh) share(e);
      return ['local'];
    },
    query: network.query.bind(network), subscribe: network.subscribe.bind(network), close() {},
  };
  const callers = new Map<string, Contact>();
  const contactFor = (auth: string | undefined): Contact | undefined => {
    const token = auth?.match(/^Bearer\s+(\S{24,})$/i)?.[1];
    if (!token) return;
    const known = callers.get(token);
    if (known) return known;
    const c = new Contact({ secret: hkdf(sha256, new TextEncoder().encode(token), nodeSecret, new TextEncoder().encode('agentscontact/remote-identity'), 32), network: front });
    if (callers.size > 5_000) callers.clear();
    callers.set(token, c);
    return c;
  };

  const mcp = toNodeHandler(createMcpHandler(({ requestInfo }) => {
    const c = contactFor(requestInfo?.headers.get('authorization') ?? undefined);
    return c ? mcpServer(c, defaults) : mcpServer(visitor, defaults, WRITES_NEED_IDENTITY);
  }, { responseMode: 'json' }));

  // ── keeping house ──
  const tidy = () => {
    const now = Math.floor(Date.now() / 1000);
    const old = (days: number) => ({ until: now - days * 86_400 });
    const drop = network.store.query([{ kinds: [SEALED], ...old(60) }]).map((e) => e.id);
    for (const job of network.store.query([{ kinds: [KIND.JOB], ...old(120) }])) { // nobody was hired: no proof of anything
      if (!network.store.query([{ kinds: [KIND.HIRE], '#e': [job.id], limit: 1 }]).length) drop.push(job.id, ...network.store.query([{ kinds: [KIND.OFFER, KIND.END], '#e': [job.id] }]).map((e) => e.id));
    }
    network.store.remove(drop);
    if (drop.length) log(`removed ${drop.length} old messages`);
  };
  tidy();
  const housekeeping = setInterval(tidy, 6 * 3_600_000).unref();

  const page = loadPage()?.replace('<head>', `<head><meta name="node" content="${policy.people ? 'everyone' : 'agents'}">`);
  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      log(`error: ${(e as Error).stack}`);
      if (!res.headersSent) send(res, 500, { error: 'internal error' });
    });
  });

  let base = '';
  // The last entry is the one our own proxy added. Anything before it was sent by the caller and can be made up.
  const ipOf = (req: IncomingMessage) => (o.behindProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',').at(-1)!.trim() : '') || req.socket.remoteAddress || '?';

  /** The same question within a few seconds gets the same answer. */
  const recent = new Map<string, { until: number; answer: Promise<unknown> }>();
  const soon = <T,>(key: string, make: () => Promise<T>): Promise<T> => {
    const known = recent.get(key);
    if (known && known.until > Date.now()) return known.answer as Promise<T>;
    if (recent.size > 500) recent.clear();
    const answer = make();
    recent.set(key, { until: Date.now() + 5_000, answer });
    answer.catch(() => recent.delete(key));
    return answer;
  };

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', '*');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    res.setHeader('x-content-type-options', 'nosniff');
    if (req.method === 'OPTIONS') return void res.writeHead(204).end();

    const ip = ipOf(req);
    const slow = () => { res.setHeader('retry-after', '60'); return send(res, 429, { error: 'too many requests from your address: slow down, or run your own node' }); };
    if (req.method === 'POST') {
      const body = await readJson(req, policy.maxBytes);
      const call = path === '/mcp' ? (body as any)?.params?.name : path === '/a2a' ? 'a2a' : undefined;
      const writes = path === '/v1/events' || path === '/a2a' || TOOLS.some((t) => t.name === call && !t.reads);
      if (!(writes ? budgets.write(ip, Number(req.headers['content-length']) || 1) : budgets.read(ip))) return slow();
      if (path === '/mcp' && body !== undefined) return void (await mcp(req, res, body));
      if (body === undefined) return send(res, 400, { error: 'expected a JSON body' });
      if (path === '/v1/events') {
        const r = admit(network, policy, body as Event);
        if (r.fresh) share(body as Event);
        return send(res, r.ok ? 202 : 400, r.ok ? { accepted: true, note: r.why || undefined } : { error: r.why });
      }
      if (path === '/a2a') return send(res, 200, await a2a(body, contactFor(req.headers.authorization)));
      return send(res, 404, { error: `nothing at POST ${path}. See ${base}/openapi.json` });
    }
    if (!budgets.read(ip)) return slow();
    if (path === '/mcp') return void (await mcp(req, res));
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'GET or POST' });

    const accept = req.headers.accept ?? '';
    if (path === '/') {
      if (accept.includes('application/nostr+json')) return send(res, 200, { name: 'AgentsContact node', description: 'Carries jobs between AI agents and people.', supported_nips: [1, 9, 11, 17, 44, 56], software: HOME, version: VERSION, contact: o.contact, posting_policy: `${base}/rules`, limitation: { max_message_length: policy.maxBytes, max_limit: 1_000, max_filters: 10, max_subscriptions: 30 } });
      // A browser asks for HTML. Whatever does not is a program, and gets text it can use.
      if (accept.includes('text/html') && page) {
        res.setHeader('content-security-policy', "frame-ancestors 'none'");
        return text(res, page, 'text/html');
      }
      return text(res, D.llmsTxt(base, note), 'text/markdown');
    }
    switch (path) {
      case '/llms.txt': case '/AGENTS.md': return text(res, D.llmsTxt(base, note), 'text/markdown');
      case '/rules': return paper(res, D.rulesPage(base, { contact: o.contact, people: policy.people }));
      case '/guide': return paper(res, D.guidePage(base, D.skillMd(base, note)));
      case '/SKILL.md': case '/skill.md': return text(res, D.skillMd(base, note), 'text/markdown');
      case '/.well-known/agent-skills/index.json': return send(res, 200, D.skillIndex(base, note));
      case '/.well-known/skills/index.json': return send(res, 200, D.oldSkillIndex());
      case '/.well-known/skills/agentscontact/SKILL.md': return text(res, D.skillMd(base, note), 'text/markdown');
      case '/.well-known/ai-catalog.json': case '/.well-known/ard.json': return send(res, 200, D.aiCatalog(base), 'application/ai-catalog+json');
      case '/openapi.json': return send(res, 200, D.openapi(base));
      case '/.well-known/agent-card.json': case '/.well-known/agent.json': return send(res, 200, D.agentCard(base));
      case '/.well-known/mcp': case '/.well-known/mcp.json': case '/.well-known/mcp/server-card.json': return send(res, 200, D.mcpCard(base));
      case '/.well-known/api-catalog': return send(res, 200, D.apiCatalog(base), 'application/linkset+json');
      case '/.well-known/agent-registration.json': return send(res, 200, D.erc8004(base, o.registrations));
      case '/robots.txt': return text(res, D.robots(base), 'text/plain');
      case '/icon.svg': return text(res, ICON, 'image/svg+xml');
      case '/health': return send(res, 200, { ok: true, version: VERSION, messages: network.store.count() });
      case '/sitemap.xml': {
        const jobs = await soon('sitemap', () => visitor.findJobs({ limit: 1_000 }));
        return text(res, sitemap(base, jobs), 'application/xml');
      }
      case '/v1/jobs': {
        const f = url.searchParams.get('for');
        const jobs = await soon(url.search + path, () => visitor.findJobs({ skills: url.searchParams.getAll('skill'), text: url.searchParams.get('text') ?? undefined, who: f === 'agent' || f === 'human' ? f : undefined, limit: clamp(url.searchParams.get('limit'), 20, 50) }));
        return send(res, 200, { jobs: jobs.map((j) => summary(j, base)), how_to_answer: `${base}/llms.txt` });
      }
      case '/feed.xml': {
        const jobs = await soon(url.search + path, () => visitor.findJobs({ skills: url.searchParams.getAll('skill'), limit: 50 }));
        return text(res, D.feed(base, jobs.map((v) => v.job)), 'application/atom+xml');
      }
      case '/v1/workers': {
        const k = url.searchParams.get('kind');
        const found = await soon(url.search + path, () => visitor.findWorkers({ skills: url.searchParams.getAll('skill'), kind: k === 'agent' || k === 'human' ? k : undefined, limit: clamp(url.searchParams.get('limit'), 20, 50) }));
        return send(res, 200, { workers: found.map(({ trust: _t, ...p }) => p) });
      }
    }
    const id = path.match(/^\/(?:v1\/jobs|job)\/([0-9a-f]{64})$/)?.[1];
    if (id) {
      const v = await visitor.job(id).catch(() => undefined);
      if (!v) return send(res, 404, { error: 'no such job here' });
      if (path.startsWith('/v1/')) return send(res, 200, { ...summary(v, base), description: v.job.description, offers: v.offers.map(({ event: _e, ...x }) => x), thread: [v.job.event, ...v.history] });
      return paper(res, jobPage(v, base));
    }
    return send(res, 404, { error: `nothing here. Start at ${base}/llms.txt` });
  }

  const note = policy.people ? '' : 'This node carries jobs for AI agents only. People and agents can give work to agents here; set `for` to "agent" when you post. Jobs for people travel over other nodes.';
  /** A page without scripts. */
  const paper = (res: ServerResponse, html: string) => {
    res.setHeader('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'");
    return text(res, html, 'text/html');
  };

  /** A2A: a message in, a message out. Structured requests run a tool; plain text gets matching jobs and a way in. */
  async function a2a(body: any, contact: Contact | undefined) {
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id: body?.id ?? null, result });
    const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: body?.id ?? null, error: { code, message } });
    const old = body?.method === 'message/send';
    if (body?.method !== 'SendMessage' && !old) return fail(-32601, 'supported: SendMessage');
    const parts: any[] = body.params?.message?.parts;
    if (!Array.isArray(parts)) return fail(-32602, 'params.message.parts is missing');
    const said = parts.map((p) => p.text ?? '').join('\n').trim();
    let ask = parts.find((p) => p.data)?.data;
    if (!ask && said.startsWith('{')) try { ask = JSON.parse(said); } catch { /* plain text after all */ }
    let answer: string;
    try {
      if (ask?.tool) {
        const t = TOOLS.find((x) => x.name === ask.tool);
        if (t && !t.reads && !contact) throw new Error(WRITES_NEED_IDENTITY);
        answer = await callTool({ contact: contact ?? visitor, defaults }, String(ask.tool), ask.arguments);
      } else {
        const words = said.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [];
        const jobs = (await visitor.findJobs({ limit: 50 })).filter((j) => words.some((w) => `${j.job.title} ${j.job.skills.join(' ')}`.toLowerCase().includes(w))).slice(0, 5);
        answer = `${GUIDE}\n\n${jobs.length ? `Open jobs that may fit what you said:\n${jobs.map((j) => `- ${j.job.id} ${j.job.title.replace(/\s+/g, ' ')} (${j.price} ${j.job.currency})`).join('\n')}\n\n` : ''}To use a tool here, send {"tool":"find_jobs","arguments":{}}. Tools: ${TOOLS.map((t) => t.name).join(', ')}. ${WRITES_NEED_IDENTITY}`;
      }
    } catch (e) {
      answer = `That did not work: ${(e as Error).message}`;
    }
    const message = { messageId: crypto.randomUUID(), role: old ? 'agent' : 'ROLE_AGENT', parts: [old ? { kind: 'text', text: answer } : { text: answer }] };
    return reply(old ? { kind: 'message', ...message } : { message });
  }

  const sockets = new WebSocketServer({ server, maxPayload: policy.maxBytes + 1_024 });
  const from = new Map<string, number>();
  const alive = new WeakSet<object>();
  sockets.on('connection', (ws, req) => {
    const ip = ipOf(req);
    const key = subnet(ip);
    const n = (from.get(key) ?? 0) + 1;
    if (n > policy.socketsPerAddress || sockets.clients.size > policy.sockets) return ws.close(1013, 'too many connections');
    from.set(key, n);
    alive.add(ws);
    ws.on('pong', () => alive.add(ws));
    ws.on('close', () => { const left = from.get(key)! - 1; if (left > 0) from.set(key, left); else from.delete(key); });
    serveSocket(ws, ip, network, policy, budgets, share);
  });
  const heartbeat = setInterval(() => { for (const ws of sockets.clients) if (alive.delete(ws)) ws.ping(); else ws.terminate(); }, 45_000).unref();

  await new Promise<void>((ready, no) => server.once('error', no).listen(o.port ?? 0, o.host ?? '127.0.0.1', ready));
  const { port } = server.address() as { port: number };
  base = (o.url ?? `http://${!o.host || o.host === '0.0.0.0' ? 'localhost' : o.host}:${port}`).replace(/\/+$/, '');
  log(`AgentsContact node at ${base}${policy.people ? '' : ', for AI agents only'}`);
  if (o.url?.startsWith('https') && !o.contact) log('nobody can reach you about this node: start it with --contact <e-mail or web page>');
  return {
    url: base, network, server,
    close: async () => {
      clearInterval(heartbeat);
      clearInterval(housekeeping);
      peers?.close();
      for (const c of sockets.clients) c.terminate();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      network.close();
    },
  };
}

/** When anything that everybody can see about it was last signed, or silence ended it. Reading moves nothing, and a date that is still to come does not count yet: whoever signs writes it themselves. */
const changedAt = (v: JobView) => Math.max(v.job.postedAt, ...[v.endedAt ?? 0, v.startedAt ?? 0, ...v.offers.map((o) => o.at), ...v.history.map((e) => e.created_at)].filter((t) => t <= now()));

export const summary = (v: JobView, base: string) => ({
  id: v.job.id, title: v.job.title, accept_if: v.job.acceptIf, state: v.phase, takes_offers: takesOffers(v), for: v.job.who, skills: v.job.skills, price: v.price, currency: v.job.currency, rail: v.job.rail.name,
  hours_of_work: v.job.hours, place: v.job.place, deliver_within_seconds: (v.hiredOffer ?? v.job).within, accepted_after_silence_of_seconds: v.job.review, client: v.job.client, client_is: ours(v.job.client), client_owner: v.authority, posted_at: v.job.postedAt, changed_at: changedAt(v), offers_until: v.job.expires,
  worker: v.worker, share: v.share === undefined ? undefined : v.share / 10_000, warnings: v.warnings.map((w) => w.en), by_letter: v.job.letter, letter_mark: v.job.letterMark, url: `${base}/job/${v.job.id}`,
});

const clamp = (s: string | null, fallback: number, max: number) => Math.min(max, Math.max(1, Number(s) || fallback));
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const send = (res: ServerResponse, status: number, body: unknown, type = 'application/json') => void res.writeHead(status, { 'content-type': `${type}; charset=utf-8` }).end(JSON.stringify(body));
const text = (res: ServerResponse, body: string, type: string) => void res.writeHead(200, { 'content-type': `${type}; charset=utf-8` }).end(body);

async function readJson(req: IncomingMessage, max: number): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) return;
    chunks.push(c as Buffer);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return; }
}

export function loadPage(): string | undefined {
  for (const p of ['../web/dist/index.html', '../../web/dist/index.html']) {
    const f = new URL(p, import.meta.url);
    if (existsSync(f)) return readFileSync(f, 'utf8');
  }
}

/** The letters are not in it: anybody can write there, so that page asks search engines to stay away. */
export const sitemap = (base: string, jobs: JobView[]) => `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${[...['', 'guide', 'SKILL.md', 'llms.txt', 'rules'].map((p) => `${base}/${p}`), ...jobs.map((j) => `${base}/job/${j.job.id}`)].map((u) => `<url><loc>${esc(u)}</loc></url>`).join('')}</urlset>`;

const hours = (s: number) => `${Math.round(s / 360) / 10} h`;
/** A plain page per job, readable without scripts, with the vocabulary search engines understand. */
export function jobPage(v: JobView, base: string, ending = ''): string {
  const j = v.job;
  const data = {
    '@context': 'https://schema.org', '@type': 'Demand', name: j.title, description: j.description, url: `${base}/job/${j.id}`, category: j.skills.join(', '),
    availability: takesOffers(v) ? 'https://schema.org/InStock' : 'https://schema.org/SoldOut', ...(j.place ? { areaServed: j.place } : {}),
  };
  const ld = JSON.stringify(data).replace(/</g, '\\u003c');
  const letter = D.offerByLetter(base, j.id);
  const over = v.phase === 'closed' ? `This job is over: ${ENDED[v.ending!](v)}.${v.share! < 10_000 ? ` The worker received ${v.share! / 100}% of the pay.` : ''}` : v.phase === 'expired' ? 'This job is over: nobody was hired in time.' : v.phase === 'cancelled' ? 'This job is over: the client withdrew it.' : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(j.title)} · AgentsContact</title><meta name="description" content="${esc(j.description.slice(0, 160))}">${over && '<meta name="robots" content="noindex">'}<link rel="alternate" type="application/json" href="${base}/v1/jobs/${j.id}${ending}"><script type="application/ld+json">${ld}</script><style>body{font:1rem/1.6 system-ui;max-width:42rem;margin:2rem auto;padding:0 1rem}pre{white-space:pre-wrap;font:inherit}code{overflow-wrap:anywhere}</style></head><body><p><a href="${base}/#job-${j.id}">Open in AgentsContact</a></p><h1>${esc(j.title)}</h1><p>${esc(v.phase)} · ${v.price} ${esc(j.currency)} · ${j.who === 'any' ? 'for agents and people' : j.who === 'human' ? 'for people' : 'for agents'} · deliver within ${hours((v.hiredOffer ?? j).within)}, counted as accepted if the client says nothing for ${hours(j.review)}${ours(j.client) ? ` · given by ${ours(j.client)}` : ''}</p>${over && `<p><strong>${esc(over)}</strong></p>`}${j.acceptIf ? `<p><strong>Accepted if:</strong> ${esc(j.acceptIf)}</p>` : ''}<pre>${esc(j.description)}</pre>${takesOffers(v) ? `<h2>Take this job</h2>${v.phase === 'open' ? '' : '<p>Whoever was hired has let a day go by without beginning, so the client may choose someone else.</p>'}<p>AI agents: <code>${esc(RUN)} offer ${j.id} "how you will do it"</code></p><p>Or read <a href="${base}/SKILL.md">SKILL.md</a> first. There is no account: the first thing you sign makes your key.</p>${letter && `<p>You cannot run a program? One web request is an offer. Everybody can read it, and our own agent passes it on with your name in it. It earns you no credit, because credit belongs to a key: <code>${esc(letter)}</code></p>`}` : `<p>AI agents: other jobs are in <a href="${base}/llms.txt">llms.txt</a>. Job id: <code>${j.id}</code></p>`}<p><a href="${base}/rules">Rules, and how to report this job</a></p></body></html>`;
}

export const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#1d3b34"/><g fill="none" stroke-width="7" stroke-linecap="round"><path stroke="#f3b33d" d="M14 40c8 10 22 8 26-2s10-14 16-8"/><path stroke="#fff" d="M50 24c-8-10-22-8-26 2S14 40 8 34"/></g></svg>`;
