/**
 * Module 8 — Project Context: a project-aware dependency-tree lens over the
 * cache-wide index.
 *
 * `getProjectContext(rootPath)` detects the build file (pom.xml / build.gradle),
 * parses the declared dependency view synchronously, and kicks off the resolved
 * view (`mvn dependency:tree` / `gradle dependencies`) in the background. The
 * first call returns the declared view; subsequent calls return the resolved
 * view once ready. Results are cached in-memory and in a sidecar JSON file,
 * valid while the build-file mtime and the content of the build inputs (every
 * build file of the project, and the local POM of each snapshot dependency)
 * are unchanged.
 *
 * Behavior contract: see `test/project_context.test.ts`.
 * Build/publish flows: see `doc/development_guide.md`.
 */

import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { spawn } from 'child_process';
import { PomParser } from './pom_parser.js';
import { Config } from './config.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface ProjectCoordinate {
  groupId: string;
  artifactId: string;
  version: string;
}

export interface ProjectDep {
  groupId: string;
  artifactId: string;
  version?: string; // may be omitted in declared view (e.g. Gradle version catalog ref)
  scope?: string; // compile/provided/runtime/test/etc
  classifier?: string; // e.g. `jdk11` of `g:a:jar:jdk11:v:compile` in the resolved view
}

export interface ResolvedTree {
  coordinates: ProjectDep[]; // flat list of all resolved coords (transitives included)
  rawText: string; // the full dependency:tree output (for debugging)
}

