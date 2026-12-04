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
   * tool runs. `poms` are its POMs by path in the project (`pom.xml` replaces
   * the root POM).
   */
  async function project(name: string, tree: { resolved?: ProjectDep[]; declared?: ProjectDep[] }, poms: Record<string, string> = {}): Promise<string> {
    const dir = path.join(tmpDir, 'projects', name);
    fs.mkdirSync(dir, { recursive: true });
    const pom = path.join(dir, 'pom.xml');
    fs.writeFileSync(pom, '<project><groupId>com.example</groupId><artifactId>app</artifactId><version>1.0.0</version></project>');
    for (const [file, content] of Object.entries(poms)) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), content);
    }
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

  /**
   * Without a resolved tree (no `mvn` on the PATH, a failing build), the tree
   * of a Maven project is approximated from its POMs and those of the local
   * repository: an aggregator root declares next to nothing, its modules
   * declare the dependencies, mostly without versions, and the classes a
   * caller asks for often sit in their dependencies.
   */
  describe('when the tree cannot be resolved', () => {
    interface DepSpec { coordinate: string; scope?: string; optional?: boolean }

    function pom(coordinate: string, deps: DepSpec[] = [], parent?: string): string {
      const [groupId, artifactId, version] = coordinate.split(':');
      const gav = (g: string, a: string, v?: string) =>
        `<groupId>${g}</groupId><artifactId>${a}</artifactId>${v ? `<version>${v}</version>` : ''}`;
      const parentXml = parent ? `<parent>${gav(...(parent.split(':') as [string, string, string]))}</parent>` : '';
      const depsXml = deps.map(({ coordinate: c, scope, optional }) => {
        const [g, a, v] = c.split(':');
        return `<dependency>${gav(g, a, v)}${scope ? `<scope>${scope}</scope>` : ''}${optional ? '<optional>true</optional>' : ''}</dependency>`;
      }).join('');
      return `<project><modelVersion>4.0.0</modelVersion>${parentXml}` +
        `${groupId ? `<groupId>${groupId}</groupId>` : ''}<artifactId>${artifactId}</artifactId>${version ? `<version>${version}</version>` : ''}` +
        `<dependencies>${depsXml}</dependencies></project>`;
    }

    /** A jar with its sources jar in the Maven repository, and a POM declaring `deps`. */
    function installed(coordinate: string, className: string, deps: DepSpec[] = []): void {
      mavenJar(coordinate, [className], { [className]: source(className, `From ${coordinate}.`) });
      const [groupId, artifactId, version] = coordinate.split(':');
      fs.writeFileSync(path.join(repoDir, ...groupId.split('.'), artifactId, version, `${artifactId}-${version}.pom`), pom(coordinate, deps));
    }

    const PARENT = 'com.acme:app:1.0.0';

    /** An aggregator root and two modules, as `mvn dependency:tree` would have read them. */
    async function multiModule(name: string, tree: { resolved?: ProjectDep[] } = {}): Promise<string> {
      return project(name, { ...tree, declared: [dep('com.example:root-dep:1.0.0')] }, {
        'pom.xml': pom(PARENT, [{ coordinate: 'com.example:root-dep:1.0.0' }]),
        'app-api/pom.xml': pom(':app-api', [
          { coordinate: 'com.example:sdk' }, // the version comes from a parent or BOM it does not emulate
          { coordinate: 'com.example:literal:2.0.0' },
          { coordinate: 'com.example:by-property:${project.version}' },
          { coordinate: 'com.example:test-kit:1.0.0', scope: 'test' },
        ], PARENT),
        'app-server/pom.xml': pom(':app-server', [
          { coordinate: 'com.acme:app-api:${project.version}' },
          { coordinate: 'com.example:cycle-a:1.0.0' },
        ], PARENT),
        // Not a module: under sources.
        'app-server/src/test/resources/pom.xml': pom('com.example:fixture:1.0.0', [{ coordinate: 'com.example:fixture-dep:1.0.0' }]),
      });
    }

    beforeEach(() => {
      installed('com.example:root-dep:1.0.0', 'com.example.RootDep');
      installed('com.example:sdk:1.0.0', 'com.example.sdk.Client', [
        { coordinate: 'com.example:base:${project.version}' },
        { coordinate: 'com.example:test-only:1.0.0', scope: 'test' },
        { coordinate: 'com.example:opt:1.0.0', optional: true },
        { coordinate: 'com.example:provided-only:1.0.0', scope: 'provided' },
      ]);
      installed('com.example:base:1.0.0', 'com.example.base.OrderDto');
      installed('com.example:test-only:1.0.0', 'com.example.TestOnly');
      installed('com.example:opt:1.0.0', 'com.example.Opt');
      installed('com.example:provided-only:1.0.0', 'com.example.ProvidedOnly');
      installed('com.example:literal:2.0.0', 'com.example.Literal');
      installed('com.example:by-property:1.0.0', 'com.example.ByProperty');
      installed('com.example:test-kit:1.0.0', 'com.example.TestKit');
      installed('com.example:cycle-a:1.0.0', 'com.example.CycleA', [{ coordinate: 'com.example:cycle-b:1.0.0' }]);
      installed('com.example:cycle-b:1.0.0', 'com.example.CycleB', [{ coordinate: 'com.example:cycle-a:1.0.0' }]);
      installed('com.example:fixture-dep:1.0.0', 'com.example.FixtureDep');
      // A module of the project, installed by an earlier build.
      installed('com.acme:app-api:1.0.0', 'com.acme.api.Own');
    });

    const policy = async (className: string, dir: string) => (await read(className, dir))._meta.resolved[className];

    it('reads a class of a dependency of a module dependency, not at a version known to be the project\'s', async () => {
      const dir = await multiModule('transitive');
      const result = await read('com.example.base.OrderDto', dir);
      expect(result._meta.project.tree).toBe('declared');
      expect(result._meta.resolved['com.example.base.OrderDto']).toEqual({ artifact: 'com.example:base:1.0.0', policy: 'cache-wide' });
      expect(result.classes[0].source).toContain('From com.example:base:1.0.0.');
    });

    it('pins a direct dependency with a literal version whose jar is on disk', async () => {
      const dir = await multiModule('literal');
      expect(await policy('com.example.Literal', dir)).toEqual({ artifact: 'com.example:literal:2.0.0', policy: 'project-pinned' });
      expect(await policy('com.example.RootDep', dir)).toEqual({ artifact: 'com.example:root-dep:1.0.0', policy: 'project-pinned' });
    });

    it('reads a direct dependency without a literal version from a local version, unpinned', async () => {
      const dir = await multiModule('versionless');
      expect(await policy('com.example.sdk.Client', dir)).toEqual({ artifact: 'com.example:sdk:1.0.0', policy: 'cache-wide' });
      expect(await policy('com.example.ByProperty', dir)).toEqual({ artifact: 'com.example:by-property:1.0.0', policy: 'cache-wide' });
    });

    it('keeps every scope of a direct dependency', async () => {
      const dir = await multiModule('test-scope');
      expect(await policy('com.example.TestKit', dir)).toEqual({ artifact: 'com.example:test-kit:1.0.0', policy: 'project-pinned' });
    });

    it('does not follow test, provided or optional dependencies of a dependency', async () => {
      const dir = await multiModule('not-followed');
      for (const className of ['com.example.TestOnly', 'com.example.Opt', 'com.example.ProvidedOnly']) {
        expect((await read(className, dir))._meta.unresolved).toEqual([className]);
      }
    });

    it('leaves out the modules of the project and POMs that are not modules', async () => {
      const dir = await multiModule('own-modules');
      expect((await read('com.acme.api.Own', dir))._meta.unresolved).toEqual(['com.acme.api.Own']);
      expect((await read('com.example.FixtureDep', dir))._meta.unresolved).toEqual(['com.example.FixtureDep']);
    });

    it('walks a dependency cycle once', async () => {
      const dir = await multiModule('cycle');
      expect(await policy('com.example.CycleA', dir)).toEqual({ artifact: 'com.example:cycle-a:1.0.0', policy: 'project-pinned' });
      expect(await policy('com.example.CycleB', dir)).toEqual({ artifact: 'com.example:cycle-b:1.0.0', policy: 'cache-wide' });
    });

    it('is not used for a resolved tree', async () => {
      const dir = await multiModule('resolved', { resolved: [dep('com.example:literal:2.0.0')] });
      expect(await policy('com.example.Literal', dir)).toEqual({ artifact: 'com.example:literal:2.0.0', policy: 'project-pinned' });
      expect((await read('com.example.base.OrderDto', dir))._meta.unresolved).toEqual(['com.example.base.OrderDto']);
    });
  });

  /**
   * A Gradle project whose `gradle dependencies` did not finish: its tree is
   * approximated from the build files of its modules, then from the POMs the
   * Gradle cache keeps next to the jars.
   */
  describe('when the tree of a Gradle project cannot be resolved', () => {
    /** A file in its own hash directory of the Gradle cache, as Gradle stores each file. */
    function cached(coordinate: string, hash: string, name: string, write: (file: string) => void): void {
      const [groupId, artifactId, version] = coordinate.split(':');
      const file = path.join(gradleDir, groupId, artifactId, version, hash, name);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      write(file);
    }

    async function gradleProject(name: string): Promise<string> {
      const dir = path.join(tmpDir, 'projects', name);
      const files: Record<string, string> = {
        'settings.gradle.kts': 'rootProject.name = "gapp"\ninclude("sub")\n',
        'build.gradle.kts': 'plugins { java }\n' +
          'val vlibVersion: String by project\n' +
          'dependencies {\n' +
          '    implementation("com.example:gsdk:1.0.0")\n' +
          '    implementation("com.example:vlib:$vlibVersion")\n' +
          '    implementation(project(":sub"))\n' +
          '}\n',
        'sub/build.gradle.kts': 'dependencies {\n    api("com.example:sub-dep:1.0.0")\n}\n',
      };
      for (const [file, content] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
        fs.writeFileSync(path.join(dir, file), content);
      }
      const buildFile = path.join(dir, 'build.gradle.kts');
      const sidecar = sidecarPathFor(buildFile);
      sidecars.push(sidecar);
      fs.mkdirSync(SIDECAR_DIR, { recursive: true });
      fs.writeFileSync(sidecar, JSON.stringify({
        kind: 'gradle',
        buildFile,
        buildFileMtime: fs.statSync(buildFile).mtimeMs,
        buildInputs: await readBuildInputs(buildFile, 'gradle'),
        // What the declared view reads from the root build file.
        declared: [
          { groupId: 'com.example', artifactId: 'gsdk', version: '1.0.0', scope: 'compile' },
          { groupId: 'com.example', artifactId: 'vlib', version: '$vlibVersion', scope: 'compile' },
        ],
        tree: 'declared',
        resolveError: 'Process timed out after 60000ms',
        lastResolveAttempt: Date.now(),
      }));
      return dir;
    }

    beforeEach(() => {
      cached('com.example:gsdk:1.0.0', 'a1', 'gsdk-1.0.0.jar', f => writeJar(f, { 'com/example/gsdk/Api.class': 'x' }));
      cached('com.example:gsdk:1.0.0', 'b2', 'gsdk-1.0.0-sources.jar', f => writeJar(f, { 'com/example/gsdk/Api.java': source('com.example.gsdk.Api', 'Api.') }));
      cached('com.example:gsdk:1.0.0', 'c3', 'gsdk-1.0.0.pom', f => fs.writeFileSync(f,
        '<project><groupId>com.example</groupId><artifactId>gsdk</artifactId><version>1.0.0</version><dependencies>' +
        '<dependency><groupId>com.example</groupId><artifactId>gbase</artifactId><version>1.0.0</version><scope>runtime</scope></dependency>' +
        '</dependencies></project>'));
      cached('com.example:gbase:1.0.0', 'd4', 'gbase-1.0.0.jar', f => writeJar(f, { 'com/example/gbase/Dto.class': 'x' }));
      cached('com.example:gbase:1.0.0', 'e5', 'gbase-1.0.0-sources.jar', f => writeJar(f, { 'com/example/gbase/Dto.java': source('com.example.gbase.Dto', 'Dto.') }));
      mavenJar('com.example:vlib:2.0.0', ['com.example.VLib'], { 'com.example.VLib': source('com.example.VLib', 'VLib.') });
      mavenJar('com.example:sub-dep:1.0.0', ['com.example.SubDep'], { 'com.example.SubDep': source('com.example.SubDep', 'SubDep.') });
    });

    const policy = async (className: string, dir: string) => (await read(className, dir))._meta.resolved[className];

    it('reads a class of a dependency found through a POM of the Gradle cache, unpinned', async () => {
      const dir = await gradleProject('transitive');
      const result = await read('com.example.gbase.Dto', dir);
      expect(result._meta.project).toMatchObject({ kind: 'gradle', tree: 'declared' });
      expect(result._meta.resolved['com.example.gbase.Dto']).toEqual({ artifact: 'com.example:gbase:1.0.0', policy: 'cache-wide' });
      expect(result.classes[0].source).toContain('Dto.');
    });

    it('pins the direct dependencies of every build file with a literal version', async () => {
      const dir = await gradleProject('direct');
      expect(await policy('com.example.gsdk.Api', dir)).toEqual({ artifact: 'com.example:gsdk:1.0.0', policy: 'project-pinned' });
      expect(await policy('com.example.SubDep', dir)).toEqual({ artifact: 'com.example:sub-dep:1.0.0', policy: 'project-pinned' });
    });

    it('reads a dependency whose version is a Gradle property from a local version', async () => {
      const dir = await gradleProject('property-version');
      expect(await policy('com.example.VLib', dir)).toEqual({ artifact: 'com.example:vlib:2.0.0', policy: 'cache-wide' });
    });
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
    expect(classes!.get('com.example.Top')).toEqual([
      { groupId: 'com.example', artifactId: 'mixed', version: '1.0.0', mainJar: jar, match: 'project' },
    ]);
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

  it('builds the classes of a 300-jar tree from cached listings without opening a jar', async () => {
    const coordinates: ProjectDep[] = [];
    for (let i = 0; i < 300; i++) {
      const classes = Array.from({ length: 50 }, (_, c) => `com.example.lib${i}.C${c}`);
      writeJar(path.join(repoDir, 'com', 'example', `lib${i}`, '1.0.0', `lib${i}-1.0.0.jar`),
        Object.fromEntries(classes.map(c => [`${c.replace(/\./g, '/')}.class`, 'x'])));
      coordinates.push(dep(`com.example:lib${i}:1.0.0`));
    }
    const context: ProjectContext = { kind: 'maven', declared: [], tree: 'resolved', resolved: { coordinates, rawText: '' } };
    expect((await getProjectClasses(context))!.size).toBe(15_000);

    // The next process: every listing is cached. A time bound would not hold
    // under a loaded test run; opening no jar is what keeps it fast.
    resetProjectClasses();
    const open = vi.spyOn(yauzl, 'open');
    expect((await getProjectClasses(context))!.size).toBe(15_000);
    expect(open).not.toHaveBeenCalled();
  });
});
