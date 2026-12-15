import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import fs from 'fs';
import { Indexer, Config, DB } from '@maven-indexer/engine';
import { run as getClass } from '../packages/cli/src/commands/get-class.js';
import { createTempWorkspace, applyEnv, buildArtifact } from './helpers/fixture.js';

/**
 * An index can outlive the JARs it points at: clearing a Maven/Gradle cache
 * deletes files the index still references. `get-class` must notice the JAR is
 * gone, re-index the owning group, and resolve the class against a JAR that
 * actually exists — rather than failing later inside the decompiler with a
 * misleading "class not found".
 */
describe('get-class against a stale index', () => {
  let tmpDir: string;
  let repoDir: string;
  let dbFile: string;

  beforeEach(() => {
    const ws = createTempWorkspace('get-class-stale-');
    tmpDir = ws.tmpDir;
    repoDir = ws.repoDir;
    dbFile = ws.dbFile;
    applyEnv({
      DB_FILE: dbFile,
      MAVEN_REPO_PATH: repoDir,
      GRADLE_REPO_PATH: path.join(tmpDir, 'no-gradle'),
      MAVEN_INDEXER_CFR_PATH: path.resolve(__dirname, '..', 'packages', 'engine', 'lib', 'cfr-0.152.jar'),
    });
    DB.reset();
    Config.reset();
    (Indexer as any).instance = undefined;
  });

  afterEach(() => {
    applyEnv({
      DB_FILE: undefined,
      MAVEN_REPO_PATH: undefined,
      GRADLE_REPO_PATH: undefined,
      MAVEN_INDEXER_CFR_PATH: undefined,
    });
    DB.reset();
    Config.reset();
    (Indexer as any).instance = undefined;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('re-indexes the group and resolves to a JAR that still exists', async () => {
    const indexer = Indexer.getInstance();

    // 1. Index version 1.0.0.
    const v1Dir = buildArtifact(repoDir, 'com.example', 'demo', '1.0.0', 'com.example.Foo');
    await indexer.index({ quickScan: true });
    expect(indexer.findClass('com.example.Foo')?.artifacts.map(a => a.version)).toContain('1.0.0');

    // 2. Simulate a cache clear that removes the indexed JAR, then install 2.0.0.
    fs.rmSync(path.join(v1Dir, 'demo-1.0.0.jar'));
    buildArtifact(repoDir, 'com.example', 'demo', '2.0.0', 'com.example.Foo');
    // The index still points at the deleted 1.0.0 JAR at this point.
    expect(indexer.findClass('com.example.Foo')?.artifacts.map(a => a.version)).toContain('1.0.0');

    // 3. get-class should notice the missing JAR, re-index the group, and
    //    resolve the class against the JAR that actually exists on disk.
    const stdout: string[] = [];
    const stderr: string[] = [];
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((c: any) => {
      stdout.push(String(c));
      return true;
    }) as any);
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation(((c: any) => {
      stderr.push(String(c));
      return true;
    }) as any);
    try {
      await getClass('com.example.Foo', { json: false });
    } finally {
      outSpy.mockRestore();
      errSpy.mockRestore();
    }

    const out = stdout.join('');
    expect(stderr.join('')).toContain('JAR missing on disk');
    expect(out).toContain('com.example.Foo');
    expect(out).toContain('2.0.0');
    expect(out).not.toContain('1.0.0');
  });
});