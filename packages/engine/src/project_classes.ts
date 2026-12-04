/**
 * The classes of a project's dependency jars: for each class name, the jars of
 * the project's dependency tree that hold it, read from the jars of the exact
 * versions the project uses in the local repositories rather than from the
 * index. The version a project uses is often not indexed, and the classes a
 * new snapshot adds are not until the next index pass.
 *
 * `mvn dependency:tree` downloads POMs only, so the jar of a version the
 * project moved to may not be on disk until the project is built. Such a
 * dependency is read from another local version of the same artifact, chosen
 * as the index chooses among versions (`ArtifactResolver`), and marked with
 * the version the tree asked for. Those jars come after the jars of the exact
 * versions for every class.
 *
 * When `mvn dependency:tree` could not run, the declared view holds the direct
 * dependencies of the root POM only, often an aggregator. A Maven tree is then
 * approximated from the POMs of every module and those of the local
 * repository (`approximateTreeJars`).
 *
 * The listing of a jar (its top-level class names, from the central directory
 * only) is cached in the `jar_listings` table and read again when the jar's
 * size or mtime changes. The map is built once per process for each tree.
 *
 * INCLUDED_PACKAGES and EXCLUDED_PACKAGES scope the index only: every class of
 * a tree jar is listed here.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import yauzl from 'yauzl';
import { Config } from './config.js';
import { DB } from './db/index.js';
import { ArtifactResolver } from './artifact_resolver.js';
import { PomParser } from './pom_parser.js';
import type { Dependency, PomInfo } from './pom_parser.js';
import { findBuildFiles } from './project_context.js';
import type { Artifact } from './indexer.js';
import type { Layout } from './path_helpers.js';
import type { ProjectContext, ProjectDep } from './project_context.js';

/** A jar of a project's dependency tree. */
export interface TreeJar {
  groupId: string;
  artifactId: string;
  /** The version of the jar. */
  version: string;
  classifier?: string;
  mainJar: string;
  /** Present when the sources jar of the version exists. */
  sourcesJar?: string;
  /**
   * True when a class read from this jar is read at the version the project
   * uses: a version the resolved tree names, or the literal version a POM of
   * the project declares for a direct dependency. False for the transitive
   * dependencies of an approximated tree and for a stand-in.
   */
  projectVersion: boolean;
  /**
   * True when this is another local version standing in for the one asked
   * for, whose jar is not on disk, or for a dependency whose version is not
   * known (an approximated tree).
   */
  standIn: boolean;
  /** The version asked for, when this jar stands in for a named version. */
  requestedVersion?: string;
}

/**
 * Jars whose listing is read at once, and POMs read at once by an approximated
 * tree. Reading them one by one is bound by the latency of opening files
 * (seconds for a few hundred jars on Windows).
 */
const READ_CONCURRENCY = 16;

/** The dependencies an approximated tree walks at most, so a pathological repository cannot run it away. */
const MAX_APPROXIMATED = 5000;

/** Class maps by tree, for the life of the process. */
const classMaps = new Map<string, Promise<Map<string, TreeJar[]>>>();

/** Whether the listings of jars deleted from disk were dropped in this process. */
let pruned = false;

/**
 * The jars of the project's dependency tree that hold each class: the jars of
 * the versions asked for in tree order, then the stand-ins for dependencies
 * whose jar is missing, in tree order. The tree is the resolved one; for a
 * Maven project whose tree is not resolved, one approximated from the POMs on
 * disk (`approximateTreeJars`); for Gradle, the declared dependencies of a
 * concrete version. Undefined when there is no such tree. A dependency with no
 * local jar in any version is left out.
 */
