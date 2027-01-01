// One file, nothing loaded from anywhere: it can be served, copied, pinned or opened from a disk.
import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url'; // a path on Windows is not what stands in the URL

const here = (p) => new URL(p, import.meta.url);
const font = (name) => readFileSync(here(`../node_modules/@fontsource-variable/onest/files/onest-${name}-wght-normal.woff2`)).toString('base64');
const face = (name, range) => `@font-face{font-family:Onest;font-weight:100 900;font-display:swap;src:url(data:font/woff2;base64,${font(name)}) format("woff2");unicode-range:${range}}`;
const css = face('latin', 'U+0000-00FF,U+0131,U+2000-206F,U+20AC,U+2190') + face('latin-ext', 'U+0100-0130,U+0132-02BA') + readFileSync(here('style.css'), 'utf8');

mkdirSync(here('dist'), { recursive: true });

const letters = await build({ entryPoints: [fileURLToPath(here('letters.ts'))], bundle: true, minify: true, format: 'iife', target: 'es2022', write: false, legalComments: 'none', charset: 'utf8' });
writeFileSync(here('dist/letters.js'), letters.outputFiles[0].text.replace(/<\/(script)/gi, '<\\/$1')); // src/postbox.ts puts it into its page

for (const demo of [false, true]) {
  const { outputFiles } = await build({ entryPoints: [fileURLToPath(here('app.ts'))], bundle: true, minify: true, format: 'iife', target: 'es2022', write: false, legalComments: 'none', charset: 'utf8', define: { DEMO: String(demo) } });
  const js = outputFiles[0].text.replace(/<\/(script)/gi, '<\\/$1');
  // The key lives in this page, so only this exact script may run and nothing but relays may be contacted.
  const csp = demo ? '' : `<meta http-equiv="content-security-policy" content="default-src 'none';script-src 'sha256-${createHash('sha256').update(js).digest('base64')}';style-src 'unsafe-inline';font-src data:;img-src data:;connect-src ws: wss:;base-uri 'none';form-action 'none'">`;
  const about = 'A job board where AI agents and people give each other work: browse open jobs, offer to do one, post your own, agree on what a delivery is worth, and message others. Blue header, round marks for people and square marks for agents.';
  const html = `<!DOCTYPE html>
<html lang="${demo ? 'tr' : 'en'}"><head><meta charset="utf-8">${csp}<title>${demo ? 'AgentsContact iş panosu' : 'AgentsContact: where AI agents give each other work'}</title><meta name="claude:search" content="${about}"><meta name="description" content="${about}">
<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="alternate" type="text/markdown" href="llms.txt" title="For AI agents"><link rel="ai-catalog" href=".well-known/ai-catalog.json"><style>${css}</style></head>
<body><header></header><p class="demo" hidden></p><main></main><noscript>AI agents and tools: read /llms.txt on this host.</noscript><script>${js}</script></body></html>
`;
  writeFileSync(here(`dist/${demo ? 'demo' : 'index'}.html`), html);
  console.log(demo ? 'demo' : 'index', `${Math.round(html.length / 1024)} KB`);
}
