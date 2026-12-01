import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import path from 'path';
import fs from 'fs';
import { execSync } from 'child_process';
import yauzl from 'yauzl';
import { Indexer, Config, DB, explore, SourceParser, ClassParser } from '@maven-indexer/engine';
import { run as getClass } from '../packages/cli/src/commands/get-class.js';
import { createTempWorkspace } from './helpers/fixture.js';

/**
 * Where a sources JAR keeps the source of a class. Kotlin does not tie a file
 * to the directory of its package, so a sources JAR may hold it under a
 * directory named after the whole package (`com.example.shop/Foo.kt`), under
 * one that leaves out the common root package (`model/Foo.kt`), at its root,
 * or in a file named after another class of it (`Orders.kt`). Such a file is
 * taken when it declares the class's package. A class the sources JAR does not
 * hold is not decompiled from it: the caller reads it from the main JAR.
 *
 * The main JAR is compiled from Java here, as the tests have javac and no
 * Kotlin compiler; the lookup goes by file names and package declarations, so
 * the language of the bytecode does not matter to it.
 */

/** Classes compiled into the main JAR, by path under the source root. */
const JAVA = {
  'com/example/shop/AtPath.java': 'package com.example.shop;\npublic class AtPath {}\n',
  'com/example/shop/model/Dotted.java': 'package com.example.shop.model;\npublic class Dotted { public String id() { return ""; } }\n',
  'com/example/shop/model/RootLeft.java': 'package com.example.shop.model;\npublic class RootLeft {}\n',
  'com/example/shop/AtRoot.java': 'package com.example.shop;\npublic class AtRoot {}\n',
  'com/example/shop/Decoyed.java': 'package com.example.shop;\npublic class Decoyed {}\n',
  'com/example/shop/OnlyDecoy.java': 'package com.example.shop;\npublic class OnlyDecoy { public int onlyDecoyMarker() { return 1; } }\n',
  'com/example/shop/Commented.java': 'package com.example.shop;\npublic class Commented {}\n',
  'com/example/shop/Models.java': 'package com.example.shop;\npublic class Models {}\nclass Detail {}\n',
  'com/example/shop/Orders.java': 'package com.example.shop;\npublic class Orders {}\nclass Line {}\n',
  'com/example/shop/Bundle.java': 'package com.example.shop;\npublic class Bundle {}\nclass Stray {}\n',
  'com/example/shop/Outer.java': 'package com.example.shop;\npublic class Outer { public static class Inner {} }\n',
  'com/example/shop/Missing.java': 'package com.example.shop;\npublic class Missing { public int missingMarker() { return 2; } }\n',
  'NoPackage.java': 'public class NoPackage {}\n',
};

/** Compiled with -g:none, so their class files name no source file. */
const JAVA_NO_DEBUG = {
  'com/example/bare/Pack.java': 'package com.example.bare;\npublic class Pack {}\nclass Plain {}\n',
};

/** The sources JAR, entry name to content, as it is laid out. */
const SOURCES = {
  'com/example/shop/AtPath.kt': 'package com.example.shop\n\n/** At its package path. */\nclass AtPath\n',
  'com.example.shop/model/Dotted.kt': 'package com.example.shop.model\n\n/** Kept under a directory named after the whole package. */\ndata class Dotted(val id: String)\n',
  'model/RootLeft.kt': 'package com.example.shop.model\r\n\r\n/** The common root package is left out of the path. */\r\nclass RootLeft\r\n',
  'AtRoot.kt': 'package com.example.shop;\n\n/** At the root of the JAR. */\nclass AtRoot\n',
  'a-decoy/Decoyed.kt': 'package com.other\n\nclass Decoyed // the one of another package\n',
  'com.example.shop/Decoyed.kt': 'package com.example.shop\n\nclass Decoyed // the one of its package\n',
  'elsewhere/OnlyDecoy.kt': 'package com.example.other\n\nclass OnlyDecoy\n',
  'x/Commented.kt': '﻿/*\n * Licensed to nobody.\n * package com.wrong\n */\n// package com.wrong.too\n@file:JvmName("CommentedFile")\n\npackage com.example.shop\n\nclass Commented\n',
  'com.example.shop/Models.java': 'package com.example.shop;\npublic class Models {}\n/** One detail. */\nclass Detail {}\n',
  'com/example/shop/Orders.kt': 'package com.example.shop\n\ndata class Order(val id: String)\n\n/** One line of an order. */\ndata class Line(val sku: String)\n',
  'com/example/misc/Bundle.java': 'package com.example.misc;\npublic class Bundle {}\nclass Stray {}\n',
  'com.example.shop/Outer.kt': 'package com.example.shop\n\nclass Outer {\n    class Inner\n}\n',
  'src/NoPackage.java': '/** In the default package. */\npublic class NoPackage {}\n',
  'com/example/bare/Pack.java': 'package com.example.bare;\npublic class Pack {}\nclass Plain {}\n',
};

