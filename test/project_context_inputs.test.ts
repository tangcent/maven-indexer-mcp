import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import { Config } from '@maven-indexer/engine';
import type { ProjectDep } from '@maven-indexer/engine';
import { getProjectContext, getSettledProjectContext, readBuildInputs } from '../packages/engine/src/project_context.js';

const SIDECAR_DIR = path.join(os.homedir(), '.maven-indexer-mcp', 'projects');

function sidecarPathFor(buildFile: string): string {
  return path.join(SIDECAR_DIR, `${crypto.createHash('sha256').update(buildFile).digest('hex')}.json`);
}

const SNAPSHOT: ProjectDep = { groupId: 'com.example', artifactId: 'snap', version: '1.0-SNAPSHOT', scope: 'compile' };
const RELEASE: ProjectDep = { groupId: 'org.x', artifactId: 'lib', version: '1.2.3', scope: 'compile' };

function modulePom(artifactId: string, dependencies = ''): string {
  return `<project><parent><groupId>com.example</groupId><artifactId>app</artifactId><version>1.0.0</version></parent>` +
    `<artifactId>${artifactId}</artifactId>${dependencies}</project>`;
}

function write(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/**
 * A cached project context is served while the build inputs it was read from
 * are unchanged: every build file of the project, as a module POM changes the
 * tree while the root POM stays untouched, and the local POM of each snapshot
 * dependency, which a newer snapshot rewrites. They are compared by content,
 * as Maven rewrites a snapshot POM at every update check, mostly unchanged.
 */
describe('a cached project context', () => {
  let tmpDir: string;
  let repoDir: string;
  let savedEnv: Record<string, string | undefined>;
  const projects: string[] = [];

  const snapshotPom = () => path.join(repoDir, 'com', 'example', 'snap', '1.0-SNAPSHOT', 'snap-1.0-SNAPSHOT.pom');

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pctx-inputs-'));
    repoDir = path.join(tmpDir, 'repo');
    savedEnv = { MAVEN_REPO_PATH: process.env.MAVEN_REPO_PATH, PATH: process.env.PATH };
    process.env.MAVEN_REPO_PATH = repoDir;
    // A context read again resolves its tree in the background. Without a
    // build tool on the PATH that fails at once instead of running Maven.
    process.env.PATH = '';
    Config.reset();
  });

  afterEach(async () => {
    for (const dir of projects.splice(0)) {
      await getSettledProjectContext(dir);
      const sidecar = sidecarPathFor(path.join(dir, 'pom.xml'));
      if (fs.existsSync(sidecar)) fs.unlinkSync(sidecar);
    }
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    Config.reset();
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  /**
   * A two-module project whose sidecar holds the tree `mvn dependency:tree`
   * resolved for it, with a snapshot dependency, and the build inputs it was
   * read from (none when `withInputs` is false, as an older version wrote it).
   */
  async function cachedProject(name: string, withInputs = true): Promise<string> {
    const dir = path.join(tmpDir, name);
    const pom = path.join(dir, 'pom.xml');
    write(pom, '<project><groupId>com.example</groupId><artifactId>app</artifactId><version>1.0.0</version>' +
      '<packaging>pom</packaging><modules><module>module-a</module><module>module-b</module></modules></project>');
    write(path.join(dir, 'module-a', 'pom.xml'), modulePom('module-a'));
    write(path.join(dir, 'module-b', 'pom.xml'), modulePom('module-b'));
    // Not build files of the project: a test resource, build output, a hidden directory.
    write(path.join(dir, 'module-a', 'src', 'test', 'resources', 'pom.xml'), '<project/>');
    write(path.join(dir, 'module-a', 'target', 'classes', 'META-INF', 'maven', 'pom.xml'), '<project/>');
    write(path.join(dir, '.idea', 'pom.xml'), '<project/>');
    write(snapshotPom(), '<project><artifactId>snap</artifactId><version>1.0-SNAPSHOT</version></project>');

    const coordinates = [RELEASE, SNAPSHOT];
    fs.mkdirSync(SIDECAR_DIR, { recursive: true });
    fs.writeFileSync(sidecarPathFor(pom), JSON.stringify({
      kind: 'maven',
      buildFile: pom,
      buildFileMtime: fs.statSync(pom).mtimeMs,
      ...(withInputs ? { buildInputs: await readBuildInputs(pom, 'maven', coordinates) } : {}),
      declared: [],
      tree: 'resolved',
      resolved: { coordinates, rawText: '' },
      lastResolveAttempt: Date.now(),
    }));
    projects.push(dir);
    return dir;
  }

  /** Whether the context is read again: the declared view, its tree being resolved anew. */
  const readAgain = (ctx: { tree: string; resolved?: unknown }) => ctx.tree === 'declared' && ctx.resolved === undefined;

  it('records the build files and the local POMs of snapshot dependencies, by content', async () => {
    const dir = await cachedProject('recorded');
    const inputs = await readBuildInputs(path.join(dir, 'pom.xml'), 'maven', [RELEASE, SNAPSHOT]);
    expect(Object.keys(inputs).sort()).toEqual([
      path.join(dir, 'module-a', 'pom.xml'),
      path.join(dir, 'module-b', 'pom.xml'),
      path.join(dir, 'pom.xml'),
      snapshotPom(),
    ].sort());
  });

  it('is served while its build inputs are unchanged', async () => {
    const dir = await cachedProject('unchanged');
    const first = await getProjectContext(dir);
    expect(first.tree).toBe('resolved');
    expect(first.resolved?.coordinates).toEqual([RELEASE, SNAPSHOT]);
    expect(await getProjectContext(dir)).toBe(first);
  });

  it('is read again when a module POM changes, the root POM untouched', async () => {
    const dir = await cachedProject('module-changed');
    expect((await getProjectContext(dir)).tree).toBe('resolved');
    fs.writeFileSync(path.join(dir, 'module-a', 'pom.xml'), modulePom('module-a',
      '<dependencies><dependency><groupId>org.y</groupId><artifactId>new</artifactId><version>2.0</version></dependency></dependencies>'));
    expect(readAgain(await getProjectContext(dir))).toBe(true);
  });

  it('is read again from its sidecar when a module POM changed since it was written', async () => {
    const dir = await cachedProject('module-changed-cold');
    fs.writeFileSync(path.join(dir, 'module-b', 'pom.xml'), modulePom('module-b', '<description>changed</description>'));
    expect(readAgain(await getProjectContext(dir))).toBe(true);
  });

  it('is read again when a module POM is added', async () => {
    const dir = await cachedProject('module-added');
    expect((await getProjectContext(dir)).tree).toBe('resolved');
    write(path.join(dir, 'module-c', 'pom.xml'), modulePom('module-c'));
    expect(readAgain(await getProjectContext(dir))).toBe(true);
  });

  it('is read again when a module POM is removed', async () => {
    const dir = await cachedProject('module-removed');
    expect((await getProjectContext(dir)).tree).toBe('resolved');
    fs.rmSync(path.join(dir, 'module-b'), { recursive: true });
    expect(readAgain(await getProjectContext(dir))).toBe(true);
  });

  it('is read again when the POM of a snapshot dependency changes', async () => {
    const dir = await cachedProject('snapshot-changed');
    expect((await getProjectContext(dir)).tree).toBe('resolved');
    fs.writeFileSync(snapshotPom(), '<project><artifactId>snap</artifactId><version>1.0-SNAPSHOT</version>' +
      '<dependencies><dependency><groupId>org.z</groupId><artifactId>added</artifactId><version>3.0</version></dependency></dependencies></project>');
    expect(readAgain(await getProjectContext(dir))).toBe(true);
  });

  it('is kept when the POM of a snapshot dependency is rewritten unchanged', async () => {
    const dir = await cachedProject('snapshot-rewritten');
    const first = await getProjectContext(dir);
    fs.writeFileSync(snapshotPom(), fs.readFileSync(snapshotPom()));
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(snapshotPom(), later, later);
    expect(await getProjectContext(dir)).toBe(first);
  });

  it('is kept when a POM under sources, build output or a hidden directory changes', async () => {
    const dir = await cachedProject('not-inputs');
    const first = await getProjectContext(dir);
    fs.writeFileSync(path.join(dir, 'module-a', 'src', 'test', 'resources', 'pom.xml'), '<project><changed/></project>');
    fs.writeFileSync(path.join(dir, 'module-a', 'target', 'classes', 'META-INF', 'maven', 'pom.xml'), '<project><changed/></project>');
    write(path.join(dir, '.idea', 'other', 'pom.xml'), '<project/>');
    expect(await getProjectContext(dir)).toBe(first);
  });

  it('is read again once from a sidecar written without its build inputs', async () => {
    const dir = await cachedProject('older-sidecar', false);
    expect(readAgain(await getProjectContext(dir))).toBe(true);
  });
});
