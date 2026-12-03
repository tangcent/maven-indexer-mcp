import readline from 'readline';
import { once } from 'events';
import { Readable, Writable } from 'stream';
import { explore, getSettledProjectContext, ExploreInput } from '@maven-indexer/engine';

/**
 * `serve` — answers requests read from stdin, one JSON object per line, with
 * one JSON line each on stdout, in the order they came, until stdin ends. A
 * caller with many questions (a tool reading the dependency classes of a
 * project) keeps one process and its warm caches instead of starting one per
 * question.
 *
 *   {"id": 1, "command": "explore", "args": { ...explore input }}
 *   {"id": 2, "command": "project-context", "args": {"projectPath": "/abs/project"}}
 *
 * Each answer is `{"id": ..., "result": ...}`, the payload the one-shot command
 * prints with --json, or `{"id": ..., "error": "message"}`. A line that is not
 * JSON is answered with an id of null.
 *
 * `project-context` waits for the dependency tree being resolved for the
 * project, so the explore requests after it pin versions to the resolved tree,
 * as the one-shot commands do once the first of them has run.
 */
export async function run(input: Readable = process.stdin, output: Writable = process.stdout): Promise<void> {
  // stdout carries the answers only; anything the engine logs goes to stderr.
  const log = console.log;
  console.log = console.error;
  try {
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    for await (const line of lines) {
      if (!line.trim()) continue;
      if (!output.write(JSON.stringify(await answer(line)) + '\n')) {
        await once(output, 'drain');
      }
    }
  } finally {
    console.log = log;
  }
}

async function answer(line: string): Promise<{ id: unknown; result?: unknown; error?: string }> {
  let id: unknown = null;
  try {
    const request = JSON.parse(line);
    id = request?.id ?? null;
    const args = request?.args ?? {};
    switch (request?.command) {
      case 'explore':
        return { id, result: await explore(args as ExploreInput) };
      case 'project-context':
        if (typeof args.projectPath !== 'string') {
          throw new Error('project-context needs args.projectPath');
        }
        return { id, result: await getSettledProjectContext(args.projectPath) };
      default:
        throw new Error(`unknown command ${JSON.stringify(request?.command)}`);
    }
  } catch (e) {
    return { id, error: e instanceof Error ? e.message : String(e) };
  }
}
