// The files agents read are written from the same source as the tools, so they cannot disagree with them.
import { writeFileSync } from 'node:fs';
import { llmsTxt, skillMd } from '../src/discovery.ts';

const LOCAL = 'http://127.0.0.1:7447';
writeFileSync(new URL('../llms.txt', import.meta.url), llmsTxt(LOCAL));
writeFileSync(new URL('../SKILL.md', import.meta.url), skillMd(LOCAL));
