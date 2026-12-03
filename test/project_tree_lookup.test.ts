import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import path from 'path';
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import { execSync } from 'child_process';
import yauzl from 'yauzl';
import { Indexer, Config, DB, explore } from '@maven-indexer/engine';
import type { ProjectContext, ProjectDep } from '@maven-indexer/engine';
import { readBuildInputs } from '../packages/engine/src/project_context.js';
import { getProjectClasses, resetProjectClasses } from '../packages/engine/src/project_classes.js';
import { createTempWorkspace, writeJar } from './helpers/fixture.js';

const SIDECAR_DIR = path.join(os.homedir(), '.maven-indexer-mcp', 'projects');

function sidecarPathFor(buildFile: string): string {
  return path.join(SIDECAR_DIR, `${crypto.createHash('sha256').update(buildFile).digest('hex')}.json`);
}

/** Classes compiled once: the ones read from bytecode (decompiled, or parsed by the indexer). */
const JAVA: Record<string, string> = {
  'com/example/Decompiled.java': 'package com.example;\npublic class Decompiled { public int decompiledMarker() { return 1; } }\n',
  'com/example/Outer.java': 'package com.example;\npublic class Outer { public static class Inner { public int innerMarker() { return 2; } } }\n',
  'com/example/Target.java': 'package com.example;\npublic class Target {}\n',
  'com/example/Other.java': 'package com.example;\npublic class Other {}\n',
};

function dep(coordinate: string, classifier?: string): ProjectDep {
  const [groupId, artifactId, version] = coordinate.split(':');
  return { groupId, artifactId, version, scope: 'compile', ...(classifier ? { classifier } : {}) };
}

/** The source of a class in a sources jar, carrying `marker` in its doc comment. */
function source(className: string, marker: string): string {
  const dot = className.lastIndexOf('.');
  return `package ${className.slice(0, dot)};\n\n/** ${marker} */\npublic class ${className.slice(dot + 1)} {}\n`;
}

/**
 * With a project path, explore reads a class from the jars of the project's
 * dependency tree, the versions the project uses, before it asks the index:
 * the class is found without an index, a version the index lacks is read,
 * and a class added to a jar in place is seen. A jar's class listing is cached
 * by size and mtime. Anything the tree does not serve goes through the index
 * as before.
 */