export interface ProjectContext {
  kind: 'maven' | 'gradle' | 'none';
  buildFile?: string; // absolute path
  buildFileMtime?: number; // ms epoch
  projectCoordinate?: ProjectCoordinate;
  declared: ProjectDep[];
  resolved?: ResolvedTree;
  tree: 'declared' | 'resolved' | 'none'; // 'none' when kind === 'none'
  resolveError?: string;
  lastResolveAttempt?: number;
  /**
   * Content hash by absolute path of the files this context was read from:
   * the build files of the project and, once resolved, the local POM of each
   * snapshot dependency. The context is read again when one of them changes,
   * appears or disappears.
   */
  buildInputs?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const SIDECAR_DIR = path.join(os.homedir(), '.maven-indexer-mcp', 'projects');
const RESOLVE_TIMEOUT_MS = 60_000;
const BACKOFF_MS = 10 * 60 * 1000; // 10 minutes
/**
 * Cap for the raw dependency-tree output kept in memory and in the sidecar.
 * `mvn dependency:tree` on a large multi-module build can emit tens of MB;
 * keeping it all would bloat the sidecar JSON and the hot-path memory cache.
 */
const MAX_RAW_TEXT_CHARS = 200_000;

const BUILD_FILES: ReadonlyArray<{ name: string; kind: 'maven' | 'gradle' }> = [
  { name: 'pom.xml', kind: 'maven' },
  { name: 'build.gradle', kind: 'gradle' },
  { name: 'build.gradle.kts', kind: 'gradle' },
  { name: 'settings.gradle', kind: 'gradle' },
  { name: 'settings.gradle.kts', kind: 'gradle' },
];

const GRADLE_CONFIG_SCOPES: Record<string, string> = {
  implementation: 'compile',
  api: 'compile',
  compileOnly: 'provided',
  runtimeOnly: 'runtime',
  testImplementation: 'test',
  compile: 'compile',
  runtime: 'runtime',
  testCompile: 'test',
  testRuntime: 'test',
  testImplementationOnly: 'test',
};

/**
 * Directories the search for build files does not enter, besides hidden ones
 * (`.git`, `.idea`, ...): build output, the packages of other tools, and
 * sources, as build files sit at module roots and skipping sources keeps the
 * walk cheap on a large project.
 */
const NON_BUILD_DIRS = new Set(['target', 'build', 'out', 'node_modules', 'src']);

const KNOWN_PACKAGING_TYPES = new Set([
  'jar', 'pom', 'war', 'ear', 'bundle', 'aar', 'rar', 'tar', 'zip',
  'maven-plugin', 'ejb', 'par', 'dll', 'so', 'exe',
]);

// ---------------------------------------------------------------------------
// In-memory cache + in-flight tracking
// ---------------------------------------------------------------------------

/** Hot-path cache keyed by absolute build-file path. */
const memoryCache = new Map<string, ProjectContext>();

/** Tracks ongoing background resolution attempts to avoid duplicates. */
const resolutionInFlight = new Map<string, Promise<void>>();

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Resolve the project context for the given root path.
 *
 * Walks up from `rootPath` to find the nearest build file (pom.xml /
 * build.gradle / build.gradle.kts / settings.gradle / settings.gradle.kts),
 * parses the declared dependency view synchronously, and kicks off the resolved
 * view in the background. First call returns `{ tree: "declared" }`; later
 * calls return `{ tree: "resolved" }` once the background resolution completes.
 *
 * Graceful degradation: if no build file is found, returns
 * `{ kind: "none", declared: [], tree: "none" }` without error (Req 1.4).
 */
export async function getProjectContext(rootPath: string): Promise<ProjectContext> {
  // 1. Walk up to find build file
  const found = findBuildFile(rootPath);
  if (!found) {
    return { kind: 'none', declared: [], tree: 'none' };
  }

  const { kind, buildFile } = found;

  // 2. stat build file → mtime key
  let mtime: number;
  try {
    mtime = fs.statSync(buildFile).mtimeMs;
  } catch {
    return { kind: 'none', declared: [], tree: 'none' };
  }

  // A cached context is valid while the files it was read from are unchanged:
  // a module build file or the POM of a snapshot dependency changes the tree
  // while the build file stays untouched.
  const buildFiles = readBuildFiles(buildFile, kind);
  const isValid = async (cached: ProjectContext): Promise<boolean> =>
    cached.buildFileMtime === mtime
    && sameInputs(cached.buildInputs, { ...buildFiles, ...await readSnapshotPoms(cached.resolved?.coordinates) });

  // 3. In-memory cache check (hot path — avoids re-reading sidecar JSON)
  const memCached = memoryCache.get(buildFile);
  if (memCached && await isValid(memCached)) {
    maybeKickOffResolution(buildFile, memCached, kind);
    return memCached;
  }

  // 4. Sidecar cache check (cold start / cross-process)
  const sidecarCached = await readSidecar(buildFile, mtime);
  if (sidecarCached && await isValid(sidecarCached)) {
    memoryCache.set(buildFile, sidecarCached);
    maybeKickOffResolution(buildFile, sidecarCached, kind);
    return sidecarCached;
  }

  // 5. Parse declared view synchronously (<50ms per NFR-8)
  const ctx = await parseDeclaredView(buildFile, kind, mtime);
  // Read before the tree is resolved, so a change made meanwhile is seen.
  ctx.buildInputs = buildFiles;
  memoryCache.set(buildFile, ctx);
  await writeSidecar(buildFile, ctx);

  // 6. Kick off resolved view in background (non-blocking)
  maybeKickOffResolution(buildFile, ctx, kind);

  return ctx;
}

/**
 * The project context once the dependency tree being resolved for it, if any,
 * is done: the resolved view, or the declared one with `resolveError` when the
 * resolution failed. A long-lived process asks this before the queries that
 * pin versions, as a one-shot command gets the resolved view on the next run
 * because it waits for the resolution before it exits.
 */
export async function getSettledProjectContext(rootPath: string): Promise<ProjectContext> {
  const ctx = await getProjectContext(rootPath);
  if (!ctx.buildFile) return ctx;
  const inFlight = resolutionInFlight.get(ctx.buildFile);
  if (inFlight) await inFlight;
  // The in-flight resolution mutates this very context. The cache may hold a
  // different context when the build file changed while it was resolving.
  return ctx;
}

// ---------------------------------------------------------------------------
// Build file detection (walk up)
// ---------------------------------------------------------------------------

/**
 * Walks upward from `rootPath` looking for a build file. At each directory
 * level, files are checked in priority order: pom.xml first (Maven preferred
 * per Req 1.3), then build.gradle, build.gradle.kts, settings.gradle,
 * settings.gradle.kts. The first match (closest to root) wins.
 */
function findBuildFile(rootPath: string): { kind: 'maven' | 'gradle'; buildFile: string } | null {
  let dir = path.resolve(rootPath);
  const root = path.parse(dir).root;

  while (true) {
    for (const { name, kind } of BUILD_FILES) {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate)) {
          return { kind, buildFile: candidate };
        }
      } catch {
        // ignore stat errors (permission, etc.)
      }
    }
    if (dir === root) break;
    dir = path.dirname(dir);
  }

  return null;
}

