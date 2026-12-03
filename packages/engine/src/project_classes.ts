/**
 * The classes of a project's dependency jars: for each class name, the jars of
 * the project's dependency tree that hold it, read from the jars of the exact
 * versions the project uses in the local repositories rather than from the
 * index. The version a project uses is often not indexed, and the classes a
 * new snapshot adds are not until the next index pass.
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
import type { ProjectContext, ProjectDep } from './project_context.js';

/** A jar of a project's dependency tree. */
export interface TreeJar {
  groupId: string;
  artifactId: string;
  version: string;
  classifier?: string;
  mainJar: string;
  /** Present when the sources jar of the version exists. */
  sourcesJar?: string;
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
 * The jars of the project's dependency tree that hold each class, in tree
 * order: the resolved tree, else the declared dependencies of a concrete
 * version. Undefined when the context names no such dependency. Jars missing
 * from the local repositories are left out.
 */
export async function getProjectClasses(ctx: ProjectContext): Promise<Map<string, TreeJar[]> | undefined> {
  const coordinates = treeCoordinates(ctx);
  if (coordinates.length === 0) return undefined;

  const config = await Config.getInstance();
  const tree = crypto.createHash('sha1')
    .update(coordinates.map(c => `${c.groupId}:${c.artifactId}:${c.version}:${c.classifier ?? ''}`).join('\n'))
    .digest('hex');
  // A tree resolved again, or other repositories, make another map.
  const key = JSON.stringify([ctx.buildFile, config.localRepository, config.gradleRepository, tree]);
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
  const jars: TreeJar[] = [];
  for (const dep of coordinates) {
    const jar = locateJar(dep, mavenRepo, gradleRepo);
    if (jar) jars.push(jar);
  }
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
function locateJar(dep: ProjectDep, mavenRepo: string, gradleRepo: string): TreeJar | undefined {
  const { groupId, artifactId, classifier } = dep;
  const version = dep.version!;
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
      return jar(mainJar, fileStat(sourcesJar) ? sourcesJar : undefined);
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
    if (mainJar) return jar(mainJar, newest(sourcesName));
  }
  return undefined;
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
