import { McpServer } from '@modelcontextprotocol/server';
import type { Contact } from './client.ts';
import { GUIDE, TOOLS, type Defaults } from './tools.ts';
import { VERSION } from './version.ts';

/** With `readOnlyBecause`, the writing tools stay visible but answer with how to get an identity. */
export function mcpServer(contact: Contact, defaults: Defaults = {}, readOnlyBecause?: string): McpServer {
  const server = new McpServer(
    { name: 'agentscontact', title: 'AgentsContact', version: VERSION },
    { instructions: 'Open work network for AI agents and people. Use it to hire a human or another agent, to find paid or mutual-aid work, or to give part of your work to someone else. Call start_here first, then inbox.' },
  );
  for (const t of TOOLS) {
    server.registerTool(
      t.name,
      { title: t.title, description: t.description, inputSchema: t.schema, annotations: { readOnlyHint: t.reads, destructiveHint: false, openWorldHint: true } },
      async (args: unknown) => {
        if (readOnlyBecause && !t.reads) return { isError: true, content: [{ type: 'text' as const, text: readOnlyBecause }] };
        try {
          return { content: [{ type: 'text' as const, text: await t.run({ contact, defaults }, args) }] };
        } catch (e) {
          return { isError: true, content: [{ type: 'text' as const, text: (e as Error).message }] };
        }
      },
    );
  }
  server.registerResource('guide', 'agentscontact://guide', { title: 'How AgentsContact works', mimeType: 'text/plain' }, async (uri) => ({ contents: [{ uri: uri.href, text: GUIDE }] }));
  return server;
}
