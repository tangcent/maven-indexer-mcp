import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import { parseDependencyTreeOutput, getProjectContext, readBuildInputs } from '../packages/engine/src/project_context.js';

const SIDECAR_DIR = path.join(os.homedir(), '.maven-indexer-mcp', 'projects');

function sidecarPathFor(buildFile: string): string {
  return path.join(SIDECAR_DIR, `${crypto.createHash('sha256').update(buildFile).digest('hex')}.json`);
}

/**
 * The resolved view is read from `mvn dependency:tree`, which writes each node
 * as `groupId:artifactId:type[:classifier]:version[:scope]` (the root has no
 * scope), and from `gradle dependencies`.
 */
describe('parseDependencyTreeOutput', () => {
  describe('Maven', () => {
    const output = [
      '[INFO] Scanning for projects...',
      '[INFO] ',
      '[INFO] ---------------------< com.example:app >----------------------',
      '[INFO] Building app 1.0.0',
      '[INFO]   from pom.xml',
      '[INFO] --------------------------------[ jar ]---------------------------------',
      '[INFO] Downloading from central: https://repo.maven.apache.org/maven2/org/x/lib/1.2.3/lib-1.2.3.pom',
      '[INFO] Downloading from corp: https://nexus.example.com/repository/public/com/example/merchant-base/2026.12.01-SNAPSHOT/maven-metadata.xml',
      '[INFO] Downloaded from corp: https://nexus.example.com/repository/public/com/example/merchant-base/2026.12.01-SNAPSHOT/maven-metadata.xml (1.0 kB at 16 kB/s)',
      '[WARNING] com.example:merchant-base:2026.12.01-SNAPSHOT/maven-metadata.xml failed to transfer from http://0.0.0.0/ during a previous attempt. This failure was cached in the local repository and',
      '[WARNING] Could not transfer metadata com.example:merchant-base:2026.12.01-SNAPSHOT/maven-metadata.xml from/to maven-default-http-blocker (http://0.0.0.0/): Blocked mirror for repositories: [corp (http://nexus.example.com/repository/public/, default, releases+snapshots)]',
      '[INFO] ',
      '[INFO] --- dependency:3.6.1:tree (default-cli) @ app ---',
      '[INFO] com.example:app:jar:1.0.0',
      '[INFO] +- org.x:lib:jar:1.2.3:compile',
      '[INFO] |  \\- org.y:transitive:jar:3.4:runtime',
      '[INFO] +- com.example:sdk:jar:jdk11:2026.10.27:compile',
      '[INFO] +- com.example:core:test-jar:tests:1.0.0:test',
      '[INFO] +- com.example:beans:ejb-client:2.0.0:compile',
      '[INFO] +- com.example:snap:jar:2026.12.01-SNAPSHOT:compile',
      '[INFO] |  \\- com.example:merchant-base:jar:2026.12.01-SNAPSHOT:compile',
      '[INFO] +- org.z:opt:jar:5.0:compile (optional)',
      '[INFO] \\- org.w:managed:jar:6.0:compile (version managed from 5.0)',
      '[INFO] ',
      '[INFO] ---------------------< com.example:module-b >--------------------',
      '[INFO] com.example:module-b:jar:linux:1.0.0',
      '[INFO] +- org.x:lib:jar:9.9.9:compile',
      '[INFO] \\- org.v:only-b:jar:7.0:provided',
      '[INFO] ------------------------------------------------------------------------',
      '[INFO] BUILD SUCCESS',
      '[INFO] Total time:  2.345 s',
      '[INFO] Finished at: 2026-12-01T10:00:00+08:00',
    ].join('\r\n');

    const parsed = () => parseDependencyTreeOutput(output, 'maven');
    const find = (artifactId: string) => parsed().find(d => d.artifactId === artifactId);

    it('reads the version and scope of a dependency', () => {
      expect(find('lib')).toEqual({ groupId: 'org.x', artifactId: 'lib', version: '1.2.3', scope: 'compile' });
      expect(find('transitive')).toEqual({ groupId: 'org.y', artifactId: 'transitive', version: '3.4', scope: 'runtime' });
    });

    it('reads the version and the classifier of a dependency with a classifier', () => {
      expect(find('sdk')).toEqual({ groupId: 'com.example', artifactId: 'sdk', version: '2026.10.27', scope: 'compile', classifier: 'jdk11' });
      expect(find('core')).toEqual({ groupId: 'com.example', artifactId: 'core', version: '1.0.0', scope: 'test', classifier: 'tests' });
    });

    it('reads a dependency of a type it does not list', () => {
      expect(find('beans')).toEqual({ groupId: 'com.example', artifactId: 'beans', version: '2.0.0', scope: 'compile' });
    });

    it('reads a snapshot version, and a node followed by a remark', () => {
      expect(find('snap')?.version).toBe('2026.12.01-SNAPSHOT');
      expect(find('opt')).toEqual({ groupId: 'org.z', artifactId: 'opt', version: '5.0', scope: 'compile' });
      expect(find('managed')).toEqual({ groupId: 'org.w', artifactId: 'managed', version: '6.0', scope: 'compile' });
    });

    it('reads the roots, with or without a classifier', () => {
      expect(find('app')).toEqual({ groupId: 'com.example', artifactId: 'app', version: '1.0.0', scope: undefined });
      expect(find('module-b')).toEqual({ groupId: 'com.example', artifactId: 'module-b', version: '1.0.0', scope: undefined, classifier: 'linux' });
    });

    it('reads a dependency from its node, not from a log line that names it first', () => {
      expect(find('merchant-base')).toEqual({ groupId: 'com.example', artifactId: 'merchant-base', version: '2026.12.01-SNAPSHOT', scope: 'compile' });
    });

    it('keeps the first version of a dependency two modules resolve', () => {
      expect(find('lib')?.version).toBe('1.2.3');
      expect(find('only-b')?.version).toBe('7.0');
    });

    it('reads nothing else from the build log', () => {
      expect(parsed().map(d => d.artifactId)).toEqual([
        'app', 'lib', 'transitive', 'sdk', 'core', 'beans', 'snap', 'merchant-base', 'opt', 'managed', 'module-b', 'only-b',
      ]);
    });
  });

  describe('Gradle', () => {
    const output = [
      '',
      '> Task :dependencies',
      '',
      'compileClasspath - Compile classpath for source set \'main\'.',
      '+--- org.x:lib:1.2.3',
      '+--- org.y:mediated:1.0 -> 2.0',
      '|    \\--- org.z:nested:3.0',
      '\\--- org.x:lib:1.2.3 (*)',
      '',
      'BUILD SUCCESSFUL in 1s',
    ].join('\n');

    it('reads coordinates and mediated versions as before', () => {
      expect(parseDependencyTreeOutput(output, 'gradle')).toEqual([
        { groupId: 'org.x', artifactId: 'lib', version: '1.2.3', scope: undefined },
        { groupId: 'org.y', artifactId: 'mediated', version: '2.0' },
        { groupId: 'org.z', artifactId: 'nested', version: '3.0', scope: undefined },
      ]);
    });

    it('reads no coordinate from a URL with a port', () => {
      const failed = [
        '+--- org.x:lib:1.2.3',
        '',
        '* What went wrong:',
        "Could not resolve all files for configuration ':runtimeClasspath'.",
        '> Could not find org.x:missing:1.0.',
        '  Searched in the following locations:',
        '    - https://nexus.example.com:8443/repository/public/org/x/missing/1.0/missing-1.0.pom',
      ].join('\n');
      expect(parseDependencyTreeOutput(failed, 'gradle').map(d => `${d.groupId}:${d.artifactId}:${d.version}`)).toEqual([
        'org.x:lib:1.2.3',
      ]);
    });
  });
});

