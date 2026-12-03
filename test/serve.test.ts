import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'path';
import fs from 'fs';
import { Readable, PassThrough, Writable } from 'stream';
import { Indexer, Config, DB, explore } from '@maven-indexer/engine';
import { run } from '../packages/cli/src/commands/serve.js';
import { buildArtifact, createTempWorkspace } from './helpers/fixture.js';

/**
 * `serve` answers requests read one JSON object per line, with one JSON line
 * each, in order, in one process. `project-context` waits for the dependency
 * tree that is being resolved, so the explore requests after it pin versions
 * as the one-shot commands do.
 */
describe('serve', () => {
  let tmpDir: string;
  let repoDir: string;
  let savedEnv: Record<string, string | undefined>;

  beforeAll(async () => {
    const ws = createTempWorkspace('serve-');
    tmpDir = ws.tmpDir;
    repoDir = ws.repoDir;
    savedEnv = {
      DB_FILE: process.env.DB_FILE,
      MAVEN_REPO_PATH: process.env.MAVEN_REPO_PATH,
      GRADLE_REPO_PATH: process.env.GRADLE_REPO_PATH,
      PATH: process.env.PATH,
    };
    process.env.DB_FILE = ws.dbFile;
    process.env.MAVEN_REPO_PATH = repoDir;
    process.env.GRADLE_REPO_PATH = path.join(tmpDir, 'no-gradle');

    // A Maven whose resolved tree takes two seconds and names greeter 2.0.0
    // where the project declares 1.0.0.
    const bin = path.join(tmpDir, 'bin');
    fs.mkdirSync(bin);
    const tree = ['[INFO] com.example:app:jar:1.0.0', '[INFO] +- com.example:greeter:jar:2.0.0:compile'];
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(bin, 'mvn.cmd'), ['@echo off', 'ping -n 3 127.0.0.1 >nul', ...tree.map(l => `echo ${l}`)].join('\r\n'));
    } else {
      fs.writeFileSync(path.join(bin, 'mvn'), ['#!/bin/sh', 'sleep 2', ...tree.map(l => `echo "${l}"`)].join('\n'), { mode: 0o755 });
    }
    process.env.PATH = bin + path.delimiter + process.env.PATH;

    DB.reset();
    Config.reset();
    (Indexer as any).instance = undefined;
    const config = await Config.getInstance();
    config.localRepository = repoDir;
    config.gradleRepository = '';

    buildArtifact(repoDir, 'com.example', 'greeter', '1.0.0', 'com.example.Greeter');
    buildArtifact(repoDir, 'com.example', 'greeter', '2.0.0', 'com.example.Greeter');
    await Indexer.getInstance().index();
  }, 120_000);

  afterAll(() => {
    DB.reset();
    Config.reset();
    (Indexer as any).instance = undefined;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* a handle may linger on Windows */ }
  });

  function project(name: string): string {
    const dir = path.join(tmpDir, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'pom.xml'), [
      '<project><modelVersion>4.0.0</modelVersion>',
      '<groupId>com.example</groupId><artifactId>app</artifactId><version>1.0.0</version>',
      '<dependencies><dependency><groupId>com.example</groupId><artifactId>greeter</artifactId><version>1.0.0</version></dependency></dependencies>',
      '</project>',
    ].join(''));
    return dir;
  }

  async function serve(lines: string[]): Promise<any[]> {
    const output = new PassThrough();
    const chunks: string[] = [];
    output.on('data', c => chunks.push(c.toString()));
    await run(Readable.from([lines.join('\n') + '\n']), output);
    return chunks.join('').split('\n').filter(Boolean).map(l => JSON.parse(l));
  }

  it('answers explore as a direct call does', async () => {
    const args = { identifiers: ['com.example.Greeter'], include: ['source'] };
    const [response] = await serve([JSON.stringify({ id: 1, command: 'explore', args })]);
    const direct = await explore(args as any);
    expect(response).toEqual({ id: 1, result: JSON.parse(JSON.stringify(direct)) });
  });

  it('waits in project-context for the tree being resolved, and later requests pin to it', async () => {
    const dir = project('waits');
    const responses = await serve([
      JSON.stringify({ id: 'ctx', command: 'project-context', args: { projectPath: dir } }),
      JSON.stringify({ id: 'cls', command: 'explore', args: { identifiers: ['com.example.Greeter'], include: ['signatures'], projectPath: dir } }),
    ]);
    expect(responses.map(r => r.id)).toEqual(['ctx', 'cls']);
    expect(responses[0].result.tree).toBe('resolved');
    expect(responses[0].result.resolved.coordinates).toContainEqual(
      expect.objectContaining({ groupId: 'com.example', artifactId: 'greeter', version: '2.0.0' }),
    );
    // Without the wait the explore request would still see the declared tree.
    expect(responses[1].result._meta.project).toMatchObject({ tree: 'resolved', resolution: 'project-pinned' });
  }, 30_000);

  it('waits for the output to drain before answering the next request', async () => {
    const writes: any[] = [];
    let firstWritten!: () => void;
    let release!: () => void;
    const written = new Promise<void>((resolve) => { firstWritten = resolve; });
    const output = new Writable({
      highWaterMark: 1,
      write(chunk, _encoding, callback) {
        writes.push(JSON.parse(chunk.toString()));
        if (writes.length === 1) {
          firstWritten();
          release = () => callback();
        } else {
          callback();
        }
      },
    });
    const request = JSON.stringify({
      id: 1,
      command: 'explore',
      args: { identifiers: ['com.example.Missing'], include: ['signatures'] },
    });
    const pending = run(
      Readable.from([request, request.replace('"id":1', '"id":2')].join('\n') + '\n'),
      output,
    );
    await written;
    await new Promise(resolve => setImmediate(resolve));
    expect(writes.map((w) => w.id)).toEqual([1]);
    release();
    await pending;
    expect(writes.map((w) => w.id)).toEqual([1, 2]);
  });

  it('answers a bad line with an error and goes on', async () => {
    const responses = await serve([
      '{not json',
      '',
      JSON.stringify({ id: 7, command: 'nope' }),
      JSON.stringify({ id: 8, command: 'project-context', args: {} }),
      JSON.stringify({ id: 9, command: 'explore', args: { identifiers: ['com.example.Missing'], include: ['signatures'] } }),
    ]);
    expect(responses).toHaveLength(4);
    expect(responses[0].id).toBeNull();
    expect(responses[0].error).toBeTruthy();
    expect(responses[1]).toEqual({ id: 7, error: 'unknown command "nope"' });
    expect(responses[2]).toEqual({ id: 8, error: 'project-context needs args.projectPath' });
    expect(responses[3].id).toBe(9);
    expect(responses[3].result._meta.unresolved).toEqual(['com.example.Missing']);
  });
});