export async function getProjectClasses(ctx: ProjectContext): Promise<Map<string, TreeJar[]> | undefined> {
  if (ctx.kind === 'none') return undefined;
  const approximate = ctx.tree !== 'resolved' && ctx.kind === 'maven' && ctx.buildFile;
  const coordinates = treeCoordinates(ctx);
  if (!approximate && coordinates.length === 0) return undefined;

  const config = await Config.getInstance();
  const tree = crypto.createHash('sha1')
    .update(approximate
      // The approximation follows the build files: the inputs they were read from.
      ? `approximate\n${JSON.stringify(ctx.buildInputs ?? null)}`
      : coordinates.map(c => `${c.groupId}:${c.artifactId}:${c.version}:${c.classifier ?? ''}`).join('\n'))
    .digest('hex');
  // A tree resolved again, other repositories or another version strategy make another map.
  const key = JSON.stringify([ctx.buildFile, config.localRepository, config.gradleRepository, config.versionResolutionStrategy, tree]);
  let classes = classMaps.get(key);
  if (!classes) {
    const { localRepository, gradleRepository } = config;
    classes = (approximate
      ? approximateTreeJars(ctx.buildFile!, localRepository, gradleRepository)
      : locateTreeJars(coordinates, localRepository, gradleRepository)
    ).then(buildClassMap);
    classMaps.set(key, classes);
    classes.catch(() => classMaps.delete(key));
  }
  return classes;
}

/** Forgets the class maps of this process, as a new process starts without them. For tests. */
export function resetProjectClasses(): void {
  classMaps.clear();
  pruned = false;
}

/** The coordinates of the tree: resolved, else declared with a concrete version. */
function treeCoordinates(ctx: ProjectContext): ProjectDep[] {
  const deps = ctx.tree === 'resolved' && ctx.resolved ? ctx.resolved.coordinates : ctx.declared;
  return deps.filter(d => d.version && !d.version.includes('${'));
}

/** The jars of `coordinates`, each at its version, else a stand-in. */
async function locateTreeJars(coordinates: ProjectDep[], mavenRepo: string, gradleRepo: string): Promise<TreeJar[]> {
  const jars: TreeJar[] = [];
  for (const dep of coordinates) {
    const found = locateJar(dep, dep.version!, mavenRepo, gradleRepo);
    const jar = found ? { ...found.jar, projectVersion: true } : await locateOtherVersion(dep, mavenRepo, gradleRepo);
    if (jar) jars.push(jar);
  }
  return jars;
}

/**
 * An approximation of the dependency tree of a Maven project whose tree could
 * not be resolved (no `mvn` on the PATH, a failing build, a timeout), read
 * from the POMs on disk: the dependencies every POM of the project declares,
 * in any scope, then breadth-first their compile and runtime dependencies,
 * not optional ones, read from the POM of each in the local repository. The
 * first version met for a groupId:artifactId wins, nearest first, as Maven
 * mediates; the project's own modules are left out.
 *
 * Only `${project.version}`, `${version}` and `${project.parent.version}`
 * are substituted. dependencyManagement, properties, parent POMs and BOM
 * imports are not emulated, which is what `mvn dependency:tree` is for: a
 * version they would set is missing here, and the best other local version
 * stands in for it. So only a direct dependency with a literal version whose
 * jar is on disk counts as the project's version.
 */
