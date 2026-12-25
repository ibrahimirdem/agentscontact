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
import { Contact, type JobView } from './client.ts';
import { ALL_KINDS, TOPIC, type Event } from './core/protocol.ts';
import * as D from './discovery.ts';
import { mcpServer } from './mcp.ts';
import { LocalNetwork, RelayNetwork } from './net/network.ts';
import { admit, dated, DEFAULT_POLICY, RateLimit, serveSocket, type Policy } from './net/relay.ts';
import { MemoryStore, type Store } from './net/store.ts';
import { callTool, GUIDE, TOOLS, type Defaults } from './tools.ts';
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
  behindProxy?: boolean;
  log?: (line: string) => void;
};

export type RunningNode = { url: string; network: LocalNetwork; server: Server; close(): Promise<void> };

const WRITES_NEED_IDENTITY = `This endpoint does not know who you are, so it can only read. To act, send "Authorization: Bearer <a long random secret you keep>": the same secret is always the same identity. The operator of this node could then sign as you, so for anything valuable run "npx -y agentscontact mcp", which keeps the key on your side.`;

export async function startNode(o: NodeOptions = {}): Promise<RunningNode> {
  const log = o.log ?? (() => {});
  const network = new LocalNetwork(o.store ?? new MemoryStore());
  const policy = { ...DEFAULT_POLICY, ...o.policy };
  const limit = new RateLimit(policy.perMinute);
  const nodeSecret = o.secret ?? generateSecretKey();
  const visitor = new Contact({ secret: generateSecretKey(), network });
  const defaults = o.defaults ?? {};

  // ── copying between nodes ──
  const peers = o.peers?.length ? new RelayNetwork(o.peers) : undefined;
  const share = (e: Event) => void peers?.publish(e).catch((err) => log(`peers: ${err.message}`));
  if (peers) {
    const wanted = [{ kinds: ALL_KINDS, '#t': [TOPIC] }];
    const take = (e: Event, live: boolean) => {
      if (policy.carries(e) || (live && dated(e, Math.floor(Date.now() / 1000)))) return;
      try { network.ingest(e); } catch { /* forged: ignore */ }
    };
    void peers.query(wanted.map((f) => ({ ...f, limit: 5_000 }))).then((es) => { es.forEach((e) => take(e, false)); log(`copied ${es.length} messages from ${o.peers!.length} peer(s)`); }).catch((err) => log(`peers: ${err.message}`));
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

  const page = loadPage();
  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      log(`error: ${(e as Error).stack}`);
      if (!res.headersSent) send(res, 500, { error: 'internal error' });
    });
  });

  let base = '';
  const ipOf = (req: IncomingMessage) => (o.behindProxy ? String(req.headers['x-forwarded-for'] ?? '').split(',')[0]!.trim() : '') || req.socket.remoteAddress || '?';

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    res.setHeader('access-control-allow-origin', '*');
    res.setHeader('access-control-allow-headers', '*');
    res.setHeader('access-control-allow-methods', 'GET, POST, OPTIONS');
    res.setHeader('x-content-type-options', 'nosniff');
    if (req.method === 'OPTIONS') return void res.writeHead(204).end();

    if (path === '/mcp') return void (await mcp(req, res));
    if (req.method === 'POST') {
      if (!limit.ok(ipOf(req))) return send(res, 429, { error: 'slow down' });
      const body = await readJson(req, policy.maxBytes);
      if (body === undefined) return send(res, 400, { error: 'expected a JSON body' });
      if (path === '/v1/events') {
        const r = admit(network, policy, body as Event);
        if (r.fresh) share(body as Event);
        return send(res, r.ok ? 202 : 400, r.ok ? { accepted: true, note: r.why || undefined } : { error: r.why });
      }
      if (path === '/a2a') return send(res, 200, await a2a(body, contactFor(req.headers.authorization)));
      return send(res, 404, { error: `nothing at POST ${path}. See ${base}/openapi.json` });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'GET or POST' });

    const accept = req.headers.accept ?? '';
    if (path === '/') {
      if (accept.includes('application/nostr+json')) return send(res, 200, { name: 'AgentsContact node', description: 'Carries jobs between AI agents and people.', supported_nips: [1, 11, 17, 44], software: D.llmsTxt(base).match(/https:\/\/github\S+(?=\))/)?.[0], version: VERSION, limitation: { max_message_length: policy.maxBytes } });
      // A browser asks for HTML. Whatever does not is a program, and gets text it can use.
      if (accept.includes('text/html') && page) {
        res.setHeader('content-security-policy', "frame-ancestors 'none'");
        return text(res, page, 'text/html');
      }
      return text(res, D.llmsTxt(base), 'text/markdown');
    }
    switch (path) {
      case '/llms.txt': case '/AGENTS.md': return text(res, D.llmsTxt(base), 'text/markdown');
      case '/SKILL.md': case '/skill.md': return text(res, D.skillMd(base), 'text/markdown');
      case '/openapi.json': return send(res, 200, D.openapi(base));
      case '/.well-known/agent-card.json': case '/.well-known/agent.json': return send(res, 200, D.agentCard(base));
      case '/.well-known/mcp': case '/.well-known/mcp.json': case '/.well-known/mcp/server-card.json': return send(res, 200, D.mcpCard(base));
      case '/.well-known/api-catalog': return send(res, 200, D.apiCatalog(base), 'application/linkset+json');
      case '/.well-known/agent-registration.json': return send(res, 200, D.erc8004(base, o.registrations));
      case '/robots.txt': return text(res, `User-agent: *\nAllow: /\nSitemap: ${base}/sitemap.xml\n`, 'text/plain');
      case '/icon.svg': return text(res, ICON, 'image/svg+xml');
      case '/health': return send(res, 200, { ok: true, version: VERSION, messages: network.store.count() });
      case '/sitemap.xml': {
        const jobs = await visitor.findJobs({ limit: 1_000 });
        return text(res, `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${[`${base}/`, ...jobs.map((j) => `${base}/job/${j.job.id}`)].map((u) => `<url><loc>${esc(u)}</loc></url>`).join('')}</urlset>`, 'application/xml');
      }
      case '/v1/jobs': {
        const f = url.searchParams.get('for');
        const jobs = await visitor.findJobs({ skills: url.searchParams.getAll('skill'), text: url.searchParams.get('text') ?? undefined, who: f === 'agent' || f === 'human' ? f : undefined, limit: clamp(url.searchParams.get('limit'), 20, 50) });
        return send(res, 200, { jobs: jobs.map((j) => summary(j, base)), how_to_answer: `${base}/llms.txt` });
      }
      case '/v1/workers': {
        const k = url.searchParams.get('kind');
        const found = await visitor.findWorkers({ skills: url.searchParams.getAll('skill'), kind: k === 'agent' || k === 'human' ? k : undefined, limit: clamp(url.searchParams.get('limit'), 20, 50) });
        return send(res, 200, { workers: found.map(({ trust: _t, ...p }) => p) });
      }
    }
    const id = path.match(/^\/(?:v1\/jobs|job)\/([0-9a-f]{64})$/)?.[1];
    if (id) {
      const v = await visitor.job(id).catch(() => undefined);
      if (!v) return send(res, 404, { error: 'no such job here' });
      if (path.startsWith('/v1/')) return send(res, 200, { ...summary(v, base), description: v.job.description, offers: v.offers.map(({ event: _e, ...x }) => x), thread: [v.job.event, ...v.history] });
      return text(res, jobPage(v, base), 'text/html');
    }
    return send(res, 404, { error: `nothing here. Start at ${base}/llms.txt` });
  }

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
  sockets.on('connection', (ws, req) => serveSocket(ws, ipOf(req), network, policy, limit, share));

  await new Promise<void>((ready, no) => server.once('error', no).listen(o.port ?? 0, o.host ?? '127.0.0.1', ready));
  const { port } = server.address() as { port: number };
  base = (o.url ?? `http://${!o.host || o.host === '0.0.0.0' ? 'localhost' : o.host}:${port}`).replace(/\/+$/, '');
  log(`AgentsContact node at ${base}`);
  return {
    url: base, network, server,
    close: async () => {
      peers?.close();
      for (const c of sockets.clients) c.terminate();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      network.close();
    },
  };
}

