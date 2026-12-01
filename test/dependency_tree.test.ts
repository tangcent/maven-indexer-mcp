import { describe, it, expect } from 'vitest';
import { parseDependencyTreeOutput } from '../packages/engine/src/project_context.js';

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
      '[INFO] ',
      '[INFO] --- dependency:3.6.1:tree (default-cli) @ app ---',
      '[INFO] com.example:app:jar:1.0.0',
      '[INFO] +- org.x:lib:jar:1.2.3:compile',
      '[INFO] |  \\- org.y:transitive:jar:3.4:runtime',
      '[INFO] +- com.example:sdk:jar:jdk11:2026.10.27:compile',
      '[INFO] +- com.example:core:test-jar:tests:1.0.0:test',
      '[INFO] +- com.example:beans:ejb-client:2.0.0:compile',
      '[INFO] +- com.example:snap:jar:2026.12.01-SNAPSHOT:compile',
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

    it('reads the version of a dependency with a classifier, not the classifier', () => {
      expect(find('sdk')).toEqual({ groupId: 'com.example', artifactId: 'sdk', version: '2026.10.27', scope: 'compile' });
      expect(find('core')).toEqual({ groupId: 'com.example', artifactId: 'core', version: '1.0.0', scope: 'test' });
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
      expect(find('module-b')).toEqual({ groupId: 'com.example', artifactId: 'module-b', version: '1.0.0', scope: undefined });
    });

    it('keeps the first version of a dependency two modules resolve', () => {
      expect(find('lib')?.version).toBe('1.2.3');
      expect(find('only-b')?.version).toBe('7.0');
    });

    it('reads nothing else from the build log', () => {
      expect(parsed().map(d => d.artifactId)).toEqual([
        'app', 'lib', 'transitive', 'sdk', 'core', 'beans', 'snap', 'opt', 'managed', 'module-b', 'only-b',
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
  });
});