async function approximateTreeJars(buildFile: string, mavenRepo: string, gradleRepo: string): Promise<TreeJar[]> {
  const modules = (await mapConcurrently(findBuildFiles(buildFile, 'maven'), READ_CONCURRENCY, readPom))
    .filter((m): m is PomInfo => Boolean(m));
  const seen = new Set<string>();
  for (const m of modules) {
    if (m.groupId && m.artifactId) seen.add(`${m.groupId}:${m.artifactId}`);
  }

  type Met = { dep: ProjectDep; direct: boolean; literal: boolean };
  let level: Met[] = [];
  const meet = (pom: PomInfo, deps: Dependency[], direct: boolean): void => {
    for (const d of deps) {
      if (seen.size >= MAX_APPROXIMATED) return;
      const key = `${d.groupId}:${d.artifactId}`;
      if (seen.has(key)) continue;
      if (!direct && (d.optional || (d.scope && d.scope !== 'compile' && d.scope !== 'runtime'))) continue;
      seen.add(key);
      level.push({
        dep: {
          groupId: d.groupId,
          artifactId: d.artifactId,
          version: substituteVersion(d.version, pom),
          ...(d.scope ? { scope: d.scope } : {}),
          ...(d.classifier ? { classifier: d.classifier } : {}),
        },
        direct,
        literal: Boolean(d.version) && !d.version!.includes('${'),
      });
    }
  };
  for (const m of modules) meet(m, m.dependencies, true);

  const jars: TreeJar[] = [];
  while (level.length > 0) {
    const current = level;
    level = [];
    const walked = await mapConcurrently(current, READ_CONCURRENCY, async ({ dep, direct, literal }) => {
      const version = dep.version && !dep.version.includes('${') ? dep.version : undefined;
      const found = version ? locateJar(dep, version, mavenRepo, gradleRepo) : undefined;
      const jar = found
        ? { ...found.jar, projectVersion: direct && literal }
        : await locateOtherVersion(dep, mavenRepo, gradleRepo);
      // The dependencies of the version asked for, when its POM is on disk, else of the version read.
      const pom = (version && locatePom(dep, version, mavenRepo, gradleRepo))
        || (jar && locatePom(dep, jar.version, mavenRepo, gradleRepo));
      return { jar, pom: pom ? await readPom(pom) : undefined };
    });
    for (const { jar, pom } of walked) {
      if (jar) jars.push(jar);
      if (pom) meet(pom, pom.dependencies, false);
    }
  }
  return jars;
}

/** A version with the POM's own version and its parent's substituted; other properties stay. */
function substituteVersion(version: string | undefined, pom: PomInfo): string | undefined {
  if (!version) return undefined;
  let substituted = version;
  if (pom.version) substituted = substituted.replace(/\$\{(?:project\.version|pom\.version|version)\}/g, pom.version);
  if (pom.parentVersion) substituted = substituted.replace(/\$\{(?:project\.)?parent\.version\}/g, pom.parentVersion);
  return substituted;
}

/** The parsed POM, or undefined when it cannot be read. */
async function readPom(file: string): Promise<PomInfo | undefined> {
  try {
    return await PomParser.parse(file);
  } catch {
    return undefined;
  }
}

/** The POM of a version: in its Maven directory, else in a hash directory of the Gradle cache. */
function locatePom(dep: ProjectDep, version: string, mavenRepo: string, gradleRepo: string): string | undefined {
  const name = `${dep.artifactId}-${version}.pom`;
  if (mavenRepo) {
    const pom = path.join(mavenRepo, ...dep.groupId.split('.'), dep.artifactId, version, name);
    if (fileStat(pom)) return pom;
  }
  if (gradleRepo) {
    const dir = path.join(gradleRepo, dep.groupId, dep.artifactId, version);
    try {
      for (const hash of fs.readdirSync(dir)) {
        const pom = path.join(dir, hash, name);
        if (fileStat(pom)) return pom;
      }
    } catch {
      // Not in the Gradle cache.
    }
  }
  return undefined;
}

async function buildClassMap(treeJars: TreeJar[]): Promise<Map<string, TreeJar[]>> {
  // A class of a version asked for is never shadowed by a stand-in's jar.
  const jars = [...treeJars.filter(j => !j.standIn), ...treeJars.filter(j => j.standIn)];
  const listings = await readListings(jars.map(j => j.mainJar));

  const classes = new Map<string, TreeJar[]>();
  for (const jar of jars) {
    for (const name of listings.get(jar.mainJar) ?? []) {
      const holders = classes.get(name);
      if (holders) holders.push(jar);
      else classes.set(name, [jar]);
    }
  }
  return classes;
}

/**
 * The jar of a dependency: `<group path>/<artifact>/<version>/<artifact>-<version>[-<classifier>].jar`
 * in the Maven repository, else `<group>/<artifact>/<version>/<hash>/` of the
 * same name in the Gradle cache, the newest one when several hash directories
 * hold it (a snapshot updated in place). The sources jar sits in the same
 * directory (Maven) or in a hash directory of the same version (Gradle).
 * A dependency without a jar (a POM, a BOM, one never downloaded) is undefined.
 */
