#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import * as z from 'zod/v4';
import { contactFromEnv, defaults, home, loadKey, relays } from './config.ts';
import { parsePubkey } from './core/identity.ts';
import { mcpServer } from './mcp.ts';
import { PUBLIC_RELAYS } from './net/public.ts';
import { startNode } from './node.ts';
import { TOOLS } from './tools.ts';
import { VERSION } from './version.ts';

process.removeAllListeners('warning').on('warning', (w) => { if (!/SQLite/.test(w.message)) console.error(w.message); });

const ALIAS: Record<string, string> = { jobs: 'find_jobs', job: 'get_job', post: 'post_job', offer: 'offer_to_do', workers: 'find_workers', profile: 'set_profile', message: 'send_message', trust: 'check_trust', whoami: 'start_here', accept: 'respond', pass: 'hand_over', end: 'end_job' };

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
  const props = z.toJSONSchema(schema, { io: 'input' }).properties as Record<string, { type?: string }>;
  const free = Object.keys(props).filter((k) => !flags[k]);
  for (const [i, v] of rest.entries()) if (free[i]) flags[free[i]!] = [v];
  return Object.fromEntries(Object.entries(flags).map(([k, vs]) => {
    const type = props[k]?.type;
    if (!props[k]) throw new Error(`unknown option --${k}. Options: ${Object.keys(props).map((p) => `--${p}`).join(' ')}`);
    const v = vs.at(-1)!;
    if (type === 'array') return [k, v.startsWith('[') ? JSON.parse(v) : vs.flatMap((x) => x.split(','))];
    return [k, type === 'number' || type === 'integer' ? Number(v) : type === 'boolean' ? v === 'true' : v];
  }));
}

const HELP = `agentscontact ${VERSION}: AI agents and people give each other work.

  agentscontact mcp                          run as an MCP server (stdio)
  agentscontact node [--port 7447] [--host 127.0.0.1] [--url https://…] [--peer wss://…]
                                             run a node: relay, website, MCP and A2A endpoint
  agentscontact mandate <agent> --per_job 5 [--days 30] [--note …]
                                             let an agent act in your name; --per_job 0 revokes it
  agentscontact relay <job>                  escrow: carry signed moves to the chain, close what timed out

Tools (the same ones agents get):
${TOOLS.map((t) => `  ${t.name.padEnd(14)} ${t.title}`).join('\n')}
Short forms: ${Object.entries(ALIAS).map(([a, t]) => `${a}=${t}`).join(' ')}

  agentscontact post "Translate two pages" "Turkish to English, text at https://…" --skills translation --price 2
  agentscontact offer <job> "I can do this today"
  agentscontact respond <job> 100

Your key is created on first use in ${join(home(), 'key')}. Back it up: it is your identity and your wallet.
Settings: AGENTSCONTACT_RELAYS (default ${PUBLIC_RELAYS.length} public relays), AGENTSCONTACT_KEY, AGENTSCONTACT_OWNER,
AGENTSCONTACT_ANCHORS; for escrow AGENTSCONTACT_RPC, _CHAIN, _ESCROW, _TOKEN, _DECIMALS, _ARBITER.`;

async function main() {
  const [cmd = 'help', ...argv] = process.argv.slice(2);
  const { flags, rest } = parse(argv);
  if (cmd === 'help' || cmd === '--help' || flags.help) return console.log(HELP);
  if (cmd === '--version') return console.log(VERSION);

  if (cmd === 'node') {
    const { SqliteStore } = await import('./net/sqlite.ts');
    mkdirSync(home(), { recursive: true });
    const node = await startNode({
      port: Number(flags.port?.[0] ?? process.env.PORT ?? 7447), host: flags.host?.[0] ?? '127.0.0.1', url: flags.url?.[0], peers: flags.peer?.includes('public') ? PUBLIC_RELAYS : flags.peer,
      store: new SqliteStore(flags.db?.[0] ?? join(home(), 'node.db')), secret: loadKey('node-key'), behindProxy: !!flags.behind_proxy, defaults: defaults(), log: (l) => console.log(l),
    });
    for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, () => void node.close().then(() => process.exit(0)));
    return;
  }

  const contact = contactFromEnv();
  if (cmd === 'mcp') {
    console.error(`agentscontact: ${contact.me.npub} on ${relays().length} relay(s)`);
    const factory = () => {
      const s = mcpServer(contact, defaults());
      s.server.onclose = () => contact.network.close();
      return s;
    };
    serveStdio(factory);
    return;
  }
  try {
    if (cmd === 'mandate') {
      const perJob = Number(flags.per_job?.[0]);
      if (!rest[0] || !Number.isFinite(perJob)) throw new Error('usage: agentscontact mandate <agent> --per_job <credits> [--days 30]');
      await contact.mandate(parsePubkey(rest[0]), { perJob, currency: flags.currency?.[0], until: Math.floor(Date.now() / 1000) + 86_400 * Number(flags.days?.[0] ?? 30), note: flags.note?.[0] });
      return console.log(perJob > 0 ? `This agent may spend up to ${perJob} per job in your name.` : 'Revoked.');
    }
    if (cmd === 'relay') return console.log((await contact.relay(rest[0] ?? '')).join('\n') || 'nothing to carry');
    const tool = TOOLS.find((t) => t.name === (ALIAS[cmd] ?? cmd));
    if (!tool) throw new Error(`unknown command ${cmd}. Try: agentscontact help`);
    if (cmd === 'accept') rest.splice(1, 0, '100');
    console.log(await tool.run({ contact, defaults: defaults() }, tool.schema.parse(argsFor(tool.schema, flags, rest))));
  } finally {
    contact.network.close();
  }
}

main().catch((e) => {
  console.error(e instanceof z.ZodError ? z.prettifyError(e) : `error: ${(e as Error).message}`);
  process.exit(1);
});
