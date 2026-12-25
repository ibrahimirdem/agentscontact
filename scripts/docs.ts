// The skill file agents read is written from the same source as the tools, so the two cannot disagree.
import { mkdirSync, writeFileSync } from 'node:fs';
import { skillMd } from '../src/discovery.ts';

const dir = new URL('../skills/agentscontact/', import.meta.url);
mkdirSync(dir, { recursive: true });
writeFileSync(new URL('SKILL.md', dir), skillMd());