// ---------------------------------------------------------------------------
// Build inputs (cache validity)
// ---------------------------------------------------------------------------

/**
 * The build inputs of a project as they are now: the content hash of every
 * build file under the directory of `buildFile` and, for the snapshot
 * versions among `coordinates`, of their POM in the local repository.
 */
export async function readBuildInputs(
  buildFile: string,
  kind: 'maven' | 'gradle',
  coordinates?: ProjectDep[],
): Promise<Record<string, string>> {
  return { ...readBuildFiles(buildFile, kind), ...await readSnapshotPoms(coordinates) };
}

/**
 * The build files of the project of `buildFile` by content hash: every
 * `pom.xml` (Maven), or every `*.gradle`, `*.gradle.kts`, `gradle.properties`
 * and `gradle/libs.versions.toml` (Gradle), found under its directory.
 */
function readBuildFiles(buildFile: string, kind: 'maven' | 'gradle'): Record<string, string> {
  const found: Record<string, string> = {};
  for (const file of findBuildFiles(buildFile, kind)) {
    const hash = hashFile(file);
    if (hash) found[file] = hash;
  }
  return found;
}

/**
 * The build files under the directory of `buildFile`, as `readBuildFiles`
 * names them, `buildFile` first. Hidden directories and NON_BUILD_DIRS are
 * not entered.
 */
export function findBuildFiles(buildFile: string, kind: 'maven' | 'gradle'): string[] {
  const isBuildFile = (dir: string, name: string): boolean => kind === 'maven'
    ? name === 'pom.xml'
    : name.endsWith('.gradle') || name.endsWith('.gradle.kts') || name === 'gradle.properties'
      || (name === 'libs.versions.toml' && path.basename(dir) === 'gradle');

  const found: string[] = [];
  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      // Links are not followed: a directory link may lead out of the project or into a cycle.
      if (entry.isDirectory()) {
        if (!entry.name.startsWith('.') && !NON_BUILD_DIRS.has(entry.name)) walk(path.join(dir, entry.name));
      } else if (entry.isFile() && isBuildFile(dir, entry.name)) {
        found.push(path.join(dir, entry.name));
      }
    }
  };
  walk(path.dirname(buildFile));
  const own = found.indexOf(buildFile);
  if (own > 0) found.unshift(...found.splice(own, 1));
  return found;
}

/**
 * The local POMs of the snapshot versions among `coordinates` by content hash,
 * those that exist. A newer snapshot rewrites its POM; Maven also rewrites it
 * unchanged at an update check, which the content hash does not count.
 */