describe('class lookup in the project dependency tree', () => {
  let buildDir: string;
  let classesDir: string;
  let tmpDir: string;
  let repoDir: string;
  let gradleDir: string;
  let savedEnv: Record<string, string | undefined>;
  const sidecars: string[] = [];

  beforeAll(() => {
    buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-classes-'));
    classesDir = path.join(buildDir, 'classes');
    const files = Object.entries(JAVA).map(([name, content]) => {
      const file = path.join(buildDir, 'java', name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
      return `"${file}"`;
    });
    execSync(`javac -d "${classesDir}" ${files.join(' ')}`);
  }, 120_000);

  afterAll(() => {
    try { fs.rmSync(buildDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  beforeEach(async () => {
    const ws = createTempWorkspace('tree-lookup-');
    tmpDir = ws.tmpDir;
    repoDir = ws.repoDir;
    gradleDir = path.join(tmpDir, 'gradle');
    fs.mkdirSync(gradleDir);
    savedEnv = {
      DB_FILE: process.env.DB_FILE,
      MAVEN_REPO_PATH: process.env.MAVEN_REPO_PATH,
      GRADLE_REPO_PATH: process.env.GRADLE_REPO_PATH,
      MAVEN_INDEXER_CFR_PATH: process.env.MAVEN_INDEXER_CFR_PATH,
    };
    process.env.DB_FILE = ws.dbFile;
    process.env.MAVEN_REPO_PATH = repoDir;
    process.env.GRADLE_REPO_PATH = gradleDir;
    process.env.MAVEN_INDEXER_CFR_PATH = path.resolve(__dirname, '..', 'packages', 'engine', 'lib', 'cfr-0.152.jar');
    DB.reset();
    Config.reset();
    (Indexer as any).instance = undefined;
    resetProjectClasses();
    const config = await Config.getInstance();
    config.localRepository = repoDir;
    config.gradleRepository = gradleDir;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    DB.reset();
    Config.reset();
    (Indexer as any).instance = undefined;
    resetProjectClasses();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    for (const file of sidecars.splice(0)) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* a handle may linger on Windows */ }
  });

  /** The bytes of a compiled class, or a stand-in for a class that is only listed. */
  function classBytes(className: string): Buffer {
    const file = path.join(classesDir, ...className.split('.')) + '.class';
    return fs.existsSync(file) ? fs.readFileSync(file) : Buffer.from(`stand-in for ${className}`);
  }

  /**
   * Writes `<artifact>-<version>[-<classifier>].jar` holding `classes` under
   * `dir`, its sources jar when `sources` (class name to source) is given, and
   * a POM. Returns the path of the jar.
   */
  function jarIn(dir: string, coordinate: string, classes: string[], sources?: Record<string, string>, classifier?: string): string {
    const [, artifactId, version] = coordinate.split(':');
    const jar = path.join(dir, `${artifactId}-${version}${classifier ? `-${classifier}` : ''}.jar`);
    writeJar(jar, Object.fromEntries(classes.map(c => [`${c.replace(/\./g, '/')}.class`, classBytes(c)])));
    if (sources) {
      writeJar(path.join(dir, `${artifactId}-${version}-sources.jar`),
        Object.fromEntries(Object.entries(sources).map(([c, text]) => [`${c.replace(/\./g, '/')}.java`, text])));
    }
    fs.writeFileSync(path.join(dir, `${artifactId}-${version}.pom`), '<project/>');
    return jar;
  }

  /** A jar in the Maven repository. */
  function mavenJar(coordinate: string, classes: string[], sources?: Record<string, string>, classifier?: string): string {
    const [groupId, artifactId, version] = coordinate.split(':');
    return jarIn(path.join(repoDir, ...groupId.split('.'), artifactId, version), coordinate, classes, sources, classifier);
  }

  /**
   * A project whose sidecar holds its dependency tree: resolved, or the
   * declared view after a resolution that failed moments ago, so no build
   * tool runs.
   */
  async function project(name: string, tree: { resolved?: ProjectDep[]; declared?: ProjectDep[] }): Promise<string> {
    const dir = path.join(tmpDir, 'projects', name);
    fs.mkdirSync(dir, { recursive: true });
    const pom = path.join(dir, 'pom.xml');
    fs.writeFileSync(pom, '<project><groupId>com.example</groupId><artifactId>app</artifactId><version>1.0.0</version></project>');
    const sidecar = sidecarPathFor(pom);
    sidecars.push(sidecar);
    fs.mkdirSync(SIDECAR_DIR, { recursive: true });
    fs.writeFileSync(sidecar, JSON.stringify({
      kind: 'maven',
      buildFile: pom,
      buildFileMtime: fs.statSync(pom).mtimeMs,
      buildInputs: await readBuildInputs(pom, 'maven', tree.resolved),
      declared: tree.declared ?? [],
      ...(tree.resolved
        ? { tree: 'resolved', resolved: { coordinates: tree.resolved, rawText: '' } }
        : { tree: 'declared', resolveError: 'not resolved in this test' }),
      lastResolveAttempt: Date.now(),
    }));
    return dir;
  }

  const read = (className: string, projectPath?: string) =>
    explore({ identifiers: [className], include: ['source'], ...(projectPath ? { projectPath } : {}) });

  const listings = () => DB.getInstance().prepare('SELECT jar_path, classes FROM jar_listings ORDER BY jar_path').all() as { jar_path: string; classes: string }[];

  it('reads a class from the tree with an empty index', async () => {
    mavenJar('com.example:lib:1.0.0', ['com.example.Decompiled']);
    const dir = await project('zero-config', { resolved: [dep('com.example:lib:1.0.0')] });

    const result = await read('com.example.Decompiled', dir);
    expect(result._meta.unresolved).toEqual([]);
    expect(result._meta.resolved['com.example.Decompiled']).toEqual({ artifact: 'com.example:lib:1.0.0', policy: 'project-pinned' });
    expect(result.classes[0].source).toContain('decompiledMarker');
  });

  it('reads the version of the tree when the index holds another one', async () => {
    mavenJar('com.example:lib:2.0.0', ['com.example.Target'], { 'com.example.Target': source('com.example.Target', 'Version two.') });
    await Indexer.getInstance().index();
    mavenJar('com.example:lib:1.0.0', ['com.example.Target'], { 'com.example.Target': source('com.example.Target', 'Version one.') });
    const dir = await project('other-version', { resolved: [dep('com.example:lib:1.0.0')] });

    const result = await read('com.example.Target', dir);
    expect(result._meta.resolved['com.example.Target']).toEqual({ artifact: 'com.example:lib:1.0.0', policy: 'project-pinned' });
    expect(result.classes[0].source).toContain('Version one.');
  });

  it('leaves a class the tree does not hold to the index, as before', async () => {
    mavenJar('com.example:other:1.0.0', ['com.example.Other'], { 'com.example.Other': source('com.example.Other', 'Only in the index.') });
    mavenJar('com.example:lib:1.0.0', ['com.example.Target'], { 'com.example.Target': source('com.example.Target', 'In the tree.') });
    await Indexer.getInstance().index();
    const dir = await project('not-in-tree', { resolved: [dep('com.example:lib:1.0.0')] });

    const withProject = await read('com.example.Other', dir);
    const withoutProject = await read('com.example.Other');
    expect(withProject._meta.resolved['com.example.Other']).toEqual({ artifact: 'com.example:other:1.0.0', policy: 'cache-wide' });
    expect(withProject.classes).toEqual(withoutProject.classes);
  });

  it('reads a class two tree jars hold from the first in tree order', async () => {
    mavenJar('com.example:first:1.0.0', ['com.example.Shared'], { 'com.example.Shared': source('com.example.Shared', 'From first.') });
    mavenJar('com.example:second:1.0.0', ['com.example.Shared'], { 'com.example.Shared': source('com.example.Shared', 'From second.') });
    const firstThenSecond = await project('first-second', { resolved: [dep('com.example:first:1.0.0'), dep('com.example:second:1.0.0')] });
    const secondThenFirst = await project('second-first', { resolved: [dep('com.example:second:1.0.0'), dep('com.example:first:1.0.0')] });

    expect((await read('com.example.Shared', firstThenSecond))._meta.resolved['com.example.Shared'].artifact).toBe('com.example:first:1.0.0');
    const reversed = await read('com.example.Shared', secondThenFirst);
    expect(reversed._meta.resolved['com.example.Shared'].artifact).toBe('com.example:second:1.0.0');
    expect(reversed.classes[0].source).toContain('From second.');

    // A `g:a` identifier scopes the lookup to its jar first.
    const scoped = await explore({ identifiers: ['com.example:second', 'com.example.Shared'], include: ['source'], projectPath: firstThenSecond });
    expect(scoped._meta.resolved['com.example.Shared'].artifact).toBe('com.example:second:1.0.0');
  });

  it('reads a jar replaced in place again, and only that jar', async () => {
    const replaced = mavenJar('com.example:a:1.0-SNAPSHOT', ['com.example.A'], { 'com.example.A': source('com.example.A', 'A.') });
    const unchanged = mavenJar('com.example:b:1.0.0', ['com.example.B'], { 'com.example.B': source('com.example.B', 'B.') });
    const dir = await project('replaced', { resolved: [dep('com.example:a:1.0-SNAPSHOT'), dep('com.example:b:1.0.0')] });
    expect((await read('com.example.A', dir))._meta.resolved['com.example.A'].artifact).toBe('com.example:a:1.0-SNAPSHOT');

    // A new build of the snapshot adds a class; the next process reads it.
    mavenJar('com.example:a:1.0-SNAPSHOT', ['com.example.A', 'com.example.Added'],
      { 'com.example.A': source('com.example.A', 'A.'), 'com.example.Added': source('com.example.Added', 'Added in place.') });
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(replaced, later, later);
    resetProjectClasses();

    const opened: string[] = [];
    const open = yauzl.open;
    vi.spyOn(yauzl, 'open').mockImplementation(((file: string, options: any, callback: any) => {
      opened.push(path.resolve(file));
      return open.call(yauzl, file, options, callback);
    }) as any);

    const result = await read('com.example.Added', dir);
    expect(result._meta.resolved['com.example.Added']).toEqual({ artifact: 'com.example:a:1.0-SNAPSHOT', policy: 'project-pinned' });
    expect(result.classes[0].source).toContain('Added in place.');
    expect(opened).toContain(path.resolve(replaced));
    expect(opened).not.toContain(path.resolve(unchanged));
    expect(listings().find(r => r.jar_path === replaced)?.classes).toBe('com.example.A\ncom.example.Added');
  });

  it('reads a nested class from the jar of its enclosing class', async () => {
    mavenJar('com.example:nest:1.0.0', ['com.example.Outer', 'com.example.Outer$Inner']);
    const dir = await project('nested', { resolved: [dep('com.example:nest:1.0.0')] });

    const result = await read('com.example.Outer.Inner', dir);
    expect(result._meta.resolved['com.example.Outer.Inner']).toEqual({ artifact: 'com.example:nest:1.0.0', policy: 'project-pinned' });
    expect(result.classes[0].source).toContain('innerMarker');
  });

  it('reads the jar of the classifier the tree names', async () => {
    const sources = { 'com.example.Plain': source('com.example.Plain', 'Plain.'), 'com.example.Modern': source('com.example.Modern', 'Modern.') };
    mavenJar('com.example:lib:1.0.0', ['com.example.Plain'], sources);
    mavenJar('com.example:lib:1.0.0', ['com.example.Modern'], sources, 'jdk11');
    const dir = await project('classifier', { resolved: [dep('com.example:lib:1.0.0', 'jdk11')] });

    const modern = await read('com.example.Modern', dir);
    expect(modern._meta.resolved['com.example.Modern']).toEqual({ artifact: 'com.example:lib:1.0.0', policy: 'project-pinned' });
    expect((await read('com.example.Plain', dir))._meta.unresolved).toEqual(['com.example.Plain']);
  });

  it('reads the source from the sources jar before decompiling the main jar', async () => {
    mavenJar('com.example:lib:1.0.0', ['com.example.Decompiled'], { 'com.example.Decompiled': source('com.example.Decompiled', 'From the sources jar.') });
    const dir = await project('sources-first', { resolved: [dep('com.example:lib:1.0.0')] });

    const entry = (await read('com.example.Decompiled', dir)).classes[0];
    expect(entry.source).toContain('From the sources jar.');
    expect(entry.source).not.toContain('decompiledMarker() {');
  });

  it('reads the declared dependencies of a concrete version when the tree is not resolved', async () => {
    mavenJar('com.example:lib:1.0.0', ['com.example.Declared'], { 'com.example.Declared': source('com.example.Declared', 'Declared.') });
    // A directory named after the unresolved property: it is not looked at.
    mavenJar('com.example:other:${other.version}', ['com.example.Unversioned'],
      { 'com.example.Unversioned': source('com.example.Unversioned', 'Unversioned.') });
    const dir = await project('declared', {
      declared: [
        dep('com.example:lib:1.0.0'),
        dep('com.example:other:${other.version}'),
        { groupId: 'com.example', artifactId: 'managed' },
      ],
    });

    const declared = await read('com.example.Declared', dir);
    expect(declared._meta.project.tree).toBe('declared');
    expect(declared._meta.resolved['com.example.Declared']).toEqual({ artifact: 'com.example:lib:1.0.0', policy: 'project-pinned' });
    expect((await read('com.example.Unversioned', dir))._meta.unresolved).toEqual(['com.example.Unversioned']);
  });

  it('skips a dependency whose jar is not in the repositories', async () => {
    mavenJar('com.example:lib:1.0.0', ['com.example.Present'], { 'com.example.Present': source('com.example.Present', 'Present.') });
    const dir = await project('missing', { resolved: [dep('com.example:missing:1.0.0'), dep('com.example:lib:1.0.0')] });

    expect((await read('com.example.Present', dir))._meta.resolved['com.example.Present'].artifact).toBe('com.example:lib:1.0.0');
    expect(listings().map(r => path.basename(r.jar_path))).toEqual(['lib-1.0.0.jar']);
  });

  it('reads a jar and its sources jar from the Gradle cache', async () => {
    const version = path.join(gradleDir, 'com.example', 'glib', '1.0.0');
    jarIn(path.join(version, 'a1b2c3'), 'com.example:glib:1.0.0', ['com.example.FromGradle']);
    writeJar(path.join(version, 'd4e5f6', 'glib-1.0.0-sources.jar'),
      { 'com/example/FromGradle.java': source('com.example.FromGradle', 'From the Gradle cache.') });
    const dir = await project('gradle', { resolved: [dep('com.example:glib:1.0.0')] });

    const result = await read('com.example.FromGradle', dir);
    expect(result._meta.resolved['com.example.FromGradle']).toEqual({ artifact: 'com.example:glib:1.0.0', policy: 'project-pinned' });
    expect(result.classes[0].source).toContain('From the Gradle cache.');
  });

  it('drops the listing of a deleted jar in the next process', async () => {
    mavenJar('com.example:a:1.0.0', ['com.example.A']);
    mavenJar('com.example:b:1.0.0', ['com.example.B']);
    const context: ProjectContext = {
      kind: 'maven', declared: [], tree: 'resolved',
      resolved: { coordinates: [dep('com.example:a:1.0.0'), dep('com.example:b:1.0.0')], rawText: '' },
    };
    await getProjectClasses(context);
    expect(listings().map(r => path.basename(r.jar_path))).toEqual(['a-1.0.0.jar', 'b-1.0.0.jar']);

    fs.rmSync(path.join(repoDir, 'com', 'example', 'b'), { recursive: true });
    resetProjectClasses();
    const classes = await getProjectClasses(context);
    expect([...classes!.keys()]).toEqual(['com.example.A']);
    expect(listings().map(r => path.basename(r.jar_path))).toEqual(['a-1.0.0.jar']);
  });

  it('lists the top-level classes of a jar only', async () => {
    const jar = path.join(repoDir, 'com', 'example', 'mixed', '1.0.0', 'mixed-1.0.0.jar');
    writeJar(jar, {
      'META-INF/MANIFEST.MF': 'Manifest-Version: 1.0\n',
      'module-info.class': 'x',
      'com/example/package-info.class': 'x',
      'com/example/Top.class': 'x',
      'com/example/Top$Nested.class': 'x',
      'com/example/Top$1.class': 'x',
      'META-INF/versions/11/com/example/Top.class': 'x',
      'com/example/messages.properties': 'x=y\n',
      'com/example/sub/Second.class': 'x',
    });
    const classes = await getProjectClasses({
      kind: 'maven', declared: [], tree: 'resolved',
      resolved: { coordinates: [dep('com.example:mixed:1.0.0')], rawText: '' },
    });
    expect([...classes!.keys()]).toEqual(['com.example.Top', 'com.example.sub.Second']);
    expect(classes!.get('com.example.Top')).toEqual([{ groupId: 'com.example', artifactId: 'mixed', version: '1.0.0', mainJar: jar }]);
  });

  describe('when the jar of the tree version is not downloaded', () => {
    /** A version `mvn dependency:tree` resolved without downloading its jar: the POM only. */
    function pomOnly(coordinate: string): void {
      const [groupId, artifactId, version] = coordinate.split(':');
      const dir = path.join(repoDir, ...groupId.split('.'), artifactId, version);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${artifactId}-${version}.pom`), '<project/>');
    }

    it('reads another local version, reported as cache-wide with the version read', async () => {
      mavenJar('com.example:lib:1.0.0', ['com.example.Moved'], { 'com.example.Moved': source('com.example.Moved', 'Version one.') });
      pomOnly('com.example:lib:2.0.0-SNAPSHOT');
      const dir = await project('fallback', { resolved: [dep('com.example:lib:2.0.0-SNAPSHOT')] });

      const result = await read('com.example.Moved', dir);
      expect(result._meta.resolved['com.example.Moved']).toEqual({ artifact: 'com.example:lib:1.0.0', policy: 'cache-wide' });
      expect(result.classes[0].source).toContain('Version one.');
    });

    it('reads another version from the Gradle cache', async () => {
      const glib = path.join(gradleDir, 'com.example', 'glib');
      jarIn(path.join(glib, '1.0.0', 'a1b2c3'), 'com.example:glib:1.0.0', ['com.example.FromGradle'],
        { 'com.example.FromGradle': source('com.example.FromGradle', 'Gradle one.') });
      fs.mkdirSync(path.join(glib, '2.0.0', 'd4e5f6'), { recursive: true });
      fs.writeFileSync(path.join(glib, '2.0.0', 'd4e5f6', 'glib-2.0.0.pom'), '<project/>');
      const dir = await project('gradle-fallback', { resolved: [dep('com.example:glib:2.0.0')] });

      expect((await read('com.example.FromGradle', dir))._meta.resolved['com.example.FromGradle'])
        .toEqual({ artifact: 'com.example:glib:1.0.0', policy: 'cache-wide' });
    });

    it('does not read another version when the jar of the tree version is there', async () => {
      mavenJar('com.example:lib:1.0.0', ['com.example.Both'], { 'com.example.Both': source('com.example.Both', 'One.') });
      mavenJar('com.example:lib:2.0.0', ['com.example.Both'], { 'com.example.Both': source('com.example.Both', 'Two.') });
      const dir = await project('exact-present', { resolved: [dep('com.example:lib:1.0.0')] });

      const result = await read('com.example.Both', dir);
      expect(result._meta.resolved['com.example.Both']).toEqual({ artifact: 'com.example:lib:1.0.0', policy: 'project-pinned' });
      expect(result.classes[0].source).toContain('One.');
    });

    it('reads a class from the exact jar of a later dependency before another version of an earlier one', async () => {
      mavenJar('com.example:a:1.0.0', ['com.example.Shared'], { 'com.example.Shared': source('com.example.Shared', 'From another version of a.') });
      pomOnly('com.example:a:2.0.0');
      mavenJar('com.example:b:1.0.0', ['com.example.Shared'], { 'com.example.Shared': source('com.example.Shared', 'From b.') });
      const dir = await project('exact-first', { resolved: [dep('com.example:a:2.0.0'), dep('com.example:b:1.0.0')] });

      const result = await read('com.example.Shared', dir);
      expect(result._meta.resolved['com.example.Shared']).toEqual({ artifact: 'com.example:b:1.0.0', policy: 'project-pinned' });
      expect(result.classes[0].source).toContain('From b.');
    });

    it('reads another version that has the jar of the classifier', async () => {
      const sources = { 'com.example.Modern': source('com.example.Modern', 'Modern.') };
      mavenJar('com.example:lib:1.0.0', ['com.example.Modern'], sources, 'jdk11');
      mavenJar('com.example:lib:1.5.0', ['com.example.Modern'], sources); // newer, without that classifier
      pomOnly('com.example:lib:2.0.0');
      const dir = await project('classifier-fallback', { resolved: [dep('com.example:lib:2.0.0', 'jdk11')] });

      expect((await read('com.example.Modern', dir))._meta.resolved['com.example.Modern'])
        .toEqual({ artifact: 'com.example:lib:1.0.0', policy: 'cache-wide' });
    });

    it('chooses among other versions as VERSION_RESOLUTION_STRATEGY does', async () => {
      const older = mavenJar('com.example:lib:1.0.0', ['com.example.Chosen'], { 'com.example.Chosen': source('com.example.Chosen', 'One.') });
      mavenJar('com.example:lib:2.0.0', ['com.example.Chosen'], { 'com.example.Chosen': source('com.example.Chosen', 'Two.') });
      pomOnly('com.example:lib:3.0.0');
      const tree = { resolved: [dep('com.example:lib:3.0.0')] };

      // semver (the default): the newest version.
      expect((await read('com.example.Chosen', await project('semver', tree)))._meta.resolved['com.example.Chosen'].artifact)
        .toBe('com.example:lib:2.0.0');

      // latest-published: the version whose jar changed last.
      const later = new Date(Date.now() + 60_000);
      fs.utimesSync(older, later, later);
      (await Config.getInstance()).versionResolutionStrategy = 'latest-published';
      expect((await read('com.example.Chosen', await project('latest-published', tree)))._meta.resolved['com.example.Chosen'].artifact)
        .toBe('com.example:lib:1.0.0');
    });

    it('prefers another version with a sources jar', async () => {
      mavenJar('com.example:lib:1.0.0', ['com.example.Documented'], { 'com.example.Documented': source('com.example.Documented', 'Documented.') });
      mavenJar('com.example:lib:2.0.0', ['com.example.Documented']);
      pomOnly('com.example:lib:3.0.0');
      const dir = await project('sources-fallback', { resolved: [dep('com.example:lib:3.0.0')] });

      const result = await read('com.example.Documented', dir);
      expect(result._meta.resolved['com.example.Documented'].artifact).toBe('com.example:lib:1.0.0');
      expect(result.classes[0].source).toContain('Documented.');
    });
  });

  it('builds the classes of a 300-jar tree from cached listings well under a second', async () => {
    const coordinates: ProjectDep[] = [];
    for (let i = 0; i < 300; i++) {
      const classes = Array.from({ length: 50 }, (_, c) => `com.example.lib${i}.C${c}`);
      writeJar(path.join(repoDir, 'com', 'example', `lib${i}`, '1.0.0', `lib${i}-1.0.0.jar`),
        Object.fromEntries(classes.map(c => [`${c.replace(/\./g, '/')}.class`, 'x'])));
      coordinates.push(dep(`com.example:lib${i}:1.0.0`));
    }
    const context: ProjectContext = { kind: 'maven', declared: [], tree: 'resolved', resolved: { coordinates, rawText: '' } };
    expect((await getProjectClasses(context))!.size).toBe(15_000);

    // The next process: every listing is cached.
    resetProjectClasses();
    const start = performance.now();
    expect((await getProjectClasses(context))!.size).toBe(15_000);
    expect(performance.now() - start).toBeLessThan(1000);
  });
});