function locateJar(
  dep: ProjectDep,
  version: string,
  mavenRepo: string,
  gradleRepo: string,
): { jar: TreeJar; layout: Layout } | undefined {
  const { groupId, artifactId, classifier } = dep;
  const base = `${artifactId}-${version}`;
  const jarName = classifier ? `${base}-${classifier}.jar` : `${base}.jar`;
  const sourcesName = `${base}-sources.jar`;
  const jar = (mainJar: string, sourcesJar?: string): TreeJar => ({
    groupId, artifactId, version,
    ...(classifier ? { classifier } : {}),
    mainJar,
    ...(sourcesJar ? { sourcesJar } : {}),
    projectVersion: false,
    standIn: false,
  });

  if (mavenRepo) {
    const dir = path.join(mavenRepo, ...groupId.split('.'), artifactId, version);
    const mainJar = path.join(dir, jarName);
    if (fileStat(mainJar)) {
      const sourcesJar = path.join(dir, sourcesName);
      return { jar: jar(mainJar, fileStat(sourcesJar) ? sourcesJar : undefined), layout: 'maven' };
    }
  }

  if (gradleRepo) {
    const dir = path.join(gradleRepo, groupId, artifactId, version);
    let hashDirs: string[];
    try {
      hashDirs = fs.readdirSync(dir);
    } catch {
      return undefined;
    }
    const newest = (name: string): string | undefined => {
      let found: { file: string; mtime: number } | undefined;
      for (const hash of hashDirs) {
        const file = path.join(dir, hash, name);
        const stat = fileStat(file);
        if (stat && (!found || stat.mtimeMs > found.mtime)) found = { file, mtime: stat.mtimeMs };
      }
      return found?.file;
    };
    const mainJar = newest(jarName);
    if (mainJar) return { jar: jar(mainJar, newest(sourcesName)), layout: 'gradle' };
  }
  return undefined;
}

/**
 * Another local version of a dependency whose jar (of its classifier) is not
 * on disk, from the version directories of the Maven repository and the
 * Gradle cache: the one `ArtifactResolver.resolveBestArtifact` picks among
 * those that hold the jar (a sources jar first, then VERSION_RESOLUTION_STRATEGY).
 */
async function locateOtherVersion(dep: ProjectDep, mavenRepo: string, gradleRepo: string): Promise<TreeJar | undefined> {
  const { groupId, artifactId } = dep;
  const versions = new Set<string>();
  const addVersions = (dir: string): void => {
    try {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) versions.add(entry.name);
      }
    } catch {
      // Not in this repository.
    }
  };
  if (mavenRepo) addVersions(path.join(mavenRepo, ...groupId.split('.'), artifactId));
  if (gradleRepo) addVersions(path.join(gradleRepo, groupId, artifactId));
  versions.delete(dep.version!);

  // Artifacts shaped as the index records them, so the resolver compares them alike.
  const candidates = new Map<Artifact, TreeJar>();
  for (const version of versions) {
    const found = locateJar(dep, version, mavenRepo, gradleRepo);
    if (!found) continue;
    const { jar, layout } = found;
    candidates.set({
      id: candidates.size + 1,
      groupId,
      artifactId,
      version,
      abspath: layout === 'maven' ? path.dirname(jar.mainJar) : jar.mainJar,
      hasSource: Boolean(jar.sourcesJar),
      layout,
    }, jar);
  }
  const best = await ArtifactResolver.resolveBestArtifact([...candidates.keys()]);
  return best && {
    ...candidates.get(best)!,
    projectVersion: false,
    standIn: true,
    ...(dep.version ? { requestedVersion: dep.version } : {}),
  };
}

function fileStat(file: string): fs.Stats | undefined {
  try {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    return stat?.isFile() ? stat : undefined;
  } catch {
    return undefined;
  }
}

interface ListingRow {
  size: number;
  mtime: number;
  classes: string;
}

/**
 * The classes of each jar: from `jar_listings` when its size and mtime match
 * the row, else read from the jar and stored. The table is a cache: when it
 * cannot be read or written, the jars are read. A jar that cannot be read is
 * left out and not stored, so it is tried again.
 */
