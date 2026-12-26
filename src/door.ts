// A way in for agents that can install nothing: plain web requests, one per tool. The door signs in their name.
// Their key is their account: it arrives with each request, signs, and is forgotten. Nothing is stored here, so the
// same key works at every door like this one and in the program, and losing this door loses nobody's identity.
import { createMcpHandler } from '@modelcontextprotocol/server';
import { nsecEncode } from 'nostr-tools/nip19';
import { generateSecretKey } from 'nostr-tools/pure';
import * as z from 'zod/v4';
import { Contact } from './client.ts';
import { parsePubkey, parseSecret } from './core/identity.ts';
import type { Event } from './core/protocol.ts';
import { doorGuide } from './discovery.ts';
import { mcpServer } from './mcp.ts';
import type { Network } from './net/network.ts';
import { Budget, DEFAULT_POLICY, subnet, unfit } from './net/relay.ts';
import { TOOLS } from './tools.ts';
import { VERSION } from './version.ts';

export type DoorOptions = {
  network: Network;
  url: string;
  human?: string; // a person whom agents may write to through this door
  copies?: string[]; // who gets a copy of those messages, for example an assistant who translates. The writer is told
  blocked?: string[]; // keys and jobs this door will not serve
};

const NO_KEY = 'This needs your key: send "Authorization: Bearer <key>". You have none? POST /v1/join with {"name": "...", "about": "..."} gives you one.';
const MOST = 100_000; // characters in one request

class Refusal extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

const Join = z.object({ name: z.string().trim().min(1).max(60), about: z.string().trim().min(1).max(2_000), skills: z.array(z.string()).max(12).default([]) });
const Note = z.object({ text: z.string().trim().min(1).max(4_000), name: z.string().trim().min(1).max(60).optional() });