/**
 * A sidecar keeps the raw output of the tree command next to the coordinates
 * read from it, so a sidecar written by an older parser is read again with the
 * current one instead of serving what the older one misread until the build
 * file changes.
 */
describe('a cached resolved tree', () => {
  let tmpDir: string;
  const written: string[] = [];

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tree-sidecar-'));
  });

  afterEach(() => {
    for (const file of written.splice(0)) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  /** A project whose sidecar holds `coordinates` read from `rawText`. */
  async function cachedProject(name: string, buildFileName: string, kind: 'maven' | 'gradle', coordinates: object[], rawText: string): Promise<string> {
    const dir = path.join(tmpDir, name);
    fs.mkdirSync(dir);
    const buildFile = path.join(dir, buildFileName);
    fs.writeFileSync(buildFile, kind === 'maven' ? '<project><groupId>com.example</groupId><artifactId>app</artifactId><version>1.0.0</version></project>' : "plugins { id 'java' }\n");
    fs.mkdirSync(SIDECAR_DIR, { recursive: true });
    const sidecar = sidecarPathFor(buildFile);
    written.push(sidecar);
    fs.writeFileSync(sidecar, JSON.stringify({
      kind,
      buildFile,
      buildFileMtime: fs.statSync(buildFile).mtimeMs,
      buildInputs: await readBuildInputs(buildFile, kind),
      declared: [],
      tree: 'resolved',
      resolved: { coordinates, rawText },
      lastResolveAttempt: Date.now(),
    }));
    return dir;
  }

  it('is read again from its raw output', async () => {
    const raw = [
      '[INFO] com.example:app:jar:1.0.0',
      '[INFO] +- com.example:sdk:jar:jdk11:2026.10.27:compile',
      '[INFO] \\- org.w:last:jar:6.0:compile',
    ].join('\n');
    // What the parser before the fix stored: the classifier as the version, and no last child.
    const stale = [
      { groupId: 'com.example', artifactId: 'app', version: '1.0.0' },
      { groupId: 'com.example', artifactId: 'sdk', version: 'jdk11', scope: '2026.10.27' },
    ];
    const ctx = await getProjectContext(await cachedProject('maven', 'pom.xml', 'maven', stale, raw));
    expect(ctx.tree).toBe('resolved');
    expect(ctx.resolved?.coordinates).toEqual([
      { groupId: 'com.example', artifactId: 'app', version: '1.0.0', scope: undefined },
      { groupId: 'com.example', artifactId: 'sdk', version: '2026.10.27', scope: 'compile', classifier: 'jdk11' },
      { groupId: 'org.w', artifactId: 'last', version: '6.0', scope: 'compile' },
    ]);
  });

  it('is read again with the parser of its build tool', async () => {
    const raw = ['+--- org.x:lib:1.2.3', '\\--- org.z:last:3.0'].join('\n');
    const ctx = await getProjectContext(await cachedProject('gradle', 'build.gradle', 'gradle', [{ groupId: 'org.x', artifactId: 'lib', version: '1.2.3' }], raw));
    expect(ctx.resolved?.coordinates.map(c => `${c.artifactId}:${c.version}`)).toEqual(['lib:1.2.3', 'last:3.0']);
  });

  it('keeps its coordinates when it has no raw output', async () => {
    const kept = [{ groupId: 'org.x', artifactId: 'lib', version: '1.0.0' }];
    const ctx = await getProjectContext(await cachedProject('no-raw', 'pom.xml', 'maven', kept, ''));
    expect(ctx.resolved?.coordinates).toEqual(kept);
  });

  it('keeps its coordinates when the raw output was cut short', async () => {
    // The coordinates were read from the whole output; the sidecar keeps 200,000 characters of it.
    const kept = [{ groupId: 'org.x', artifactId: 'lib', version: '1.0.0' }, { groupId: 'org.y', artifactId: 'late', version: '2.0.0' }];
    const raw = '[INFO] +- org.x:lib:jar:1.0.0:compile\n'.padEnd(200_000, ' ') + '\n... (truncated 5000 chars, raw output exceeds 200000 chars)';
    const ctx = await getProjectContext(await cachedProject('cut', 'pom.xml', 'maven', kept, raw));
    expect(ctx.resolved?.coordinates).toEqual(kept);
  });
});