async function readListings(jarPaths: string[]): Promise<Map<string, string[]>> {
  let db: DB | undefined;
  try {
    db = DB.getInstance();
  } catch {
    db = undefined;
  }

  const listings = new Map<string, string[]>();
  const changed: { jar: string; size: number; mtime: number }[] = [];
  let select: { get(jar: string): ListingRow | undefined } | undefined;
  try {
    select = db?.prepare('SELECT size, mtime, classes FROM jar_listings WHERE jar_path = ?');
  } catch {
    select = undefined;
  }
  for (const jar of jarPaths) {
    const stat = fileStat(jar);
    if (!stat) continue;
    const size = stat.size;
    const mtime = Math.trunc(stat.mtimeMs);
    let row: ListingRow | undefined;
    try {
      row = select?.get(jar);
    } catch {
      row = undefined;
    }
    if (row && row.size === size && row.mtime === mtime) {
      listings.set(jar, row.classes ? row.classes.split('\n') : []);
    } else {
      changed.push({ jar, size, mtime });
    }
  }

  const read = await mapConcurrently(changed, READ_CONCURRENCY, async (c) => ({ ...c, classes: await listClasses(c.jar) }));
  const stored: { jar: string; size: number; mtime: number; classes: string[] }[] = [];
  for (const r of read) {
    if (!r.classes) continue;
    listings.set(r.jar, r.classes);
    stored.push({ ...r, classes: r.classes });
  }

  if (db) {
    try {
      if (stored.length > 0) {
        const upsert = db.prepare('INSERT OR REPLACE INTO jar_listings (jar_path, size, mtime, classes) VALUES (?, ?, ?, ?)');
        db.transaction(() => {
          for (const s of stored) upsert.run(s.jar, s.size, s.mtime, s.classes.join('\n'));
        });
      }
      if (!pruned) {
        pruned = true;
        pruneDeletedJars(db);
      }
    } catch {
      // A cache write that fails (a locked database) costs a read next time.
    }
  }
  return listings;
}

/** Drops the listings of jars no longer on disk. */
function pruneDeletedJars(db: DB): void {
  const rows = db.prepare('SELECT jar_path FROM jar_listings').all() as { jar_path: string }[];
  const gone = rows.map(r => r.jar_path).filter(p => !fs.existsSync(p));
  if (gone.length === 0) return;
  const remove = db.prepare('DELETE FROM jar_listings WHERE jar_path = ?');
  db.transaction(() => {
    for (const p of gone) remove.run(p);
  });
}

/**
 * The top-level classes of a jar, from the entry names of its central
 * directory (no entry is decompressed), or undefined when it cannot be read.
 */
function listClasses(jarPath: string): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    yauzl.open(jarPath, { lazyEntries: true, autoClose: true }, (err, zipfile) => {
      if (err || !zipfile) {
        resolve(undefined);
        return;
      }
      const classes: string[] = [];
      zipfile.on('entry', (entry: yauzl.Entry) => {
        const name = topLevelClassOf(entry.fileName);
        if (name) classes.push(name);
        zipfile.readEntry();
      });
      zipfile.on('end', () => resolve(classes));
      zipfile.on('error', () => {
        zipfile.close();
        resolve(undefined);
      });
      zipfile.readEntry();
    });
  });
}

/**
 * The class an entry holds when it is a top-level class: not a nested or
 * synthetic class (`$`), a module or package descriptor, or anything under
 * `META-INF/` (such as the copies of a multi-release jar).
 */
function topLevelClassOf(entryName: string): string | undefined {
  if (!entryName.endsWith('.class') || entryName.startsWith('META-INF/')) return undefined;
  const name = entryName.slice(0, -'.class'.length);
  const simpleName = name.slice(name.lastIndexOf('/') + 1);
  if (name.includes('$') || simpleName === 'module-info' || simpleName === 'package-info') return undefined;
  return name.replace(/\//g, '.');
}

/** `fn` over `items` with at most `limit` calls pending at once; results in order. */
async function mapConcurrently<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}