async function readSnapshotPoms(coordinates?: ProjectDep[]): Promise<Record<string, string>> {
  const snapshots = (coordinates ?? []).filter(c => c.version?.endsWith('-SNAPSHOT'));
  if (snapshots.length === 0) return {};
  const found: Record<string, string> = {};
  try {
    const repository = (await Config.getInstance()).localRepository;
    if (!repository) return found;
    for (const { groupId, artifactId, version } of snapshots) {
      const pom = path.join(repository, ...groupId.split('.'), artifactId, version!, `${artifactId}-${version}.pom`);
      const hash = hashFile(pom);
      if (hash) found[pom] = hash;
    }
  } catch {
    // No configuration: the POMs count as absent, now and when compared.
  }
  return found;
}

/** The SHA-1 of a file's content, or undefined when it cannot be read. */
function hashFile(file: string): string | undefined {
  try {
    return crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex');
  } catch {
    return undefined;
  }
}

/** True when both hold the same files with the same hashes. No record (an older sidecar) never matches. */
function sameInputs(recorded: Record<string, string> | undefined, current: Record<string, string>): boolean {
  if (!recorded) return false;
  const files = Object.keys(current);
  return Object.keys(recorded).length === files.length && files.every(f => recorded[f] === current[f]);
}

// ---------------------------------------------------------------------------
// Declared view parsing
// ---------------------------------------------------------------------------

async function parseDeclaredView(
  buildFile: string,
  kind: 'maven' | 'gradle',
  mtime: number,
): Promise<ProjectContext> {
  try {
    if (kind === 'maven') {
      const info = await PomParser.parseProjectInfo(buildFile);
      return {
        kind: 'maven',
        buildFile,
        buildFileMtime: mtime,
        projectCoordinate: info.projectCoordinate,
        declared: info.dependencies,
        tree: 'declared',
      };
    } else {
      const info = parseGradleBuildFile(buildFile);
      return {
        kind: 'gradle',
        buildFile,
        buildFileMtime: mtime,
        projectCoordinate: info.projectCoordinate,
        declared: info.dependencies,
        tree: 'declared',
      };
    }
  } catch (err) {
    // Declared parse failure — degrade gracefully (NFR-9)
    return {
      kind,
      buildFile,
      buildFileMtime: mtime,
      declared: [],
      tree: 'declared',
      resolveError: `Failed to parse declared view: ${(err as Error).message}`,
    };
  }
}

// ---------------------------------------------------------------------------
// Gradle declared view parser (minimal, regex-based — <50ms per NFR-8)
// ---------------------------------------------------------------------------

export interface GradleParseResult {
  projectCoordinate?: ProjectCoordinate;
  dependencies: ProjectDep[];
}

