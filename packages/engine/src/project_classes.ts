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
   * Present when this is another local version of the dependency, as the jar
   * of the version the tree names (this field) is not on disk.
   */
  requestedVersion?: string;
}

/**
 * Jars whose listing is read at once. Reading them one by one is bound by the
 * latency of opening files (seconds for a few hundred jars on Windows).
 */
const READ_CONCURRENCY = 16;

/** Class maps by tree, for the life of the process. */
const classMaps = new Map<string, Promise<Map<string, TreeJar[]>>>();

/** Whether the listings of jars deleted from disk were dropped in this process. */
let pruned = false;

/**
 * The jars of the project's dependency tree that hold each class: the jars of
 * the exact versions in tree order, then the other local versions read for
 * dependencies whose jar is missing, in tree order. The tree is the resolved
 * one, else the declared dependencies of a concrete version. Undefined when
 * the context names no such dependency. A dependency with no local jar in any
 * version is left out.
 */
export async function getProjectClasses(ctx: ProjectContext): Promise<Map<string, TreeJar[]> | undefined> {
  const coordinates = treeCoordinates(ctx);
  if (coordinates.length === 0) return undefined;

  const config = await Config.getInstance();
  const tree = crypto.createHash('sha1')
    .update(coordinates.map(c => `${c.groupId}:${c.artifactId}:${c.version}:${c.classifier ?? ''}`).join('\n'))
    .digest('hex');
  // A tree resolved again, other repositories or another version strategy make another map.
  const key = JSON.stringify([ctx.buildFile, config.localRepository, config.gradleRepository, config.versionResolutionStrategy, tree]);
  let classes = classMaps.get(key);
  if (!classes) {
    classes = buildClassMap(coordinates, config.localRepository, config.gradleRepository);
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
  if (ctx.kind === 'none') return [];
  const deps = ctx.tree === 'resolved' && ctx.resolved ? ctx.resolved.coordinates : ctx.declared;
  return deps.filter(d => d.version && !d.version.includes('${'));
}

async function buildClassMap(coordinates: ProjectDep[], mavenRepo: string, gradleRepo: string): Promise<Map<string, TreeJar[]>> {
  const exact: TreeJar[] = [];
  const others: TreeJar[] = [];
  for (const dep of coordinates) {
    const found = locateJar(dep, dep.version!, mavenRepo, gradleRepo);
    if (found) {
      exact.push(found.jar);
      continue;
    }
    const other = await locateOtherVersion(dep, mavenRepo, gradleRepo);
    if (other) others.push(other);
  }
  // A class of an exact version is never shadowed by another version's jar.
  const jars = [...exact, ...others];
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
  return best && { ...candidates.get(best)!, requestedVersion: dep.version };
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