function writeTree(root: string, files: Record<string, string>): string[] {
  return Object.entries(files).map(([name, content]) => {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    return file;
  });
}

/**
 * Renames the file a class file says it was compiled from. javac names the
 * `.java` file; a Kotlin compiler names the `.kt` one. Constant pool entries
 * are referred to by index, so the UTF-8 entry may change its length.
 */
function setSourceFile(classFile: string, from: string, to: string): void {
  const entry = (s: string) => Buffer.concat([Buffer.from([1, s.length >> 8, s.length & 0xff]), Buffer.from(s, 'utf8')]);
  const bytes = fs.readFileSync(classFile);
  const at = bytes.indexOf(entry(from));
  if (at < 0) throw new Error(`${from} is not named in ${classFile}`);
  fs.writeFileSync(classFile, Buffer.concat([bytes.subarray(0, at), entry(to), bytes.subarray(at + entry(from).length)]));
}

/** Records the JARs yauzl opens until `stop` is called. */
function recordOpenedJars(): { opened: { isOpen: boolean }[]; stop: () => void } {
  const opened: { isOpen: boolean }[] = [];
  const open = yauzl.open;
  const spy = vi.spyOn(yauzl, 'open').mockImplementation(((file: string, options: any, callback: any) =>
    open.call(yauzl, file, options, (err: Error | null, zipfile: any) => {
      if (zipfile) opened.push(zipfile);
      callback(err, zipfile);
    })) as any);
  return { opened, stop: () => spy.mockRestore() };
}

async function captureStdout(action: () => Promise<void>): Promise<string> {
  const chunks: string[] = [];
  const spy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: any) => {
    chunks.push(String(chunk));
    return true;
  }) as any);
  try {
    await action();
  } finally {
    spy.mockRestore();
  }
  return chunks.join('');
}