export function parseGradleBuildFile(buildFile: string): GradleParseResult {
  let content: string;
  try {
    content = fs.readFileSync(buildFile, 'utf-8');
  } catch {
    return { dependencies: [] };
  }

  // --- Project coordinate extraction ---
  let groupId: string | undefined;
  let artifactId: string | undefined;
  let version: string | undefined;

  const groupMatch = content.match(/^\s*group\s*=\s*["']([^"']+)["']/m);
  if (groupMatch) groupId = groupMatch[1];

  const versionMatch = content.match(/^\s*version\s*=\s*["']([^"']+)["']/m);
  if (versionMatch) version = versionMatch[1];

  const archivesMatch = content.match(/^\s*archivesBaseName\s*=\s*["']([^"']+)["']/m);
  if (archivesMatch) {
    artifactId = archivesMatch[1];
  } else {
    const artifactIdMatch = content.match(/^\s*artifactId\s*=\s*["']([^"']+)["']/m);
    if (artifactIdMatch) artifactId = artifactIdMatch[1];
  }

  // Also try rootProject.name from settings.gradle
  if (!artifactId) {
    const rootNameMatch = content.match(/rootProject\.name\s*=\s*["']([^"']+)["']/);
    if (rootNameMatch) artifactId = rootNameMatch[1];
  }

  const projectCoordinate: ProjectCoordinate | undefined =
    groupId && artifactId && version
      ? { groupId, artifactId, version }
      : undefined;

  // --- Dependency extraction ---
  // Matches both `implementation "g:a:v"` and `implementation("g:a:v")` forms.
  const deps: ProjectDep[] = [];
  const depRegex =
    /(implementation|api|compileOnly|runtimeOnly|testImplementation|compile|runtime|testCompile|testRuntime|testImplementationOnly)\s*(?:\(\s*)?["']([^"':]+):([^"':]+):([^"':]+)["']\s*\)?/g;
  let match: RegExpExecArray | null;
  while ((match = depRegex.exec(content)) !== null) {
    const configName = match[1];
    const scope = GRADLE_CONFIG_SCOPES[configName] ?? 'compile';
    deps.push({
      groupId: match[2],
      artifactId: match[3],
      version: match[4],
      scope,
    });
  }

  return { projectCoordinate, dependencies: deps };
}

// ---------------------------------------------------------------------------
// Dependency tree output parsing (resolved view)
// ---------------------------------------------------------------------------

/** Maven dependency scopes; Maven 4 adds compile-only, test-only and test-runtime. */
const MAVEN_SCOPES = new Set([
  'compile', 'provided', 'runtime', 'test', 'system', 'import',
  'compile-only', 'test-only', 'test-runtime',
]);

/**
 * The version, scope and classifier of a node of `mvn dependency:tree`, which
 * reads `groupId:artifactId:type[:classifier]:version[:scope]`: only the root
 * has no scope, and the type may be any (`test-jar`, `ejb-client`, ...).
 */
function mavenVersionAndScope(parts: string[]): { version?: string; scope?: string; classifier?: string } {
  switch (parts.length) {
    case 4:
      return { version: parts[3] };
    case 5:
      return MAVEN_SCOPES.has(parts[4])
        ? { version: parts[3], scope: parts[4] }
        : { version: parts[4], classifier: parts[3] };
    case 6:
      return { version: parts[4], scope: parts[5], classifier: parts[3] };
    default:
      return {};
  }
}

/**
 * Parses the output of `mvn dependency:tree` / `gradle dependencies` into a
 * flat list of resolved coordinates. Deduplicates by `g:a`, keeping the first
 * occurrence (resolved version).
 */
export function parseDependencyTreeOutput(output: string, kind: 'maven' | 'gradle'): ProjectDep[] {
  const coords = new Map<string, ProjectDep>();

  for (const rawLine of output.split('\n')) {
    // Strip [INFO]/[WARNING]/[ERROR] prefixes (Maven)
    let line = rawLine.replace(/^\s*\[[A-Z]+\]\s*/, '');
    // Strip tree-drawing characters (+- | \ and tabs). The last child of a node
    // is drawn with a backslash: `\- ` (Maven), `\--- ` (Gradle).
    line = line.replace(/^[+\-|\\ \t]+/, '').trim();
    if (!line) continue;

    // Handle Gradle version mediation: "g:a:v -> v2" (resolved version is v2)
    if (kind === 'gradle') {
      const arrowIdx = line.indexOf(' -> ');
      if (arrowIdx >= 0) {
        const before = line.substring(0, arrowIdx).trim();
        const after = line.substring(arrowIdx + 4).trim();
        const coordPart = before.split(/\s+/)[0].replace(/\s*\(.*\)$/, '');
        const parts = coordPart.split(':');
        if (parts.length >= 3) {
          const g = parts[0];
          const a = parts[1];
          const v = after.split(/[\s()]/)[0];
          if (g && a && isVersion(v)) {
            const key = `${g}:${a}`;
            if (!coords.has(key)) {
              coords.set(key, { groupId: g, artifactId: a, version: v });
            }
          }
        }
        continue;
      }
    }

    // Extract the coordinate part (first whitespace-delimited token, stripped of markers)
    let coordPart = line.split(/\s+/)[0];
    // Remove Gradle markers: (*), (n), (c), etc.
    coordPart = coordPart.replace(/[()]/g, '').trim();
    if (!coordPart || coordPart.includes('->')) continue;

    const parts = coordPart.split(':');
    if (parts.length < 3 || parts.length > 6) continue;

    const g = parts[0];
    const a = parts[1];
    if (!g || !a) continue;

    let version: string | undefined;
    let scope: string | undefined;
    let classifier: string | undefined;

    if (kind === 'maven') {
      // A node has at least `g:a:type:version`. A shorter token is log text
      // that names an artifact, such as the metadata path of a failed
      // transfer (`g:a:1.0-SNAPSHOT/maven-metadata.xml failed to transfer`).
      if (parts.length < 4) continue;
      ({ version, scope, classifier } = mavenVersionAndScope(parts));
    } else if (parts.length >= 5) {
      // g:a:type:v:scope (Maven) or g:a:type:v:scope:other
      if (KNOWN_PACKAGING_TYPES.has(parts[2].toLowerCase())) {
        version = parts[3];
        if (parts.length >= 5) scope = parts[4];
      } else {
        // Unusual format: g:a:v:scope:other
        version = parts[2];
        scope = parts[3];
      }
    } else if (parts.length === 4) {
      // g:a:type:v (Maven root) or g:a:v:scope
      if (KNOWN_PACKAGING_TYPES.has(parts[2].toLowerCase())) {
        version = parts[3];
      } else {
        version = parts[2];
        scope = parts[3];
      }
    } else {
      // parts.length === 3: g:a:v (Gradle)
      version = parts[2];
    }

    if (!isVersion(version)) continue;

    const key = `${g}:${a}`;
    if (!coords.has(key)) {
      coords.set(key, { groupId: g, artifactId: a, version, scope, ...(classifier ? { classifier } : {}) });
    }
  }

  return Array.from(coords.values());
}

/** A version holds a digit, and no path separator or space: those belong to a path or URL in the log. */
function isVersion(version: string | undefined): version is string {
  return Boolean(version) && /\d/.test(version!) && !/[/\\\s]/.test(version!);
}

// ---------------------------------------------------------------------------
// Background resolution (resolved view)
// ---------------------------------------------------------------------------

/** Returns true if the context is within the 10-minute backoff window after a failure. */
function isWithinBackoff(ctx: ProjectContext): boolean {
  if (!ctx.resolveError || !ctx.lastResolveAttempt) return false;
  return Date.now() - ctx.lastResolveAttempt < BACKOFF_MS;
}

/**
 * Kicks off the background resolution (`mvn dependency:tree` / `gradle dependencies`)
 * if needed. Does NOT block — the caller receives the current (declared) context
 * immediately; the resolved view is populated asynchronously and visible on the
 * next call (Req 2.3 / NFR-8).
 *
 * Backoff: if the last attempt failed within 10 minutes, does not retry (Req 2.4).
 */
function maybeKickOffResolution(
  buildFile: string,
  ctx: ProjectContext,
  kind: 'maven' | 'gradle',
): void {
  // Already resolved — nothing to do
  if (ctx.resolved) return;

  // Within backoff window after a failure — don't retry (Req 2.4)
  if (isWithinBackoff(ctx)) return;

  // Already in flight — don't duplicate
  if (resolutionInFlight.has(buildFile)) return;

  const promise = runDependencyTree(buildFile, kind)
    .then(async (result) => {
      // Read before the context changes, so a concurrent check never sees the
      // resolved tree without the snapshot POMs it was resolved from.
      const snapshotPoms = result.success ? await readSnapshotPoms(result.coordinates) : {};
      if (result.success) {
        ctx.resolved = {
          coordinates: result.coordinates,
          rawText: truncateRawText(result.rawText),
        };
        ctx.tree = 'resolved';
        ctx.resolveError = undefined;
        // The build files stay as read before the resolution started.
        ctx.buildInputs = { ...ctx.buildInputs, ...snapshotPoms };
      } else {
        ctx.resolveError = result.error;
        ctx.tree = 'declared';
      }
      ctx.lastResolveAttempt = Date.now();
      memoryCache.set(buildFile, ctx);
      void writeSidecar(buildFile, ctx);
    })
    .catch((err) => {
      ctx.resolveError = err instanceof Error ? err.message : String(err);
      ctx.tree = 'declared';
      ctx.lastResolveAttempt = Date.now();
      memoryCache.set(buildFile, ctx);
      void writeSidecar(buildFile, ctx);
    })
    .finally(() => {
      resolutionInFlight.delete(buildFile);
    });

  resolutionInFlight.set(buildFile, promise);
}

/**
 * Runs the build-system dependency tree command and returns parsed coordinates.
 * Maven: `mvn dependency:tree -DoutputType=text`. Gradle: `./gradlew dependencies`
 * or `gradle dependencies`. 60-second timeout (NFR-9).
 */
async function runDependencyTree(
  buildFile: string,
  kind: 'maven' | 'gradle',
): Promise<
  | { success: true; coordinates: ProjectDep[]; rawText: string }
  | { success: false; error: string; rawText: string }
> {
  const cwd = path.dirname(buildFile);

  let cmd: string;
  let args: string[];
  let executableHint: string; // used in error messages

  if (kind === 'maven') {
    cmd = 'mvn';
    args = ['dependency:tree', '-DoutputType=text'];
    executableHint = 'mvn';
  } else {
    // On Windows the wrapper is `gradlew.bat`; POSIX uses `gradlew`.
    const wrapperName = process.platform === 'win32' ? 'gradlew.bat' : 'gradlew';
    const gradlewPath = path.join(cwd, wrapperName);
    if (fs.existsSync(gradlewPath)) {
      cmd = gradlewPath;
      executableHint = wrapperName;
    } else {
      cmd = 'gradle';
      executableHint = 'gradle';
    }
    args = ['dependencies'];
  }

  try {
    const result = await spawnWithTimeout(cmd, args, cwd, RESOLVE_TIMEOUT_MS);
    if (result.exitCode !== 0) {
      return {
        success: false,
        error: `${executableHint} exited with code ${result.exitCode}${
          result.stderr ? ': ' + result.stderr.slice(0, 500) : ''
        }`,
        rawText: result.stdout + '\n' + result.stderr,
      };
    }
    const coordinates = parseDependencyTreeOutput(result.stdout, kind);
    return {
      success: true,
      coordinates,
      rawText: result.stdout,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      error: `Failed to run ${executableHint}: ${msg}`,
      rawText: '',
    };
  }
}

/**
 * Spawns a child process with a hard timeout. Resolves stdout/stderr/exitCode.
 *
 * At the timeout it rejects at once: the build tool the command starts
 * inherits the output pipes, and waiting for them to close would wait for that
 * process, however long it runs.
 */
export function spawnWithTimeout(
  cmd: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return new Promise((resolve, reject) => {
    const isWindows = process.platform === 'win32';
    let child: ReturnType<typeof spawn>;
    try {
      // Windows note: `mvn`/`gradle` are batch wrappers (mvn.cmd / gradlew.bat).
      // Node cannot spawn those directly (ENOENT) without going through cmd.exe.
      // `cmd` and `args` here are fixed constants (no user input), so enabling
      // the shell introduces no injection surface.
      child = spawn(cmd, args, {
        cwd,
        detached: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(isWindows ? { shell: true } : {}),
      });
    } catch (err) {
      reject(err);
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;

    const timer = setTimeout(() => {
      settled = true;
      killTree(child, isWindows);
      // Stop reading, and let the process exit without waiting for the child.
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
      reject(new Error(`Process timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout?.on('data', (data: Buffer) => { stdout += data.toString(); });
    child.stderr?.on('data', (data: Buffer) => { stderr += data.toString(); });

    child.on('error', (err: Error) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      reject(err);
    });

    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      resolve({ stdout, stderr, exitCode: code });
    });
  });
}

/**
 * Ends a timed-out child. On Windows the child is cmd.exe, and killing it
 * leaves the build tool it started (mvn.cmd → java) running, so the whole tree
 * is ended. Elsewhere the command is the build tool's own script, which execs
 * java in its place.
 */
function killTree(child: ReturnType<typeof spawn>, isWindows: boolean): void {
  const killChild = () => {
    try { child.kill('SIGKILL'); } catch { /* already gone */ }
  };
  if (!isWindows || child.pid === undefined) {
    killChild();
    return;
  }
  // Not spawnSync: taskkill can take seconds on a busy machine, and a
  // long-running server would stop answering meanwhile.
  const taskkill = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  taskkill.on('error', killChild);
  taskkill.on('exit', (code) => {
    if (code !== 0) killChild();
  });
}

// ---------------------------------------------------------------------------
// Sidecar JSON cache (Layer 2 persistence)
// ---------------------------------------------------------------------------

/** Returns the sidecar JSON path: ~/.maven-indexer-mcp/projects/<sha256(abspath)>.json */
function getSidecarPath(buildFile: string): string {
  const hash = crypto.createHash('sha256').update(buildFile).digest('hex');
  return path.join(SIDECAR_DIR, `${hash}.json`);
}

/**
 * Reads the sidecar cache. Returns null if missing, invalid, or mtime mismatch;
 * the caller checks its build inputs.
 */
async function readSidecar(buildFile: string, expectedMtime: number): Promise<ProjectContext | null> {
  try {
    const sidecarPath = getSidecarPath(buildFile);
    const content = await fsp.readFile(sidecarPath, 'utf-8');
    const parsed = JSON.parse(content) as ProjectContext;
    // Cache hit only if the build-file mtime matches (Layer 2 invalidation law)
    if (parsed.buildFileMtime === expectedMtime) {
      return withCoordinatesReadAgain(parsed);
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The resolved coordinates of a sidecar, read again from the raw output kept
 * next to them, so a sidecar written by an older parser does not serve what
 * that parser misread until the build file changes. An output cut to
 * `MAX_RAW_TEXT_CHARS` keeps the coordinates read from it in full.
 */
function withCoordinatesReadAgain(ctx: ProjectContext): ProjectContext {
  const rawText = ctx.resolved?.rawText;
  if (!ctx.resolved || !rawText || rawText.length > MAX_RAW_TEXT_CHARS || ctx.kind === 'none') return ctx;
  return { ...ctx, resolved: { ...ctx.resolved, coordinates: parseDependencyTreeOutput(rawText, ctx.kind) } };
}

/**
 * Truncates a (possibly huge) build-tool output to `MAX_RAW_TEXT_CHARS`,
 * appending a marker so debuggers can tell the output was cut.
 */
function truncateRawText(raw: string): string {
  if (raw.length <= MAX_RAW_TEXT_CHARS) return raw;
  return (
    raw.slice(0, MAX_RAW_TEXT_CHARS) +
    `\n... (truncated ${raw.length - MAX_RAW_TEXT_CHARS} chars, raw output exceeds ${MAX_RAW_TEXT_CHARS} chars)`
  );
}

/** Atomically writes the sidecar cache (write to temp file then rename). */
async function writeSidecar(buildFile: string, ctx: ProjectContext): Promise<void> {
  try {
    const sidecarPath = getSidecarPath(buildFile);
    await fsp.mkdir(path.dirname(sidecarPath), { recursive: true });
    const tmpPath = `${sidecarPath}.tmp.${process.pid}`;
    const data = JSON.stringify(ctx, null, 2);
    await fsp.writeFile(tmpPath, data, 'utf-8');
    await fsp.rename(tmpPath, sidecarPath);
  } catch {
    // Best effort — don't fail the query over cache write errors (NFR-9)
  }
}
