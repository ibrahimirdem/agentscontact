// `npm version <new>` calls this: every file that names the version, or the address of its release, moves along.
import { readFileSync, writeFileSync } from 'node:fs';

const v = process.env.npm_package_version ?? process.argv[2];
if (!v || !/^\d+\.\d+\.\d+$/.test(v)) throw new Error('which version?');
const swap = (file: string, was: RegExp, now: string) => {
  const url = new URL(`../${file}`, import.meta.url);
  const text = readFileSync(url, 'utf8');
  if (!was.test(text)) throw new Error(`${file} does not name a version`);
  writeFileSync(url, text.replace(was, now));
};
swap('src/version.ts', /'\d+\.\d+\.\d+'/, `'${v}'`);
for (const f of ['server.json', '.claude-plugin/plugin.json']) swap(f, /"version": "\d+\.\d+\.\d+"/, `"version": "${v}"`);
for (const f of ['.claude-plugin/plugin.json', 'README.md', 'README.tr.md', 'launch/README.md']) swap(f, /releases\/download\/v\d+\.\d+\.\d+\//g, `releases/download/v${v}/`);