describe('a class in a sources JAR', () => {
  let tmpDir: string;
  let classesDir: string;
  let mainJar: string;
  let sourcesJar: string;
  let savedEnv: Record<string, string | undefined>;

  const source = (className: string, classJar?: string) =>
    SourceParser.getClassDetail(sourcesJar, className, 'source', classJar);

  beforeAll(async () => {
    const ws = createTempWorkspace('sources-lookup-');
    tmpDir = ws.tmpDir;
    savedEnv = {
      DB_FILE: process.env.DB_FILE,
      MAVEN_REPO_PATH: process.env.MAVEN_REPO_PATH,
      GRADLE_REPO_PATH: process.env.GRADLE_REPO_PATH,
      MAVEN_INDEXER_CFR_PATH: process.env.MAVEN_INDEXER_CFR_PATH,
    };
    process.env.DB_FILE = ws.dbFile;
    process.env.MAVEN_REPO_PATH = ws.repoDir;
    process.env.GRADLE_REPO_PATH = path.join(tmpDir, 'no-gradle');
    process.env.MAVEN_INDEXER_CFR_PATH = path.resolve(__dirname, '..', 'packages', 'engine', 'lib', 'cfr-0.152.jar');

    DB.reset();
    Config.reset();
    (Indexer as any).instance = undefined;
    const config = await Config.getInstance();
    config.localRepository = ws.repoDir;
    config.gradleRepository = '';

    const artifactDir = path.join(ws.repoDir, 'com', 'example', 'shop', '1.0.0');
    fs.mkdirSync(artifactDir, { recursive: true });
    classesDir = path.join(tmpDir, 'classes');
    const quoted = (files: string[]) => files.map(f => `"${f}"`).join(' ');
    execSync(`javac -d "${classesDir}" ${quoted(writeTree(path.join(tmpDir, 'java'), JAVA))}`);
    execSync(`javac -g:none -d "${classesDir}" ${quoted(writeTree(path.join(tmpDir, 'java-no-debug'), JAVA_NO_DEBUG))}`);
    setSourceFile(path.join(classesDir, 'com', 'example', 'shop', 'Line.class'), 'Orders.java', 'Orders.kt');
    mainJar = path.join(artifactDir, 'shop-1.0.0.jar');
    execSync(`jar -cf "${mainJar}" -C "${classesDir}" .`);

    const sourcesDir = path.join(tmpDir, 'sources');
    writeTree(sourcesDir, SOURCES);
    sourcesJar = path.join(artifactDir, 'shop-1.0.0-sources.jar');
    execSync(`jar -cf "${sourcesJar}" -C "${sourcesDir}" .`);
    fs.writeFileSync(
      path.join(artifactDir, 'shop-1.0.0.pom'),
      '<project><modelVersion>4.0.0</modelVersion><groupId>com.example</groupId><artifactId>shop</artifactId><version>1.0.0</version></project>',
    );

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

  describe('the SourceFile attribute', () => {
    const parse = (...segments: string[]) => ClassParser.parse(fs.readFileSync(path.join(classesDir, ...segments)));

    it('names the file a class was compiled from', () => {
      expect(parse('com', 'example', 'shop', 'AtPath.class').sourceFile).toBe('AtPath.java');
      expect(parse('com', 'example', 'shop', 'Detail.class').sourceFile).toBe('Models.java');
      expect(parse('com', 'example', 'shop', 'Line.class').sourceFile).toBe('Orders.kt');
    });

    it('is absent from a class compiled without debug information', () => {
      expect(parse('com', 'example', 'bare', 'Plain.class').sourceFile).toBeUndefined();
    });
  });

  describe('is read from a file', () => {
    it('at the path of its package', async () => {
      const detail = await source('com.example.shop.AtPath');
      expect(detail).toMatchObject({ className: 'com.example.shop.AtPath', language: 'kotlin' });
      expect(detail?.source).toContain('At its package path.');
    });

    it('under a directory named after the whole package', async () => {
      const detail = await source('com.example.shop.model.Dotted');
      expect(detail?.language).toBe('kotlin');
      expect(detail?.source).toContain('data class Dotted(val id: String)');
    });

    it('under a directory that leaves out the common root package', async () => {
      const detail = await source('com.example.shop.model.RootLeft');
      expect(detail?.source).toContain('The common root package is left out of the path.');
    });

    it('at the root of the JAR, with a semicolon after the package', async () => {
      const detail = await source('com.example.shop.AtRoot');
      expect(detail?.source).toContain('At the root of the JAR.');
    });

    it('whose package comes after a BOM, comments that mention packages, and a file annotation', async () => {
      const detail = await source('com.example.shop.Commented');
      expect(detail?.source).toContain('class Commented');
    });

    it('of the default package that declares no package', async () => {
      const detail = await source('NoPackage');
      expect(detail).toMatchObject({ language: 'java' });
      expect(detail?.source).toContain('In the default package.');
    });

    it('of its own package when a file of the same name declares another package', async () => {
      const detail = await source('com.example.shop.Decoyed');
      expect(detail?.source).toContain('the one of its package');
    });

    it('named after another class, by the file the class file names', async () => {
      const detail = await source('com.example.shop.Detail', mainJar);
      expect(detail).toMatchObject({ className: 'com.example.shop.Detail', language: 'java' });
      expect(detail?.source).toContain('One detail.');
    });

    it('in Kotlin named after another class, by the file the class file names', async () => {
      const detail = await source('com.example.shop.Line', mainJar);
      expect(detail?.language).toBe('kotlin');
      expect(detail?.source).toContain('data class Line(val sku: String)');
    });

    it('for docs as for source', async () => {
      const detail = await SourceParser.getClassDetail(sourcesJar, 'com.example.shop.model.Dotted', 'docs');
      expect(detail?.doc).toContain('Kept under a directory named after the whole package.');
    });
  });

  describe('is not read', () => {
    it('from a file of the same name that declares another package only', async () => {
      await expect(source('com.example.shop.OnlyDecoy', mainJar)).resolves.toBeNull();
    });

    it('from a file named after another class without the JAR of the class file', async () => {
      await expect(source('com.example.shop.Detail')).resolves.toBeNull();
    });

    it('from the file the class file names when that file declares another package', async () => {
      await expect(source('com.example.shop.Stray', mainJar)).resolves.toBeNull();
    });

    it('from a file named after another class when the class file names no source file', async () => {
      await expect(source('com.example.bare.Plain', mainJar)).resolves.toBeNull();
    });

    it('for a nested class from anywhere but its path', async () => {
      await expect(source('com.example.shop.Outer', mainJar)).resolves.toMatchObject({ language: 'kotlin' });
      await expect(source('com.example.shop.Outer$Inner', mainJar)).resolves.toBeNull();
    });

    it('when the sources JAR lacks it, and is not decompiled from that JAR', async () => {
      await expect(source('com.example.shop.Missing', mainJar)).resolves.toBeNull();
    });

    it('from a sources JAR that cannot be opened', async () => {
      const broken = path.join(tmpDir, 'broken-1.0.0-sources.jar');
      fs.writeFileSync(broken, 'not a zip');
      await expect(SourceParser.getClassDetail(broken, 'com.example.shop.AtPath', 'source', mainJar)).resolves.toBeNull();
    });
  });

  it.each([
    ['when it stops at the first match', 'com.example.shop.AtPath'],
    ['after reading the files of the same name', 'com.example.shop.model.Dotted'],
    ['after reading the class file', 'com.example.shop.Line'],
    ['when nothing matches', 'com.example.shop.Missing'],
  ])('closes the JARs it opens %s', async (_, className) => {
    const recorder = recordOpenedJars();
    try {
      await source(className, mainJar);
    } finally {
      recorder.stop();
    }
    expect(recorder.opened.length).toBeGreaterThan(0);
    expect(recorder.opened.filter(z => z.isOpen)).toEqual([]);
  });

  describe('explore', () => {
    const exploreSource = async (className: string) =>
      (await explore({ identifiers: [className], include: ['source'] })).classes[0];

    it('returns the Kotlin source kept under a directory named after the package', async () => {
      const entry = await exploreSource('com.example.shop.model.Dotted');
      expect(entry).toMatchObject({ artifact: 'com.example:shop:1.0.0', language: 'kotlin' });
      expect(entry.source).toContain('Kept under a directory named after the whole package.');
    });

    it('returns the source of a class declared in a file named after another class', async () => {
      const entry = await exploreSource('com.example.shop.Line');
      expect(entry.language).toBe('kotlin');
      expect(entry.source).toContain('One line of an order.');
    });

    it('decompiles a class whose sources JAR holds a file of its name in another package only', async () => {
      const entry = await exploreSource('com.example.shop.OnlyDecoy');
      expect(entry.language).toBe('java');
      expect(entry.source).toContain('onlyDecoyMarker');
    });

    it('decompiles a class its sources JAR lacks', async () => {
      const result = await explore({ identifiers: ['com.example.shop.Missing'], include: ['source'] });
      expect(result._meta.unresolved).toEqual([]);
      expect(result.classes[0]).toMatchObject({ artifact: 'com.example:shop:1.0.0', language: 'java' });
      expect(result.classes[0].source).toContain('missingMarker');
    });
  });

  it('get-class prints the source of a class kept away from its package path', async () => {
    const out = await captureStdout(() => getClass('com.example.shop.Line', { type: 'source', json: false }));
    expect(out).toContain('```kotlin');
    expect(out).toContain('data class Line(val sku: String)');
    expect(out).not.toContain('decompiled');
  });
});
