import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'path';
import fs from 'fs';
import { execSync } from 'child_process';
import { Indexer, Config, DB, explore } from '@maven-indexer/engine';
import { buildArtifact, createTempWorkspace } from './helpers/fixture.js';

/**
 * Exact class lookups: a fully qualified name answers the class of exactly
 * that name with the artifacts that hold it, the same answer the full-text
 * search gave once filtered to that name. A name that is not indexed is looked
 * for as a class nested in an indexed one, longest enclosing name first.
 */
describe('class lookup', () => {
  let tmpDir: string;
  let repoDir: string;
  let dbFile: string;
  let savedEnv: Record<string, string | undefined>;

  beforeAll(async () => {
    const ws = createTempWorkspace('class-lookup-');
    tmpDir = ws.tmpDir;
    repoDir = ws.repoDir;
    dbFile = ws.dbFile;
    savedEnv = {
      DB_FILE: process.env.DB_FILE,
      MAVEN_REPO_PATH: process.env.MAVEN_REPO_PATH,
      GRADLE_REPO_PATH: process.env.GRADLE_REPO_PATH,
    };
    process.env.DB_FILE = dbFile;
    process.env.MAVEN_REPO_PATH = repoDir;
    process.env.GRADLE_REPO_PATH = path.join(tmpDir, 'no-gradle');

    DB.reset();
    Config.reset();
    (Indexer as any).instance = undefined;
    const config = await Config.getInstance();
    config.localRepository = repoDir;
    config.gradleRepository = '';

    buildArtifact(repoDir, 'com.example', 'greeter', '1.0.0', 'com.example.Greeter');
    buildArtifact(repoDir, 'com.example', 'greeter', '2.0.0', 'com.example.Greeter');
    buildArtifact(repoDir, 'com.other', 'greeter-copy', '1.0.0', 'com.example.Greeter');
    buildArtifact(repoDir, 'com.example', 'ids', '1.0.0', 'com.example.Id');
    buildNestedArtifact(repoDir);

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

  describe('findClass', () => {
    it.each([
      'com.example.Greeter',
      'com.example.Id',
      'com.example.Outer',
    ])('answers %s as the full-text search filtered to the name does', (name) => {
      const indexer = Indexer.getInstance();
      const before = indexer.searchClass(name).find(m => m.className === name);
      expect(before).toBeDefined();
      expect(indexer.findClass(name)).toEqual(before);
    });

    it('lists every artifact that holds the class', () => {
      const found = Indexer.getInstance().findClass('com.example.Greeter');
      expect(found?.artifacts.map(a => `${a.groupId}:${a.artifactId}`).sort())
        .toEqual(['com.example:greeter', 'com.other:greeter-copy']);
    });

    it.each([
      ['a prefix of an indexed name', 'com.example.Greet'],
      ['the name in another case', 'com.example.greeter'],
      ['a class that is not indexed', 'com.example.Missing'],
      ['a nested class, which the index does not hold', 'com.example.Outer.Inner'],
      ['a package', 'com.example'],
    ])('answers nothing for %s', (_label, name) => {
      expect(Indexer.getInstance().findClass(name)).toBeUndefined();
    });
  });

  describe('findEnclosingClasses', () => {
    it('finds the indexed class a nested name is declared in, with its binary name', () => {
      const found = Indexer.getInstance().findEnclosingClasses('com.example.Outer.Inner.Deep');
      expect(found.map(f => [f.className, f.resolvedName])).toEqual([
        ['com.example.Outer', 'com.example.Outer$Inner$Deep'],
      ]);
      expect(found[0].artifacts.map(a => a.artifactId)).toEqual(['outer']);
    });

    it('answers the enclosing class as findClass does', () => {
      const [found] = Indexer.getInstance().findEnclosingClasses('com.example.Greeter.Missing');
      const { resolvedName, ...rest } = found;
      expect(resolvedName).toBe('com.example.Greeter$Missing');
      expect(rest).toEqual(Indexer.getInstance().findClass('com.example.Greeter'));
    });

    it('answers nothing when no prefix of the name is an indexed class', () => {
      expect(Indexer.getInstance().findEnclosingClasses('com.example.Missing.Thing')).toEqual([]);
      expect(Indexer.getInstance().findEnclosingClasses('Plain')).toEqual([]);
    });
  });

  describe('explore', () => {
    it('reads a nested class from the artifact of the class it is declared in', async () => {
      const result = await explore({ identifiers: ['com.example.Outer.Inner'], include: ['signatures'] });
      expect(result._meta.unresolved).toEqual([]);
      expect(result._meta.resolved['com.example.Outer.Inner']?.artifact).toBe('com.example:outer:1.0.0');
      expect(result.classes[0].signatures?.join('\n')).toContain('hi()');
    });

    it('reads a class nested two levels deep', async () => {
      const result = await explore({ identifiers: ['com.example.Outer.Inner.Deep'], include: ['signatures'] });
      expect(result._meta.unresolved).toEqual([]);
      expect(result.classes[0].signatures?.join('\n')).toContain('deep()');
    });

    it('reports a name that is neither indexed nor nested in an indexed class', async () => {
      const result = await explore({ identifiers: ['com.example.Missing.Thing'], include: ['signatures'] });
      expect(result.classes).toEqual([]);
      expect(result._meta.unresolved).toEqual(['com.example.Missing.Thing']);
    });
  });
});

/** An artifact whose only top-level class declares a nested class, which declares another. */
function buildNestedArtifact(repoRoot: string): void {
  const artifactDir = path.join(repoRoot, 'com', 'example', 'outer', '1.0.0');
  const srcDir = path.join(artifactDir, '.src-tmp');
  fs.mkdirSync(path.join(srcDir, 'com', 'example'), { recursive: true });
  const source = path.join(srcDir, 'com', 'example', 'Outer.java');
  fs.writeFileSync(source, [
    'package com.example;',
    'public class Outer {',
    '  public String outer() { return ""; }',
    '  public static class Inner {',
    '    public String hi() { return ""; }',
    '    public static class Deep { public String deep() { return ""; } }',
    '  }',
    '}',
  ].join('\n'));
  execSync(`javac "${source}"`);
  fs.rmSync(source);
  execSync(`jar -cf "${path.join(artifactDir, 'outer-1.0.0.jar')}" -C "${srcDir}" .`);
  fs.writeFileSync(
    path.join(artifactDir, 'outer-1.0.0.pom'),
    '<project><modelVersion>4.0.0</modelVersion><groupId>com.example</groupId><artifactId>outer</artifactId><version>1.0.0</version></project>',
  );
  fs.rmSync(srcDir, { recursive: true, force: true });
}
