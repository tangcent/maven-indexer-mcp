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
    vi.restoreAllMocks();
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

  async function runCaptured(className: string, opts: { type?: string; coordinate?: string; json?: boolean } = {}) {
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
      await getClass(className, { json: false, ...opts });
    } finally {
      outSpy.mockRestore();
      errSpy.mockRestore();
    }
    return { out: stdout.join(''), err: stderr.join('') };
  }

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
    const { out, err } = await runCaptured('com.example.Foo');

    expect(err).toContain('JAR missing on disk');
    expect(out).toContain('com.example.Foo');
    expect(out).toContain('2.0.0');
    expect(out).not.toContain('1.0.0');
  });

  it('recovers when requesting decompiled source (--type source)', async () => {
    const indexer = Indexer.getInstance();

    const v1Dir = buildArtifact(repoDir, 'com.example', 'demo', '1.0.0', 'com.example.Foo');
    await indexer.index({ quickScan: true });

    fs.rmSync(path.join(v1Dir, 'demo-1.0.0.jar'));
    buildArtifact(repoDir, 'com.example', 'demo', '2.0.0', 'com.example.Foo');

    const { out, err } = await runCaptured('com.example.Foo', { type: 'source' });

    expect(err).toContain('JAR missing on disk');
    expect(out).toContain('com.example.Foo');
    expect(out).toContain('2.0.0');
    expect(out).toContain('class Foo');
    expect(out).not.toContain('1.0.0');
  });

  it('returns an actionable message when no replacement JAR exists on disk', async () => {
    const indexer = Indexer.getInstance();

    const v1Dir = buildArtifact(repoDir, 'com.example', 'demo', '1.0.0', 'com.example.Foo');
    await indexer.index({ quickScan: true });
    fs.rmSync(path.join(v1Dir, 'demo-1.0.0.jar'));

    const { out, err } = await runCaptured('com.example.Foo', { type: 'source' });

    expect(err).toContain('JAR missing on disk');
    expect(out).toContain('no longer exists on disk');
    expect(out).not.toContain('CannotLoadClassException');
  });

  it('does not trigger a group re-index when --coordinate pins a deleted JAR', async () => {
    const indexer = Indexer.getInstance();

    const v1Dir = buildArtifact(repoDir, 'com.example', 'demo', '1.0.0', 'com.example.Foo');
    await indexer.index({ quickScan: true });
    fs.rmSync(path.join(v1Dir, 'demo-1.0.0.jar'));

    const indexSpy = vi.spyOn(indexer, 'index');
    const { out } = await runCaptured('com.example.Foo', {
      type: 'source',
      coordinate: 'com.example:demo:1.0.0',
    });

    expect(indexSpy).not.toHaveBeenCalled();
    expect(out).toContain('JAR not found on disk');
    expect(out).toContain('refresh-index');
  });

  it('reports lock contention instead of stale index when re-index is skipped', async () => {
    const indexer = Indexer.getInstance();

    const v1Dir = buildArtifact(repoDir, 'com.example', 'demo', '1.0.0', 'com.example.Foo');
    await indexer.index({ quickScan: true });
    fs.rmSync(path.join(v1Dir, 'demo-1.0.0.jar'));

    vi.spyOn(indexer, 'index').mockResolvedValue({
      scanned: 0,
      added: 0,
      updated: 0,
      pruned: 0,
      durationMs: 0,
      skipped: true,
    });

    const { out } = await runCaptured('com.example.Foo');

    expect(out).toContain('currently indexing');
    expect(out).not.toContain('refresh-index');
  });

  it('keeps targeted group re-index scoped even when last_full_scan is stale', async () => {
    const indexer = Indexer.getInstance();

    const v1Dir = buildArtifact(repoDir, 'com.example', 'demo', '1.0.0', 'com.example.Foo');
    buildArtifact(repoDir, 'org.other', 'unrelated', '1.0.0', 'org.other.Bar');
    await indexer.index({ quickScan: true });

    // Simulate an expired last_full_scan timestamp.
    const db = DB.getInstance();
    db.prepare("DELETE FROM meta WHERE key = 'last_full_scan'").run();

    fs.rmSync(path.join(v1Dir, 'demo-1.0.0.jar'));
    buildArtifact(repoDir, 'com.example', 'demo', '2.0.0', 'com.example.Foo');

    const res = await indexer.index({ groupIdPrefix: 'com.example', quickScan: true });

    expect(res.scanned).toBe(1);
    expect(res.added).toBe(1);
    expect(res.pruned).toBe(1);
    expect(res.updated).toBe(0);
    // Unrelated group remains intact and indexed.
    expect(indexer.findClass('org.other.Bar')?.artifacts.map(a => a.version)).toContain('1.0.0');
  });
});
