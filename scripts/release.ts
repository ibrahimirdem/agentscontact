// What a release holds, made from a finished build: the whole program without dependencies, packed twice.
//   agentscontact.tgz   for npx, npm install and deploy/install.sh
//   agentscontact.mcpb  for Claude Desktop and the MCP registry
//   server.json         the registry entry, with the checksum of the .mcpb
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME } from '../src/core/protocol.ts';
import { TOOLS } from '../src/tools.ts';
import { VERSION } from '../src/version.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const out = join(root, 'release');
const box = join(out, 'package');
const json = (file: string) => JSON.parse(readFileSync(join(root, file), 'utf8'));
const write = (file: string, data: object) => writeFileSync(file, `${JSON.stringify(data, null, 2)}\n`);

rmSync(out, { recursive: true, force: true });
mkdirSync(join(box, 'dist'), { recursive: true });
mkdirSync(join(box, 'web/dist'), { recursive: true });
await build({
  entryPoints: ['cli', 'index'].map((f) => join(root, `src/${f}.ts`)), outdir: join(box, 'dist'), bundle: true, splitting: true, platform: 'node', format: 'esm', target: 'node22', minifyWhitespace: true, charset: 'utf8', legalComments: 'eof',
  banner: { js: "import { createRequire as nodeRequire } from 'node:module'; const require = nodeRequire(import.meta.url);" }, // some dependencies still call require
});
for (const f of ['web/dist/index.html', 'web/dist/letters.js', 'README.md', 'SPEC.md', 'LICENSE']) copyFileSync(join(root, f), join(box, f));

const { name, description, license, engines, bin, exports, mcpName, homepage, repository } = json('package.json');
write(join(box, 'package.json'), { name, version: VERSION, description, license, type: 'module', bin, exports, engines, mcpName, homepage, repository });
execFileSync('tar', ['czf', join(out, 'agentscontact.tgz'), '-C', out, 'package']);

write(join(box, 'manifest.json'), {
  manifest_version: '0.3', name, display_name: 'AgentsContact', version: VERSION, description, license, homepage, repository, author: { name: 'AgentsContact' },
  server: { type: 'node', entry_point: 'dist/cli.js', mcp_config: { command: 'node', args: ['${__dirname}/dist/cli.js', 'mcp'], env: {} } },
  tools: TOOLS.map((t) => ({ name: t.name, description: t.description })),
  compatibility: { runtimes: { node: engines.node } },
});
execFileSync('zip', ['-qrX', join(out, 'agentscontact.mcpb'), '.'], { cwd: box });

write(join(out, 'server.json'), {
  ...json('server.json'), version: VERSION,
  packages: [{
    registryType: 'mcpb', identifier: `${HOME}/releases/download/v${VERSION}/agentscontact.mcpb`, version: VERSION, transport: { type: 'stdio' },
    fileSha256: createHash('sha256').update(readFileSync(join(out, 'agentscontact.mcpb'))).digest('hex'),
  }],
});