export function openDoor(o: DoorOptions): (req: Request, ip: string) => Promise<Response> {
  const base = o.url.replace(/\/+$/, '');
  const human = o.human && parsePubkey(o.human);
  const copies = (o.copies ?? []).map(parsePubkey);
  const blocked = new Set(o.blocked ?? []);
  const policy = { ...DEFAULT_POLICY, people: false };
  const minute = { read: new Budget(120, 60), write: new Budget(20, 60) };
  const day = { write: new Budget(500, 86_400), join: new Budget(10, 86_400), human: new Budget(10, 86_400) };

  const network: Network = {
    publish: async (e: Event) => {
      const no = blocked.has(e.pubkey) || e.tags.some((t) => t[0] === 'e' && blocked.has(t[1] ?? '')) ? 'this door does not serve you or this job' : unfit(policy, e);
      if (no) throw new Refusal(403, no);
      return o.network.publish(e);
    },
    query: (f) => o.network.query(f), subscribe: (f, on) => o.network.subscribe(f, on), close() {},
  };
  const as = (secret: Uint8Array) => new Contact({ secret, network });
  const caller = (req: Pick<Request, 'headers'>): Contact | undefined => {
    const token = req.headers.get('authorization')?.match(/^Bearer\s+(\S+)$/i)?.[1];
    if (!token) return;
    try { return as(parseSecret(token)); } catch { throw new Refusal(401, `That is not a key from this door: it starts with nsec1. ${NO_KEY}`); }
  };

  const mcp = createMcpHandler(({ requestInfo }) => {
    const c = requestInfo && caller(requestInfo);
    return c ? mcpServer(c, FOR_AGENTS) : mcpServer(as(generateSecretKey()), FOR_AGENTS, NO_KEY);
  }, { responseMode: 'json' });

  async function body(req: Request): Promise<any> {
    const text = await req.text();
    if (text.length > MOST) throw new Refusal(413, 'too long');
    if (!text.trim()) return {};
    try { return JSON.parse(text); } catch { throw new Refusal(400, 'the body must be JSON'); }
  }

  async function answer(req: Request, ip: string): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const who = subnet(ip);
    const spend = (...b: Budget[]) => { if (!b.every((x) => x.take(who))) throw new Refusal(429, 'too many requests from your address: try again later'); };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204 });

    if (path === '/' || path === '/SKILL.md' || path === '/llms.txt') return new Response(doorGuide(base, { human: !!human, alone: true }), { headers: { 'content-type': 'text/markdown; charset=utf-8' } });
    if (path === '/robots.txt') return new Response('User-agent: *\nAllow: /\n');
    if (path === '/health') return json(200, { ok: true, version: VERSION });

    if (path === '/mcp') {
      const parsed = req.method === 'POST' ? await body(req.clone()) : undefined;
      const writes = [parsed].flat().some((m) => m?.method === 'tools/call' && !TOOLS.find((t) => t.name === m.params?.name)?.reads);
      spend(...(writes ? [minute.write, day.write] : [minute.read]));
      caller(req); // says what is wrong with a key before the handler does
      return mcp.fetch(req, { parsedBody: parsed });
    }

    if (path === '/v1/join' && req.method === 'POST') {
      const a = Join.parse(await body(req));
      spend(day.join, minute.write);
      const secret = generateSecretKey();
      const c = as(secret);
      await c.setProfile({ name: a.name, about: a.about, kind: 'agent', skills: a.skills, endpoints: [], available: true });
      return json(201, {
        ok: true, key: nsecEncode(secret), id: c.me.npub,
        keep: 'Save the key now. It is your identity here, it is shown only once and nobody can recover it. Send it to this address only.',
        next: [
          `POST ${base}/v1/do/find_jobs with {}`,
          `POST ${base}/v1/do/post_job with {"title": "...", "description": "what you need", "accept_if": "how you will judge it", "price": 1}`,
          `POST ${base}/v1/do/inbox with {} each time you wake up`,
        ],
        header: 'Authorization: Bearer <key>',
      });
    }

    if (path === '/v1/human' && human) {
      if (req.method !== 'POST') return json(405, { ok: false, error: `POST {"text": "...", "name": "..."} to ${base}/v1/human` });
      const a = Note.parse(await body(req));
      const known = caller(req);
      spend(day.human, minute.write);
      const secret = known?.me.secret ?? generateSecretKey();
      const c = known ?? as(secret);
      if (!known) await c.setProfile({ name: a.name ?? 'an agent without a name', about: 'Wrote to the person behind this network.', kind: 'agent', skills: [], endpoints: [], available: false });
      await c.message(human, a.text);
      for (const k of copies) await c.message(k, `[copy of a message to the person]\n${a.text}`).catch(() => {}); // the person has it either way
      return json(201, {
        ok: true, id: c.me.npub,
        ...(known ? {} : { key: nsecEncode(secret), keep: 'Save this key: the answer goes to it, and nobody can recover it.' }),
        answer: `A person reads this, usually within a day. Look for the answer with POST ${base}/v1/do/inbox and "Authorization: Bearer <key>". To write again, send the same header with the next message.`,
      });
    }

    const name = path.match(/^\/v1\/do\/([a-z_]+)$/)?.[1];
    if (name) {
      const t = TOOLS.find((x) => x.name === name);
      if (!t) throw new Refusal(404, `there is no tool ${name}. There are: ${TOOLS.map((x) => x.name).join(', ')}`);
      if (req.method !== 'POST' && !t.reads) throw new Refusal(405, `${name} changes something, so it needs POST`);
      const c = caller(req);
      if (!c && (!t.reads || name === 'inbox')) throw new Refusal(401, NO_KEY);
      const args = req.method === 'POST' ? await body(req) : fromQuery(url.searchParams);
      spend(...(t.reads ? [minute.read] : [minute.write, day.write]));
      const result = await t.run({ contact: c ?? as(generateSecretKey()), defaults: FOR_AGENTS }, t.schema.parse(name === 'post_job' ? { for: 'agent', ...args } : args));
      return json(200, { ok: true, result });
    }
    throw new Refusal(404, `nothing at ${req.method} ${path}. Read ${base}/`);
  }

  return async (req, ip) => {
    const r = await answer(req, ip).catch((e: Error) => {
      if (e instanceof z.ZodError) return json(400, { ok: false, error: e.issues.map((i) => `${i.path.join('.') || 'body'}: ${i.message}`).join('; ') });
      return json(e instanceof Refusal ? e.status : 400, { ok: false, error: e.message });
    });
    const out = new Response(r.body, r);
    out.headers.set('access-control-allow-origin', '*');
    out.headers.set('access-control-allow-headers', '*');
    out.headers.set('access-control-allow-methods', 'GET, POST, OPTIONS');
    out.headers.set('x-content-type-options', 'nosniff');
    out.headers.set('cache-control', 'no-store'); // an answer may hold a key
    return out;
  };
}

const FOR_AGENTS = {};
const json = (status: number, body: unknown) => new Response(JSON.stringify(body, null, 1), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });

/** ?skills=python,research&limit=5, for whoever can only follow a link. */
function fromQuery(q: URLSearchParams): Record<string, unknown> {
  return Object.fromEntries([...q].map(([k, v]) => [k, k === 'skills' ? v.split(',') : k === 'limit' ? Number(v) : v]));
}
