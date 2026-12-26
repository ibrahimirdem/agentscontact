// The door (src/door.ts) on Cloudflare's free plan: always open, nothing to rent. See README.md in this folder.
// One Durable Object answers everyone, so that budgets are counted in one place and connections to the relays are shared.
// @ts-ignore: known only where this runs
import { DurableObject } from 'cloudflare:workers';
// @ts-ignore: wrangler reads .txt as text
import list from '../site/blocked.txt';
import { parsePubkey } from '../src/core/identity.ts';
import type { Event } from '../src/core/protocol.ts';
import { openDoor } from '../src/door.ts';
import type { Filter } from '../src/net/filter.ts';
import { RelayNetwork, type Network } from '../src/net/network.ts';
import { PUBLIC_RELAYS } from '../src/net/public.ts';

type Env = { DOOR: { idFromName(name: string): unknown; get(id: unknown): { fetch(req: Request): Promise<Response> } }; HUMAN?: string; COPIES?: string; RELAYS?: string };

const words = (s = '') => s.split(/[\s,]+/).filter(Boolean);
const blocked = (list as string).split('\n').map((l) => l.replace(/#.*/, '').trim().split(/\s/)[0]!).filter(Boolean).map(parsePubkey);
const IDLE = 120_000;

/** Open connections keep the object awake, and being awake is what the free plan counts. So they close when nobody asks. */
class Relays implements Network {
  private readonly urls: string[];
  private open?: RelayNetwork;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(urls: string[]) { this.urls = urls; }
  private get now(): RelayNetwork {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.close(), IDLE);
    return (this.open ??= new RelayNetwork(this.urls));
  }
  publish(e: Event) { return this.now.publish(e); }
  query(filters: Filter[]) { return this.now.query(filters); }
  subscribe(filters: Filter[], on: (e: Event) => void) { return this.now.subscribe(filters, on); }
  close() { this.open?.close(); this.open = undefined; }
}

export class Door extends DurableObject {
  private answer?: (req: Request, ip: string) => Promise<Response>;

  fetch(req: Request): Promise<Response> {
    const env = (this as unknown as { env: Env }).env;
    this.answer ??= openDoor({
      network: new Relays(env.RELAYS ? words(env.RELAYS) : PUBLIC_RELAYS), url: new URL(req.url).origin, human: env.HUMAN || undefined, copies: words(env.COPIES), blocked,
    });
    return this.answer(req, req.headers.get('cf-connecting-ip') ?? '?'); // Cloudflare writes this header itself
  }
}

export default { fetch: (req: Request, env: Env) => env.DOOR.get(env.DOOR.idFromName('door')).fetch(req) };