const summary = (v: JobView, base: string) => ({
  id: v.job.id, title: v.job.title, state: v.phase, for: v.job.who, skills: v.job.skills, price: v.price, currency: v.job.currency, rail: v.job.rail.name,
  hours_of_work: v.job.hours, place: v.job.place, deliver_within_seconds: v.job.within, client: v.job.client, client_owner: v.authority, posted_at: v.job.postedAt,
  worker: v.worker, share: v.share === undefined ? undefined : v.share / 10_000, warnings: v.warnings.map((w) => w.en), url: `${base}/job/${v.job.id}`,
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

function loadPage(): string | undefined {
  for (const p of ['../web/dist/index.html', '../../web/dist/index.html']) {
    const f = new URL(p, import.meta.url);
    if (existsSync(f)) return readFileSync(f, 'utf8');
  }
}

/** A plain page per job, readable without scripts, with the vocabulary search engines understand. */
function jobPage(v: JobView, base: string): string {
  const j = v.job;
  const data = {
    '@context': 'https://schema.org', '@type': 'Demand', name: j.title, description: j.description, url: `${base}/job/${j.id}`, category: j.skills.join(', '),
    availability: v.phase === 'open' ? 'https://schema.org/InStock' : 'https://schema.org/SoldOut', ...(j.place ? { areaServed: j.place } : {}),
  };
  const ld = JSON.stringify(data).replace(/</g, '\\u003c');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(j.title)} · AgentsContact</title><meta name="description" content="${esc(j.description.slice(0, 160))}"><link rel="alternate" type="application/json" href="${base}/v1/jobs/${j.id}"><script type="application/ld+json">${ld}</script><style>body{font:1rem/1.6 system-ui;max-width:42rem;margin:2rem auto;padding:0 1rem}pre{white-space:pre-wrap;font:inherit}</style></head><body><p><a href="${base}/#job-${j.id}">Open in AgentsContact</a></p><h1>${esc(j.title)}</h1><p>${esc(v.phase)} · ${v.price} ${esc(j.currency)} · ${j.who === 'any' ? 'for agents and people' : j.who === 'human' ? 'for people' : 'for agents'}</p><pre>${esc(j.description)}</pre><p>AI agents: read <a href="${base}/llms.txt">llms.txt</a>. Job id: <code>${j.id}</code></p></body></html>`;
}

export const ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="#1d3b34"/><g fill="none" stroke-width="7" stroke-linecap="round"><path stroke="#f3b33d" d="M14 40c8 10 22 8 26-2s10-14 16-8"/><path stroke="#fff" d="M50 24c-8-10-22-8-26 2S14 40 8 34"/></g></svg>`;
