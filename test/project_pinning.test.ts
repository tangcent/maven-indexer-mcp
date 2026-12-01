import { describe, it, expect } from 'vitest';
import type { Artifact, ProjectContext } from '@maven-indexer/engine';
import { pickProjectArtifact } from '../packages/engine/src/explore.js';

/**
 * Which version of a class a project pins. The candidates of a class hold one
 * version per groupId:artifactId, whichever the index lists first, so the
 * version the project uses is often not among them and is looked up exactly.
 * The resolved tree's version wins over the declared one (Req 3.2), whichever
 * of them the candidates happen to hold.
 */

let nextId = 1;

function artifact(coordinate: string, hasSource = true): Artifact {
  const [groupId, artifactId, version] = coordinate.split(':');
  return { id: nextId++, groupId, artifactId, version, abspath: `/repo/${artifactId}/${version}`, hasSource };
}

function dependency(coordinate: string) {
  const [groupId, artifactId, version] = coordinate.split(':');
  return { groupId, artifactId, version };
}

function project(declared: string[], resolved?: string[]): ProjectContext {
  return resolved
    ? { kind: 'maven', declared: declared.map(dependency), tree: 'resolved', resolved: { coordinates: resolved.map(dependency), rawText: '' } }
    : { kind: 'maven', declared: declared.map(dependency), tree: 'declared' };
}

/** An index holding these artifacts, looked up by exact coordinate. */
function index(...coordinates: string[]) {
  const held = new Map(coordinates.map(c => [c, artifact(c)]));
  return (groupId: string, artifactId: string, version: string) => held.get(`${groupId}:${artifactId}:${version}`);
}

function pick(candidates: string[], context: ProjectContext, lookup = index(...candidates)): string | undefined {
  const picked = pickProjectArtifact(candidates.map(c => artifact(c)), context, lookup);
  return picked && `${picked.groupId}:${picked.artifactId}:${picked.version}`;
}

describe('pickProjectArtifact', () => {
  const lib1 = 'com.example:lib:1.0.0';
  const lib2 = 'com.example:lib:2.0.0';
  const lib3 = 'com.example:lib:3.0.0';

  describe('with a resolved tree', () => {
    const declares1Resolves2 = project([lib1], [lib2]);

    it('takes the resolved version when the candidates hold it', () => {
      expect(pick([lib2], declares1Resolves2, index(lib1, lib2))).toBe(lib2);
    });

    it('looks the resolved version up when the candidates hold the declared one', () => {
      expect(pick([lib1], declares1Resolves2, index(lib1, lib2))).toBe(lib2);
    });

    it('looks the resolved version up when the candidates hold neither', () => {
      expect(pick([lib3], declares1Resolves2, index(lib1, lib2, lib3))).toBe(lib2);
    });

    it('takes the declared version the candidates hold when the resolved one is not indexed', () => {
      expect(pick([lib1], declares1Resolves2, index(lib1))).toBe(lib1);
    });

    it('looks the declared version up when the resolved one is not indexed', () => {
      expect(pick([lib3], declares1Resolves2, index(lib1, lib3))).toBe(lib1);
    });

    it('pins a dependency the project does not declare to its resolved version', () => {
      expect(pick([lib1], project([], [lib2]), index(lib1, lib2))).toBe(lib2);
    });

    it('prefers the resolved version of one artifact to the declared version of another', () => {
      // Both artifacts hold the class. The project declares old 1.0.0, which
      // the tree resolves to 1.5.0, not indexed; it resolves relocated 2.0.0.
      const context = project(['com.example:old:1.0.0'], ['com.example:old:1.5.0', 'com.example:relocated:2.0.0']);
      const lookup = index('com.example:old:1.0.0', 'com.example:relocated:1.0.0', 'com.example:relocated:2.0.0');
      expect(pick(['com.example:old:1.0.0', 'com.example:relocated:1.0.0'], context, lookup)).toBe('com.example:relocated:2.0.0');
    });

    it('takes a resolved version the candidates hold before one it has to look up', () => {
      const context = project([], ['com.example:a:2.0.0', 'com.example:b:3.0.0']);
      const lookup = index('com.example:a:1.0.0', 'com.example:a:2.0.0', 'com.example:b:3.0.0');
      expect(pick(['com.example:a:1.0.0', 'com.example:b:3.0.0'], context, lookup)).toBe('com.example:b:3.0.0');
    });
  });

  describe('with the declared tree only', () => {
    it('takes the declared version when the candidates hold it', () => {
      expect(pick([lib1], project([lib1]), index(lib1, lib2))).toBe(lib1);
    });

    it('looks the declared version up when the candidates hold another', () => {
      expect(pick([lib2], project([lib1]), index(lib1, lib2))).toBe(lib1);
    });
  });

  describe('without the version of the tree in the index', () => {
    it('takes a candidate with source', () => {
      const context = project(['com.example:a:1.0.0', 'com.example:b:1.0.0']);
      const candidates = [artifact('com.example:a:9.0.0', false), artifact('com.example:b:9.0.0', true)];
      const picked = pickProjectArtifact(candidates, context, index());
      expect(picked?.artifactId).toBe('b');
    });
  });

  describe('leaves the choice to the cache', () => {
    it('for a class no dependency of the project holds', () => {
      expect(pick(['com.example:other:1.0.0'], project([lib1], [lib2]))).toBeUndefined();
    });

    it('for a project without dependency data', () => {
      expect(pick([lib1], { kind: 'none', declared: [], tree: 'none' })).toBeUndefined();
    });
  });
});
