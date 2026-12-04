/**
 * Shared test fixtures: builds real Maven artifacts (compiled .class inside a
 * JAR + POM, optional resources) under a temp repository root, so tests can
 * exercise the indexer against data shaped like a genuine local ~/.m2.
 *
 * Requires `javac` and `jar` on PATH (CI installs a JDK).
 */
import fs from 'fs';
import path from 'path';
import os from 'os';
import zlib from 'zlib';
import { execSync } from 'child_process';

export interface ResourceSpec {
  /** Path inside the JAR, e.g. `META-INF/spring.factories`. */
  path: string;
  content: string;
}

/**
 * Creates `<repoRoot>/<group/path>/<artifactId>/<version>/` containing
 * `<artifactId>-<version>.jar` and `.pom`.
 *
 * @param className Fully qualified class name to compile into the JAR.
 * @param resources Extra entries to put in the JAR.
 * @param extraMethods Number of additional `mN()` methods to generate — used to
 *   build payloads that exceed the explore line budget.
 */
export function buildArtifact(
  repoRoot: string,
  groupId: string,
  artifactId: string,
  version: string,
  className: string,
  resources: ResourceSpec[] = [],
  extraMethods = 0,
): string {
  const groupPath = groupId.replace(/\./g, '/');
  const artifactDir = path.join(repoRoot, groupPath, artifactId, version);
  fs.mkdirSync(artifactDir, { recursive: true });

  const pkg = className.substring(0, className.lastIndexOf('.'));
  const simpleName = className.substring(className.lastIndexOf('.') + 1);
  const pkgPath = pkg.replace(/\./g, '/');

  const srcDir = path.join(artifactDir, '.src-tmp');
  fs.mkdirSync(path.join(srcDir, pkgPath), { recursive: true });

  const methods = Array.from({ length: extraMethods }, (_, i) => `  public int m${i}() { return ${i}; }`).join('\n');
  fs.writeFileSync(
    path.join(srcDir, pkgPath, `${simpleName}.java`),
    `package ${pkg};\npublic class ${simpleName} {\n  public String echo(String s) { return s; }\n${methods}\n}\n`,
  );
  execSync(`javac "${path.join(srcDir, pkgPath, `${simpleName}.java`)}"`);

  for (const res of resources) {
    const target = path.join(srcDir, res.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, res.content);
  }

  const jarPath = path.join(artifactDir, `${artifactId}-${version}.jar`);
  execSync(`jar -cf "${jarPath}" -C "${srcDir}" .`);

  fs.writeFileSync(
    path.join(artifactDir, `${artifactId}-${version}.pom`),
    `<project><modelVersion>4.0.0</modelVersion><groupId>${groupId}</groupId><artifactId>${artifactId}</artifactId><version>${version}</version></project>`,
  );

  fs.rmSync(srcDir, { recursive: true, force: true });
  return artifactDir;
}

/**
 * Writes a JAR (a zip of stored entries) holding `entries`, entry name to
 * content, without starting the `jar` tool: tests that need many JARs, or
 * entries a compiler would not produce, stay fast.
 */
export function writeJar(file: string, entries: Record<string, string | Buffer>): void {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [entryName, content] of Object.entries(entries)) {
    const name = Buffer.from(entryName, 'utf8');
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
    const crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // local file header
    local.writeUInt16LE(20, 4); // version needed
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // stored
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    parts.push(local, name, data);

    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0); // central directory header
    header.writeUInt16LE(20, 4); // version made by
    header.writeUInt16LE(20, 6); // version needed
    header.writeUInt16LE(0x0800, 8);
    header.writeUInt32LE(crc, 16);
    header.writeUInt32LE(data.length, 20);
    header.writeUInt32LE(data.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE(offset, 42);
    central.push(header, name);
    offset += local.length + name.length + data.length;
  }
  const centralSize = central.reduce((n, b) => n + b.length, 0);
  const count = Object.keys(entries).length;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); // end of central directory
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat([...parts, ...central, end]));
}

/** Creates an isolated temp dir with its own DB + fake repositories. */
export function createTempWorkspace(prefix: string): {
  tmpDir: string;
  repoDir: string;
  dbFile: string;
} {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const repoDir = path.join(tmpDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  return { tmpDir, repoDir, dbFile: path.join(tmpDir, 'index.sqlite') };
}

/** Points the env at the temp workspace and resets engine singletons. */
export function applyEnv(env: Record<string, string | undefined>): void {
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}
