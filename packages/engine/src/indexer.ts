import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import yauzl from 'yauzl';
import chokidar from 'chokidar';
import { FSWatcher } from 'chokidar';
import { Config } from './config.js';
import { DB } from './db/index.js';
import { ClassParser, isCallGraphEnabled } from './class_parser.js';
import { CallEdge, InvokeKind } from './bytecode_walker.js';
import { ProtoParser } from './proto_parser.js';
import { PomParser } from './pom_parser.js';
import { ArtifactResolver } from './artifact_resolver.js';
import {
    Layout,
    resolveMainJar,
    resolveSourcesJar,
    selectMainJar,
    EXCLUDED_CLASSIFIERS,
} from './path_helpers.js';
import { escapeLike, likeContains, buildFtsQuery, quoteFtsPhrase, compileUserRegex } from './sql_helpers.js';
import { resolveDbPath } from './constants.js';
import { acquireIndexLock, IndexLock } from './index_lock.js';
import { deleteArtifactRows, pruneArtifacts } from './artifact_pruning.js';
import { maintainIndex, readDbSpace } from './db/maintenance.js';

/**
 * Artifacts whose stored rows are cleared per transaction before a re-index
 * pass. Large enough to keep the FTS scan count low, small enough that the WAL
 * does not have to hold a whole repository's worth of deletes.
 */
const DELETE_CHUNK = 5000;

export interface Artifact {
    id: number;
    groupId: string;
    artifactId: string;
    version: string;
    abspath: string;
    hasSource: boolean;
    layout?: Layout | null;
}

/** Raw snake_case row shape returned by artifact-selecting queries. */
interface ArtifactRow {
    id: number;
    group_id: string;
    artifact_id: string;
    version: string;
    abspath: string;
    has_source: number;
    layout?: string | null;
}

interface ClassRow {
    class_name: string;
    simple_name: string;
    id: number;
    group_id: string;
    artifact_id: string;
    version: string;
    abspath: string;
    has_source: number;
    layout?: string | null;
}

/** Selects `ClassRow`s: a class with the artifact that holds it. */
const CLASS_ROW_SELECT = `
            SELECT c.class_name,
                   c.simple_name,
                   a.id,
                   a.group_id,
                   a.artifact_id,
                   a.version,
                   a.abspath,
                   a.has_source,
                   a.layout
            FROM classes_fts c
                     JOIN artifacts a ON c.artifact_id = a.id
        `;

interface ResourceRow {
    path: string;
    id: number;
    group_id: string;
    artifact_id: string;
    version: string;
    abspath: string;
    has_source: number;
    layout?: string | null;
}

interface MethodRow {
    method_name: string;
    class_name: string;
    id: number;
    group_id: string;
    artifact_id: string;
    version: string;
    abspath: string;
    has_source: number;
    layout?: string | null;
}

/** Raw shape of a deduped call-edge group row (before artifact join). */
interface EdgeGroupRow {
    class_name: string;
    method_name: string;
    method_descriptor: string | null;
    invoke_kind: string;
    resolved: number;
    sites: number;
}

/** Result of `searchCallers` / `searchCallees` — a deduped edge with artifacts. */
export interface CallEdgeResult {
    className: string;
    methodName: string;
    methodDescriptor?: string;
    invokeKind: InvokeKind;
    resolved: boolean;
    sites: number;
    artifacts: Artifact[];
}

/** A node in the transitive-impact result set (Module 4 Req 3). */
export interface ImpactNode {
    className: string;
    methodName?: string;
    depth: number;            // 1 = direct caller, 2 = caller-of-caller, ...
    path: string[];           // chain "Class" or "Class.method" from target to this node (inclusive)
    cycle: boolean;           // true if this node was re-encountered (cycle or diamond)
}

/** Result of `impact` — transitive fan-out with caps and cycle markers. */
export interface ImpactResult {
    nodes: ImpactNode[];
    truncated: number;        // count of nodes beyond maxNodes
    callGraphAvailable: boolean;
    maxDepth: number;
    maxNodes: number;
}

/**
 * Result of an indexing run. Returned by `index()` and `refresh()`.
 * - scanned: total artifacts considered (after quick-scan reduction)
 * - added:   artifacts newly inserted into the `artifacts` table this run
 * - updated: existing artifacts re-indexed (mtime changed or full-scan reset)
 * - pruned:  artifacts deleted because their JAR no longer exists
 * - durationMs: wall-clock duration of the run
 * - skipped: true when this call deliberately did no work because another pass
 *   is already running (in this process or another process holding the index
 *   lock); all counters are 0
 */
export interface RefreshResult {
    scanned: number;
    added: number;
    updated: number;
    pruned: number;
    durationMs: number;
    skipped?: boolean;
}

/**
 * Singleton class responsible for indexing Maven artifacts.
 * It scans the local repository and indexes Java classes.
 */
export class Indexer {
    private static instance: Indexer;
    private isIndexing: boolean = false;
    /** Coalesces watcher/scheduler events that arrive while a pass is running. */
    private pendingReindex: boolean = false;
    private watcher: FSWatcher | null = null;
    private debounceTimer: NodeJS.Timeout | null = null;
    private scheduleTimer: NodeJS.Timeout | null = null;
    /** When true, indexArtifactClasses writes into `_new` shadow tables. */
    private shadowMode: boolean = false;
    /** Number of classes skipped during the current/last indexing run due to EXCLUDED_PACKAGES. */
    private skippedByExcludes: number = 0;
    /** Held for the whole pass (refresh() shares it with its nested index()). */
    private indexLock: IndexLock | null = null;
    /**
     * When false a pass skips the (synchronous) VACUUM. The MCP server turns it
     * off because the compaction would freeze its tool handlers for the whole
     * rewrite; short-lived CLI commands keep it on.
     */
    private autoVacuum: boolean = true;

    private constructor() {
    }

    public static getInstance(): Indexer {
        if (!Indexer.instance) {
            Indexer.instance = new Indexer();
        }
        return Indexer.instance;
    }

    /** Enables or disables the automatic compaction performed after a pass. */
    public setAutoVacuum(enabled: boolean): void {
        this.autoVacuum = enabled;
    }

    /** Returns the active table name (with `_new` suffix when in shadow mode). */
    private tableName(base: string): string {
        return this.shadowMode ? `${base}_new` : base;
    }

    /** Single row-to-Artifact mapper used by every artifact-returning query. */
    private mapArtifact(row: ArtifactRow | ClassRow | ResourceRow): Artifact {
        return {
            id: row.id,
            groupId: row.group_id,
            artifactId: row.artifact_id,
            version: row.version,
            abspath: row.abspath,
            hasSource: Boolean(row.has_source),
            layout: (row.layout as Layout | null | undefined) ?? null,
        };
    }

    /** Groups class rows by class_name, dedup by groupId:artifactId (keep first seen). */
    private groupByArtifact(rows: ClassRow[]): { className: string; artifacts: Artifact[] }[] {
        const resultMap = new Map<string, Artifact[]>();
        for (const row of rows) {
            const art = this.mapArtifact(row);
            if (!resultMap.has(row.class_name)) {
                resultMap.set(row.class_name, []);
            }
            const artifacts = resultMap.get(row.class_name)!;
            const key = `${art.groupId}:${art.artifactId}`;
            if (!artifacts.some(a => `${a.groupId}:${a.artifactId}` === key)) {
                artifacts.push(art);
            }
        }
        return Array.from(resultMap.entries()).map(([className, artifacts]) => ({
            className,
            artifacts,
        }));
    }

    /** Groups method rows by method_name + class_name, dedup by groupId:artifactId. */
    private groupByMethod(rows: MethodRow[]): { methodName: string; className: string; artifacts: Artifact[] }[] {
        const resultMap = new Map<string, { methodName: string; className: string; artifacts: Artifact[] }>();
        for (const row of rows) {
            const key = `${row.method_name}\u0000${row.class_name}`;
            if (!resultMap.has(key)) {
                resultMap.set(key, { methodName: row.method_name, className: row.class_name, artifacts: [] });
            }
            const entry = resultMap.get(key)!;
            const art = this.mapArtifact(row);
            const artKey = `${art.groupId}:${art.artifactId}`;
            if (!entry.artifacts.some(a => `${a.groupId}:${a.artifactId}` === artKey)) {
                entry.artifacts.push(art);
            }
        }
        return Array.from(resultMap.values());
    }

    /**
     * Starts watching the local repository for changes.
     */
    public async startWatch() {
        const config = await Config.getInstance();
        const watchPaths = [];

        // Simple: Just add the main repository paths
        if (config.localRepository && fsSync.existsSync(config.localRepository)) {
            watchPaths.push(config.localRepository);
        }

        if (config.gradleRepository && fsSync.existsSync(config.gradleRepository)) {
            watchPaths.push(config.gradleRepository);
        }

        if (watchPaths.length === 0) {
            console.error("No repository paths found, skipping watch mode.");
            return;
        }

        if (this.watcher) {
            return;
        }

        console.error(`🔍 Starting file watcher on: ${watchPaths.join(', ')}`);

        try {
            // Use glob patterns to watch specific files
            const toGlobPath = (p: string) => p.split(path.sep).join('/');
            const watchPatterns = watchPaths.flatMap(p => [
                `${toGlobPath(p)}/**/*.jar`,
                `${toGlobPath(p)}/**/*.pom`
            ]);

            this.watcher = chokidar.watch(watchPatterns, {
                // Ignore dotfiles and specific directories
                ignored: /(^|[\/\\])\.|node_modules|target|build/,
                persistent: true,
                ignoreInitial: true,
                awaitWriteFinish: {
                    stabilityThreshold: 2000,
                    pollInterval: 100
                },
                ignorePermissionErrors: true
            });

            // Watch for file additions and changes.
            // Directory events are logged but do not trigger a reindex (T3.2):
            // directory creation/removal is always accompanied by file events,
            // and acting on dir events alone causes spurious reindexes.
            this.watcher
                .on('add', (filePath) => {
                    if (filePath.endsWith('.jar') || filePath.endsWith('.pom')) {
                        console.error(`📄 New file detected: ${path.basename(filePath)}`);
                        this.triggerReindex();
                    }
                })
                .on('addDir', (dirPath) => {
                    console.error(`📁 New directory detected: ${path.basename(dirPath)}`);
                })
                .on('unlink', (filePath) => {
                    if (filePath.endsWith('.jar') || filePath.endsWith('.pom')) {
                        console.error(`🗑️ File removed: ${path.basename(filePath)}`);
                        this.triggerReindex();
                    }
                })
                .on('unlinkDir', (dirPath) => {
                    console.error(`🗑️ Directory removed: ${path.basename(dirPath)}`);
                })
                .on('error', (error: unknown) => {
                    const errorMessage = error instanceof Error ? error.message : String(error);
                    console.error(`❌ Watcher error: ${errorMessage}`);
                });

            console.error('✅ File watcher started successfully');
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            console.error(`❌ Failed to start watcher: ${errorMessage}`);
        }
    }

    /**
     * Starts a scheduled job to reindex every 1 hour.
     */
    public startSchedule() {
        if (this.scheduleTimer) {
            return;
        }

        console.error('⏰ Starting scheduled reindex job (every 1 hour)...');

        this.scheduleTimer = setInterval(() => {
            console.error('⏰ Scheduled reindex triggered...');
            this.index().catch(console.error);
        }, 3600000); // 1 hour
    }

    /**
     * Trigger reindexing with debouncing (wait a bit for multiple changes)
     * @param debounceSeconds - debounce delay in seconds (default: 3)
     */
    public triggerReindex(debounceSeconds: number = 3) {
        if (this.debounceTimer) {
            clearTimeout(this.debounceTimer);
        }

        this.debounceTimer = setTimeout(() => {
            console.error('🔄 Changes detected - triggering reindex...');
            this.index().catch(console.error);
        }, debounceSeconds * 1000);
    }

    /**
     * Stops the file watcher and clears any pending debounce timer (T3.5).
     * Safe to call when no watcher is active.
     */
    public async stopWatch() {
        if (this.debounceTimer) {
            clearTimeout(this.debounceTimer);
            this.debounceTimer = null;
        }
        if (this.watcher) {
            console.error('⏹️ Stopping file watcher...');
            await this.watcher.close();
            this.watcher = null;
            console.error('✅ File watcher stopped.');
        }
    }

    /**
     * Stops the scheduled reindex job (T3.5).
     * Safe to call when no schedule is active.
     */
    public stopSchedule() {
        if (this.scheduleTimer) {
            console.error('⏹️ Stopping scheduled reindex job...');
            clearInterval(this.scheduleTimer);
            this.scheduleTimer = null;
            console.error('✅ Scheduled reindex job stopped.');
        }
    }

    /**
     * Forces a full re-index of the repository using shadow tables.
     * Builds into `_new` tables, then atomically swaps on success.
     * On failure, old index is left untouched.
     */
    public async refresh(opts: { quickScan?: boolean; groupIdPrefix?: string } = {}): Promise<RefreshResult> {
        // A shadow rebuild cannot run on top of another pass in this process.
        if (this.isIndexing || this.indexLock) {
            console.error("An indexing pass is already running; skipping refresh.");
            return { scanned: 0, added: 0, updated: 0, pruned: 0, durationMs: 0, skipped: true };
        }
        // Acquire before any DDL: a refresh resets is_indexed and swaps tables,
        // so a skipped pass must leave the database completely untouched.
        // index() reuses the lock this method holds for its nested shadow pass.
        const lock = await acquireIndexLock(resolveDbPath());
        if (!lock) {
            console.error("Another maven-indexer process is indexing this database; skipping refresh.");
            return { scanned: 0, added: 0, updated: 0, pruned: 0, durationMs: 0, skipped: true };
        }
        this.indexLock = lock;
        try {
            return await this.doRefresh(opts);
        } finally {
            this.indexLock = null;
            lock.release();
            // A watcher/scheduler pass that arrived while the lock was held was
            // queued by index(); run it now that the rebuild is done, otherwise
            // it would wait for the hourly schedule.
            if (this.pendingReindex) {
                this.pendingReindex = false;
                this.index().catch(e => console.error("Pending reindex failed", e));
            }
        }
    }

    /** Body of refresh(); runs only while the index lock is held. */
    private async doRefresh(opts: { quickScan?: boolean; groupIdPrefix?: string }): Promise<RefreshResult> {
        const db = DB.getInstance();
        console.error("Refreshing index (shadow-table mode)...");

        // 1. Create shadow tables
        db.exec(`
            DROP TABLE IF EXISTS classes_fts_new;
            CREATE VIRTUAL TABLE classes_fts_new USING fts5(artifact_id UNINDEXED, class_name, simple_name, tokenize="trigram");
            DROP TABLE IF EXISTS inheritance_new;
            CREATE TABLE inheritance_new (id INTEGER PRIMARY KEY AUTOINCREMENT, artifact_id INTEGER NOT NULL, class_name TEXT NOT NULL, parent_class_name TEXT NOT NULL, type TEXT NOT NULL);
            DROP TABLE IF EXISTS resources_new;
            CREATE TABLE resources_new (id INTEGER PRIMARY KEY AUTOINCREMENT, artifact_id INTEGER NOT NULL, path TEXT NOT NULL, content TEXT, type TEXT);
            DROP TABLE IF EXISTS resource_classes_new;
            CREATE TABLE resource_classes_new (id INTEGER PRIMARY KEY AUTOINCREMENT, resource_id INTEGER NOT NULL, class_name TEXT NOT NULL);
            DROP TABLE IF EXISTS methods_new;
            CREATE TABLE methods_new (id INTEGER PRIMARY KEY AUTOINCREMENT, artifact_id INTEGER NOT NULL, class_name TEXT NOT NULL, method_name TEXT NOT NULL, descriptor TEXT, UNIQUE(artifact_id, class_name, method_name, descriptor));
            DROP TABLE IF EXISTS dependencies_new;
            CREATE TABLE dependencies_new (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                artifact_id INTEGER NOT NULL,
                dep_group_id TEXT NOT NULL,
                dep_artifact_id TEXT NOT NULL,
                dep_version TEXT,
                scope TEXT,
                optional INTEGER DEFAULT 0,
                FOREIGN KEY (artifact_id) REFERENCES artifacts(id) ON DELETE CASCADE
            );
            DROP TABLE IF EXISTS call_edges_new;
            CREATE TABLE call_edges_new (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                caller_class TEXT NOT NULL,
                caller_method TEXT NOT NULL,
                caller_descriptor TEXT,
                callee_class TEXT NOT NULL,
                callee_method TEXT NOT NULL,
                callee_descriptor TEXT,
                invoke_kind TEXT NOT NULL,
                artifact_id INTEGER NOT NULL,
                resolved INTEGER NOT NULL DEFAULT 1,
                FOREIGN KEY (artifact_id) REFERENCES artifacts(id) ON DELETE CASCADE
            );
        `);
        db.prepare('UPDATE artifacts SET is_indexed = 0').run();

        try {
            const result = await this.index({ ...opts, shadow: true });

            // 2. Atomic swap
            db.transaction(() => {
                db.exec('DROP TABLE classes_fts');
                db.exec('ALTER TABLE classes_fts_new RENAME TO classes_fts');
                db.exec('DROP TABLE inheritance');
                db.exec('ALTER TABLE inheritance_new RENAME TO inheritance');
                db.exec('DROP TABLE resources');
                db.exec('ALTER TABLE resources_new RENAME TO resources');
                db.exec('DROP TABLE resource_classes');
                db.exec('ALTER TABLE resource_classes_new RENAME TO resource_classes');
                db.exec('DROP TABLE IF EXISTS methods');
                db.exec('ALTER TABLE methods_new RENAME TO methods');
                db.exec('DROP TABLE IF EXISTS dependencies');
                db.exec('ALTER TABLE dependencies_new RENAME TO dependencies');
                db.exec('DROP TABLE IF EXISTS call_edges');
                db.exec('ALTER TABLE call_edges_new RENAME TO call_edges');
                db.exec('CREATE INDEX IF NOT EXISTS idx_inheritance_parent ON inheritance(parent_class_name)');
                db.exec('CREATE INDEX IF NOT EXISTS idx_resources_artifact ON resources(artifact_id)');
                db.exec('CREATE INDEX IF NOT EXISTS idx_resource_classes_class ON resource_classes(class_name)');
                db.exec('CREATE INDEX IF NOT EXISTS idx_methods_name ON methods(method_name)');
                db.exec('CREATE INDEX IF NOT EXISTS idx_methods_class ON methods(class_name)');
                db.exec('CREATE INDEX IF NOT EXISTS idx_dependencies_artifact ON dependencies(artifact_id)');
                db.exec('CREATE INDEX IF NOT EXISTS idx_dependencies_dep ON dependencies(dep_group_id, dep_artifact_id)');
                db.exec('CREATE INDEX IF NOT EXISTS idx_call_edges_caller ON call_edges(caller_class, caller_method)');
                db.exec('CREATE INDEX IF NOT EXISTS idx_call_edges_callee ON call_edges(callee_class, callee_method)');
                db.exec('CREATE INDEX IF NOT EXISTS idx_call_edges_artifact ON call_edges(artifact_id)');
                const now = new Date().toISOString();
                db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_indexed_at', ?)").run(now);
                // A rebuild just re-read every artifact; reset the full-scan clock
                // so the next scheduled pass does not redo it immediately.
                db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_full_scan', ?)").run(now);
                db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_skipped_by_excludes', ?)").run(String(this.skippedByExcludes));
            });
            console.error("Shadow-table swap complete.");
            // The swap just dropped the previous tables: what their pages
            // occupied is on the freelist until VACUUM returns it. Left alone,
            // the file stays at twice the live size forever.
            maintainIndex(db, db.currentPath, { purgeCallEdges: !isCallGraphEnabled(), optimizeFts: true, vacuum: this.autoVacuum });
            return result;
        } catch (e) {
            // 3. Cleanup shadow tables; old index untouched
            console.error("Refresh failed, cleaning up shadow tables...", e);
            db.exec(`
                DROP TABLE IF EXISTS classes_fts_new;
                DROP TABLE IF EXISTS inheritance_new;
                DROP TABLE IF EXISTS resources_new;
                DROP TABLE IF EXISTS resource_classes_new;
                DROP TABLE IF EXISTS methods_new;
                DROP TABLE IF EXISTS dependencies_new;
                DROP TABLE IF EXISTS call_edges_new;
            `);
            throw e;
        }
    }

    /**
     * Main indexing process.
     * 1. Scans the file system for Maven artifacts.
     * 2. Synchronizes the database with found artifacts.
     * 3. Indexes classes for artifacts that haven't been indexed yet.
     *
     * Returns a `RefreshResult` with counts of scanned/added/updated/pruned artifacts
     * and the wall-clock duration. In shadow mode (called by `refresh()`), the
     * mtime-based incremental path is skipped, so `pruned` is always 0 and all
     * existing artifacts are re-indexed.
     */
    public async index(opts: { quickScan?: boolean; groupIdPrefix?: string; shadow?: boolean } = {}): Promise<RefreshResult> {
        if (this.isIndexing) {
            // Coalesce: queue at most one follow-up pass (T3.1).
            this.pendingReindex = true;
            return { scanned: 0, added: 0, updated: 0, pruned: 0, durationMs: 0, skipped: true };
        }
        // `this.indexLock` without an owned lock means refresh() holds it for
        // its shadow pass. Only that nested call may reuse it; other passes
        // must not write on top of the rebuild (which already covers them).
        if (this.indexLock && !opts.shadow) {
            // Queue it instead of dropping it: refresh() drains this request
            // once it releases the lock, so a change seen after the shadow
            // scan is not lost until the next hourly pass.
            this.pendingReindex = true;
            return { scanned: 0, added: 0, updated: 0, pruned: 0, durationMs: 0, skipped: true };
        }
        const startTime = Date.now();
        this.isIndexing = true;
        this.shadowMode = opts.shadow ?? false;
        console.error("Starting index...");
        this.skippedByExcludes = 0;

        // Counts tracked across the run.
        let scanned = 0;
        let added = 0;
        let pruned = 0;
        /** Whether this pass rewrote every artifact, not just the changed ones. */
        let fullScan = false;
        let ownedLock = false;

        try {
            // Only one process may scan/write the shared index at a time. The
            // lock is held for the whole pass, including the file scan; a pass
            // that cannot get it skips instead of colliding on SQLite writes.
            if (!this.indexLock) {
                const lock = await acquireIndexLock(resolveDbPath());
                if (!lock) {
                    console.error("Another maven-indexer process is indexing this database; skipping this pass.");
                    return { scanned: 0, added: 0, updated: 0, pruned: 0, durationMs: 0, skipped: true };
                }
                this.indexLock = lock;
                ownedLock = true;
            }

            const config = await Config.getInstance();
            const repoPath = config.localRepository;
            const gradleRepoPath = config.gradleRepository;
            const db = DB.getInstance();

            if (!repoPath && !gradleRepoPath) {
                console.error("No repository path found.");
                return { scanned: 0, added: 0, updated: 0, pruned: 0, durationMs: Date.now() - startTime };
            }

            // Incremental path: prune already-indexed classes that the current
            // EXCLUDED_PACKAGES now filters out (so a filter change is honored
            // without a full shadow-table rebuild). Skipped in shadow mode
            // (refresh() rebuilds into fresh tables, so excludes are honored
            // naturally by the indexing loop).
            if (!this.shadowMode && config.normalizedExcludedPackages.length > 0) {
                const prunedByFilter = this.pruneExcludedClasses(config.normalizedExcludedPackages);
                if (prunedByFilter > 0) {
                    console.error(`Pruned ${prunedByFilter} class row(s) matching EXCLUDED_PACKAGES.`);
                }
            }

            // 1. Scan for artifacts
            // When groupIdPrefix is set, narrow the filesystem walk to that group
            // (intersected with INCLUDED_PACKAGES) so targeted passes don't walk
            // the whole repository.
            console.error("Scanning repository structure...");
            let artifacts: Artifact[] = [];
            let scanPatterns = config.normalizedIncludedPackages;
            let skipScan = false;
            if (opts.groupIdPrefix) {
                const prefix = opts.groupIdPrefix;
                if (config.normalizedIncludedPackages.length === 0 || this.isGroupIncluded(prefix, config.normalizedIncludedPackages)) {
                    scanPatterns = [prefix];
                } else {
                    const narrowed = config.normalizedIncludedPackages.filter(p => p.startsWith(prefix + '.'));
                    if (narrowed.length > 0) {
                        scanPatterns = narrowed;
                    } else {
                        skipScan = true;
                    }
                }
            }

            if (!skipScan && repoPath && fsSync.existsSync(repoPath)) {
                console.error(`Scanning Maven repo: ${repoPath}`);
                const mavenArtifacts = await this.scanRepository(repoPath, scanPatterns);
                console.error(`Found ${mavenArtifacts.length} Maven artifacts.`);
                artifacts = artifacts.concat(mavenArtifacts);
            }

            if (!skipScan && gradleRepoPath && fsSync.existsSync(gradleRepoPath)) {
                console.error(`Scanning Gradle repo: ${gradleRepoPath}`);
                const gradleArtifacts = await this.scanGradleRepository(gradleRepoPath, scanPatterns);
                console.error(`Found ${gradleArtifacts.length} Gradle artifacts.`);
                artifacts = artifacts.concat(gradleArtifacts);
            }

            console.error(`Found ${artifacts.length} total artifacts on disk.`);

            // Apply groupIdPrefix filter if specified
            if (opts.groupIdPrefix) {
                const prefix = opts.groupIdPrefix;
                artifacts = artifacts.filter(a => a.groupId === prefix || a.groupId.startsWith(prefix + '.'));
                console.error(`After groupIdPrefix filter (${prefix}): ${artifacts.length} artifacts.`);
            }

            // Apply quick scan: keep only best version per groupId:artifactId
            if (opts.quickScan) {
                console.error('[quick-scan] Indexing only best version per artifact...');
                const groups = new Map<string, Artifact[]>();
                for (const art of artifacts) {
                    const key = `${art.groupId}:${art.artifactId}`;
                    if (!groups.has(key)) groups.set(key, []);
                    groups.get(key)!.push(art);
                }
                const winners: Artifact[] = [];
                for (const candidates of groups.values()) {
                    const best = await ArtifactResolver.resolveBestArtifact(candidates);
                    if (best) winners.push(best);
                }
                artifacts = winners;
                console.error(`Quick scan: reduced to ${artifacts.length} artifacts (one per groupId:artifactId).`);
            }

            scanned = artifacts.length;

            // 2. Persist artifacts and determine what needs indexing
            // We use is_indexed = 0 for new artifacts.
            const insertArtifact = db.prepare(`
                INSERT
                OR IGNORE INTO artifacts (group_id, artifact_id, version, abspath, has_source, is_indexed, layout)
                VALUES (@groupId, @artifactId, @version, @abspath, @hasSource, 0, @layout)
            `);

            // Use a transaction only for the batch insert of artifacts.
            // Track `added` via INSERT OR IGNORE changes (1 = newly inserted, 0 = already existed).
            db.transaction(() => {
                for (const art of artifacts) {
                    const res = insertArtifact.run({
                        groupId: art.groupId,
                        artifactId: art.artifactId,
                        version: art.version,
                        abspath: art.abspath,
                        hasSource: art.hasSource ? 1 : 0,
                        layout: art.layout ?? null
                    });
                    added += res.changes;
                }
            });

            // Check if we need to backfill inheritance data (legacy migration path).
            // In shadow mode this check is naturally skipped (indexedArtifactsCount is 0).
            const inheritanceTable = this.tableName('inheritance');
            const inheritanceCount = db.prepare(`SELECT COUNT(*) as count FROM ${inheritanceTable}`).get() as { count: number };
            const indexedArtifactsCount = db.prepare('SELECT COUNT(*) as count FROM artifacts WHERE is_indexed = 1').get() as {
                count: number
            };

            if (!opts.groupIdPrefix && inheritanceCount.count === 0 && indexedArtifactsCount.count > 0) {
                console.error("Detected missing inheritance data. Forcing re-index of classes...");
                db.transaction(() => {
                    db.prepare('UPDATE artifacts SET is_indexed = 0').run();
                    db.prepare(`DELETE FROM ${this.tableName('classes_fts')}`).run();
                    // inheritance is already empty
                });
            }

            // Incremental indexing logic (non-shadow path only).
            // In shadow mode, refresh() has already reset is_indexed=0 for all
            // artifacts and we're rebuilding into _new tables, so mtime-based
            // skipping and pruning don't apply.
            const groupPrefix = opts.groupIdPrefix;
            const groupPrefixLike = groupPrefix ? `${escapeLike(groupPrefix)}.%` : undefined;

            if (!this.shadowMode) {
                // Determine if a full scan is needed based on last_full_scan timestamp.
                // Targeted group scans never escalate to a full-repository re-index.
                const fullScanIntervalHours = parseInt(process.env.MAVEN_INDEXER_FULL_SCAN_INTERVAL_HOURS || '24', 10);
                const lastFullScanRow = db.prepare("SELECT value FROM meta WHERE key = 'last_full_scan'").get() as { value: string } | undefined;
                const needsFullScan = !groupPrefix && (!lastFullScanRow || (Date.now() - new Date(lastFullScanRow.value).getTime()) > fullScanIntervalHours * 3600 * 1000);

                fullScan = needsFullScan;
                if (needsFullScan) {
                    console.error("Performing full scan (mtime-based incremental skipped)...");
                    db.transaction(() => {
                        db.prepare('UPDATE artifacts SET is_indexed = 0').run();
                        db.exec('DELETE FROM artifact_dir_mtimes');
                    });
                } else {
                    // Incremental: stat each artifact dir, compare mtime, mark changed for re-index.
                    console.error("Performing incremental scan (mtime-based)...");
                    const allArtifacts = groupPrefix
                        ? db.prepare("SELECT id, abspath, layout, is_indexed FROM artifacts WHERE group_id = ? OR group_id LIKE ? ESCAPE '\\'").all(groupPrefix, groupPrefixLike) as { id: number; abspath: string; layout: string | null; is_indexed: number }[]
                        : db.prepare('SELECT id, abspath, layout, is_indexed FROM artifacts').all() as { id: number; abspath: string; layout: string | null; is_indexed: number }[];
                    const getMtimeStmt = db.prepare('SELECT mtime FROM artifact_dir_mtimes WHERE artifact_id = ?');
                    const setMtimeStmt = db.prepare('INSERT OR REPLACE INTO artifact_dir_mtimes (artifact_id, dir_path, mtime) VALUES (?, ?, ?)');
                    const markForIndexStmt = db.prepare('UPDATE artifacts SET is_indexed = 0 WHERE id = ?');

                    for (const art of allArtifacts) {
                        const dirPath = art.layout === 'gradle' ? path.dirname(art.abspath) : art.abspath;
                        try {
                            const stat = fsSync.statSync(dirPath);
                            const existing = getMtimeStmt.get(art.id) as { mtime: number } | undefined;
                            if (art.is_indexed === 1 && existing && existing.mtime === stat.mtimeMs) {
                                // Unchanged, skip.
                            } else {
                                // Changed or new, mark for indexing.
                                if (art.is_indexed === 1) {
                                    markForIndexStmt.run(art.id);
                                }
                                setMtimeStmt.run(art.id, dirPath, stat.mtimeMs);
                            }
                        } catch {
                            // Directory doesn't exist — will be pruned below.
                        }
                    }
                }

                // Prune artifacts whose main JAR no longer exists on disk.
                const allArtifactsForPrune = groupPrefix
                    ? db.prepare("SELECT id, artifact_id, version, abspath, layout FROM artifacts WHERE group_id = ? OR group_id LIKE ? ESCAPE '\\'").all(groupPrefix, groupPrefixLike) as { id: number; artifact_id: string; version: string; abspath: string; layout: string | null }[]
                    : db.prepare('SELECT id, artifact_id, version, abspath, layout FROM artifacts').all() as { id: number; artifact_id: string; version: string; abspath: string; layout: string | null }[];
                const artifactsToDelete: number[] = [];
                for (const art of allArtifactsForPrune) {
                    const artifactLike = { abspath: art.abspath, artifactId: art.artifact_id, version: art.version, layout: art.layout as Layout | null };
                    const mainJar = resolveMainJar(artifactLike);
                    if (!fsSync.existsSync(mainJar)) {
                        artifactsToDelete.push(art.id);
                    }
                }
                if (artifactsToDelete.length > 0) {
                    console.error(`Pruning ${artifactsToDelete.length} artifacts with missing JARs...`);
                    pruneArtifacts(db, artifactsToDelete);
                }
                pruned = artifactsToDelete.length;
            }

            // 3. Find artifacts that need indexing (is_indexed = 0)
            const artifactsToIndex = groupPrefix
                ? db.prepare(`
                    SELECT id, group_id as groupId, artifact_id as artifactId, version, abspath, has_source as hasSource, layout
                    FROM artifacts
                    WHERE is_indexed = 0 AND (group_id = ? OR group_id LIKE ? ESCAPE '\\')
                `).all(groupPrefix, groupPrefixLike) as Artifact[]
                : db.prepare(`
                    SELECT id, group_id as groupId, artifact_id as artifactId, version, abspath, has_source as hasSource, layout
                    FROM artifacts
                    WHERE is_indexed = 0
                `).all() as Artifact[];

            console.error(`${artifactsToIndex.length} artifacts need indexing.`);

            // `updated` = existing artifacts re-indexed (total to index minus newly added).
            const updated = Math.max(0, artifactsToIndex.length - added);

            // 4. Scan JARs for classes and update DB
            // Re-indexing appends: everything below is a plain INSERT, and
            // `methods` never dedups while its descriptor is NULL. Clear the
            // artifacts about to be read first, or every pass that re-indexes
            // one (the 24h full scan, a directory mtime change) stores another
            // copy of its classes, inheritance, resources and call edges, and
            // the database grows without bound (#36). In shadow mode the `_new`
            // tables start empty, so there is nothing to clear.
            // Batched: an index of a large repository deletes gigabytes here, and
            // one transaction that big grows the WAL by as much again.
            if (!this.shadowMode) {
                for (let i = 0; i < artifactsToIndex.length; i += DELETE_CHUNK) {
                    const ids = artifactsToIndex.slice(i, i + DELETE_CHUNK).map(a => a.id);
                    db.transaction(() => deleteArtifactRows(db, ids));
                }
            }

            const CHUNK_SIZE = 50;
            let processedCount = 0;

            for (let i = 0; i < artifactsToIndex.length; i += CHUNK_SIZE) {
                const chunk = artifactsToIndex.slice(i, i + CHUNK_SIZE);
                // Keep the cross-process lock fresh during long synchronous work.
                this.indexLock?.beat();
                await Promise.all(chunk.map(artifact => this.indexArtifactClasses(artifact)));
                processedCount += chunk.length;

                // Record directory mtimes for indexed artifacts (non-shadow path only).
                if (!this.shadowMode) {
                    db.transaction(() => {
                        const setMtimeStmt = db.prepare('INSERT OR REPLACE INTO artifact_dir_mtimes (artifact_id, dir_path, mtime) VALUES (?, ?, ?)');
                        for (const artifact of chunk) {
                            const dirPath = artifact.layout === 'gradle' ? path.dirname(artifact.abspath) : artifact.abspath;
                            try {
                                const stat = fsSync.statSync(dirPath);
                                setMtimeStmt.run(artifact.id, dirPath, stat.mtimeMs);
                            } catch {
                                // Directory doesn't exist — skip (will be pruned on next pass).
                            }
                        }
                    });
                }

                if (processedCount % 100 === 0) {
                    console.error(`Processed ${processedCount}/${artifactsToIndex.length} artifacts...`);
                }
            }

            // Record last_indexed_at and last_full_scan on success (non-shadow path only;
            // shadow path records them inside the refresh() swap transaction).
            if (!this.shadowMode) {
                const now = new Date().toISOString();
                db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_indexed_at', ?)").run(now);
                // Only a pass that actually re-read every artifact resets the
                // full-scan clock. Updating it on incremental passes would keep
                // needsFullScan false forever while the hourly schedule runs, so
                // the periodic full scan (and the FTS optimize it triggers)
                // would never happen.
                if (fullScan) {
                    db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_full_scan', ?)").run(now);
                }
                db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('last_skipped_by_excludes', ?)").run(String(this.skippedByExcludes));

                // Reclaim what the pass left on the freelist, and drop call edges
                // when the call graph is off. Runs last: the counts above are
                // already recorded, and housekeeping must never fail a pass.
                // Targeted group scans skip maintenance so an interactive lookup
                // never stalls on a synchronous VACUUM.
                // refresh() runs it after its own table swap instead.
                if (!groupPrefix) {
                    maintainIndex(db, db.currentPath, { purgeCallEdges: !isCallGraphEnabled(), optimizeFts: fullScan, vacuum: this.autoVacuum });
                }
            }

            console.error(`Indexing complete.`);
            return { scanned, added, updated, pruned, durationMs: Date.now() - startTime };
        } catch (e) {
            console.error("Indexing failed", e);
            throw e; // propagate to caller
        } finally {
            if (ownedLock) {
                this.indexLock?.release();
                this.indexLock = null;
            }
            this.isIndexing = false;
            this.shadowMode = false;
            // Drain a coalesced reindex request (T3.1). Only one follow-up
            // pass runs regardless of how many events arrived during indexing.
            if (this.pendingReindex) {
                this.pendingReindex = false;
                // Fire-and-forget; errors are logged inside index().
                this.index().catch(e => console.error("Pending reindex failed", e));
            }
        }
    }

    /**
     * Recursively scans a directory for Maven artifacts (POM files).
     *
     * @param repoRoot The root directory of the Maven repository.
     * @param normalizedPatterns List of normalized package patterns to include.
     */
    private async scanRepository(repoRoot: string, normalizedPatterns: string[] = []): Promise<Artifact[]> {
        const results: Artifact[] = [];

        const scanDir = async (dir: string) => {
            let entries;
            try {
                entries = await fs.readdir(dir, { withFileTypes: true });
            } catch (e) {
                return;
            }

            const pomFiles = entries.filter(e => e.isFile() && e.name.endsWith('.pom'));

            if (pomFiles.length > 0) {
                const version = path.basename(dir);
                const artifactDir = path.dirname(dir);
                const artifactId = path.basename(artifactDir);
                const groupDir = path.dirname(artifactDir);

                const relGroupPath = path.relative(repoRoot, groupDir);
                const groupId = relGroupPath.split(path.sep).join('.');

                if (groupId && artifactId && version && !groupId.startsWith('..')) {
                    const sourceJarPath = path.join(dir, `${artifactId}-${version}-sources.jar`);
                    // Use sync check for speed in this context or cache it
                    const hasSource = fsSync.existsSync(sourceJarPath);

                    results.push({
                        id: 0, // Placeholder
                        groupId,
                        artifactId,
                        version,
                        abspath: dir,
                        hasSource,
                        layout: 'maven'
                    });
                    return;
                }
            }

            for (const entry of entries) {
                if (entry.isDirectory()) {
                    if (entry.name.startsWith('.')) continue;
                    await scanDir(path.join(dir, entry.name));
                }
            }
        };

        const startDirs = this.getMavenStartDirs(repoRoot, normalizedPatterns);
        console.error(`Scanning Maven directories: ${startDirs.join(', ')}`);

        for (const startDir of startDirs) {
            await scanDir(startDir);
        }
        return results;
    }

    /**
     * Calculates the starting directories for Maven scanning based on included packages.
     *
     * @param repoRoot The root of the Maven repository.
     * @param normalizedPatterns The list of normalized included packages.
     */
    private getMavenStartDirs(repoRoot: string, normalizedPatterns: string[]): string[] {
        if (normalizedPatterns.length === 0) {
            return [repoRoot];
        }

        return normalizedPatterns.map(p => path.join(repoRoot, p.split('.').join(path.sep)));
    }

    /**
     * Checks if a group ID is included in the normalized patterns.
     *
     * @param groupId The group ID (e.g., "com.google.guava").
     * @param normalizedPatterns The list of normalized patterns.
     */
    private isGroupIncluded(groupId: string, normalizedPatterns: string[]): boolean {
        if (!normalizedPatterns || normalizedPatterns.length === 0) return true;

        for (const pattern of normalizedPatterns) {
            if (groupId === pattern || groupId.startsWith(pattern + '.')) {
                return true;
            }
        }
        return false;
    }

    /**
     * Scans a Gradle cache directory for artifacts.
     * Structure: group/artifact/version/hash/file
     *
     * @param rootDir The root directory of the Gradle cache (e.g., ~/.gradle/caches/modules-2/files-2.1).
     * @param normalizedPatterns List of normalized package patterns to include.
     */
    private async scanGradleRepository(rootDir: string, normalizedPatterns: string[] = []): Promise<Artifact[]> {
        const results: Artifact[] = [];

        // Helper to read directory safely
        const readDirSafe = async (p: string) => {
            try {
                return await fs.readdir(p, { withFileTypes: true });
            } catch (e) {
                return [];
            }
        };

        const groupDirs = await readDirSafe(rootDir);
        for (const groupEntry of groupDirs) {
            if (!groupEntry.isDirectory()) continue;
            const groupId = groupEntry.name;

            if (!this.isGroupIncluded(groupId, normalizedPatterns)) {
                continue;
            }

            const groupPath = path.join(rootDir, groupId);

            const artifactDirs = await readDirSafe(groupPath);
            for (const artifactEntry of artifactDirs) {
                if (!artifactEntry.isDirectory()) continue;
                const artifactId = artifactEntry.name;
                const artifactPath = path.join(groupPath, artifactId);

                const versionDirs = await readDirSafe(artifactPath);
                for (const versionEntry of versionDirs) {
                    if (!versionEntry.isDirectory()) continue;
                    const version = versionEntry.name;
                    const versionPath = path.join(artifactPath, version);

                    const hashDirs = await readDirSafe(versionPath);
                    let jarPath: string | null = null;
                    let hasSource = false;

                    // Collect all JAR filenames across hash dirs; pick the main JAR
                    // deterministically via selectMainJar (skips -sources/-javadoc/-tests).
                    const allJarNames: string[] = [];
                    const hashPathByName = new Map<string, string>();

                    for (const hashEntry of hashDirs) {
                        if (!hashEntry.isDirectory()) continue;
                        const hashPath = path.join(versionPath, hashEntry.name);
                        const files = await readDirSafe(hashPath);

                        for (const file of files) {
                            if (file.isFile() && file.name.endsWith('.jar')) {
                                if (file.name.endsWith('-sources.jar')) {
                                    hasSource = true;
                                }
                                allJarNames.push(file.name);
                                hashPathByName.set(file.name, hashPath);
                            }
                        }
                    }

                    const mainJarName = selectMainJar(allJarNames, artifactId, version);
                    if (mainJarName) {
                        jarPath = path.join(hashPathByName.get(mainJarName)!, mainJarName);
                    }

                    if (jarPath) {
                        results.push({
                            id: 0, // Placeholder
                            groupId,
                            artifactId,
                            version,
                            abspath: jarPath, // Full path to JAR
                            hasSource,
                            layout: 'gradle'
                        });
                    }
                }
            }
        }
        return results;
    }

    /**
     * Extracts classes from the artifact's JAR and indexes them.
     * Updates the 'is_indexed' flag upon completion.
     */
    private async indexArtifactClasses(artifact: Artifact): Promise<void> {
        const jarPath = resolveMainJar(artifact);
        const db = DB.getInstance();
        const config = await Config.getInstance();
        const warnedTags = new Set<number>();

        try {
            await fs.access(jarPath);
        } catch {
            // Leave is_indexed=0: the pass cleared this artifact's rows before
            // reading, so marking success would drop it from the index until its
            // directory mtime changed. A JAR that is really gone is pruned by
            // the next pass (or this one, before indexing starts).
            return;
        }

        await new Promise<void>((resolve) => {
            yauzl.open(jarPath, { lazyEntries: true, autoClose: true }, (err, zipfile) => {
                if (err || !zipfile) {
                    // Do not mark it indexed: the pass cleared its rows before this
                    // read, so treating the failure as success would silently drop
                    // the artifact from the index. Leaving it pending makes the
                    // next pass retry after a transient read failure.
                    console.error(`⚠️ Could not read ${artifact.groupId}:${artifact.artifactId}:${artifact.version} (corrupt/unreadable JAR: ${err ? err.message : 'no zipfile'}); leaving it for the next pass.`);
                    resolve();
                    return;
                }

                const classes: string[] = [];
                const inheritance: { className: string, parent: string, type: 'extends' | 'implements' }[] = [];
                const resources: { path: string, content: string, type: string, protoInfo?: any }[] = [];
                const methodData: { className: string, methods: string[] }[] = [];
                const callEdgeData: CallEdge[] = [];

                zipfile.on('entry', (entry) => {
                    if (entry.fileName.endsWith('.class')) {
                        zipfile.openReadStream(entry, (err, readStream) => {
                            if (err || !readStream) {
                                zipfile.readEntry();
                                return;
                            }
                            const chunks: Buffer[] = [];
                            readStream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
                            readStream.on('end', () => {
                                const buffer = Buffer.concat(chunks);
                                try {
                                    const info = ClassParser.parse(buffer);
                                    if (!info.className.includes('$') && info.className.length > 0) {
                                        if (this.shouldIndexClass(info.className, config)) {
                                            classes.push(info.className);
                                            methodData.push({ className: info.className, methods: info.methods ?? [] });
                                            if (info.callEdges && info.callEdges.length > 0) {
                                                for (const edge of info.callEdges) {
                                                    callEdgeData.push(edge);
                                                }
                                            }
                                            if (info.superClass && info.superClass !== 'java.lang.Object') {
                                                inheritance.push({ className: info.className, parent: info.superClass, type: 'extends' });
                                            }
                                            for (const iface of info.interfaces) {
                                                inheritance.push({ className: info.className, parent: iface, type: 'implements' });
                                            }
                                        } else if (this.isPackageIncluded(info.className, config.normalizedExcludedPackages)) {
                                            // Skipped specifically by EXCLUDED_PACKAGES (not by include-filter).
                                            this.skippedByExcludes++;
                                        }
                                    }
                                } catch (e) {
                                    const match = e instanceof Error ? /Unknown constant pool tag (\d+)/.exec(e.message) : null;
                                    const tag = match ? match[1] : undefined;
                                    const tagKey = tag ? Number(tag) : -1;
                                    if (tagKey >= 0 && warnedTags.has(tagKey)) {
                                        // already warned for this tag in this artifact
                                    } else {
                                        if (tagKey >= 0) warnedTags.add(tagKey);
                                        console.error(`Failed to parse class entry ${entry.fileName} in ${artifact.groupId}:${artifact.artifactId}:${artifact.version}: ${e instanceof Error ? e.message : e}`);
                                    }
                                }
                                zipfile.readEntry();
                            });
                        });
                    } else if (entry.fileName.endsWith('.proto')) {
                         zipfile.openReadStream(entry, (err, readStream) => {
                            if (err || !readStream) {
                                zipfile.readEntry();
                                return;
                            }
                            const chunks: Buffer[] = [];
                            readStream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
                            readStream.on('end', () => {
                                const content = Buffer.concat(chunks).toString('utf-8');
                                try {
                                    const protoInfo = ProtoParser.parse(content);
                                    resources.push({
                                        path: entry.fileName,
                                        content: content,
                                        type: 'proto',
                                        protoInfo: protoInfo
                                    });
                                } catch (e) {
                                    console.error(`Failed to parse proto ${entry.fileName}`, e);
                                }
                                zipfile.readEntry();
                            });
                         });
                    } else if (Indexer.isTextResource(entry.fileName, entry.uncompressedSize)) {
                        zipfile.openReadStream(entry, (err, readStream) => {
                            if (err || !readStream) {
                                zipfile.readEntry();
                                return;
                            }
                            const chunks: Buffer[] = [];
                            readStream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
                            readStream.on('end', () => {
                                const content = Buffer.concat(chunks).toString('utf-8');
                                const type = Indexer.resourceTypeFor(entry.fileName);
                                // Dedup identical resource paths within an artifact.
                                if (!resources.some(r => r.path === entry.fileName)) {
                                    resources.push({ path: entry.fileName, content, type });
                                }
                                zipfile.readEntry();
                            });
                        });
                    } else {
                        zipfile.readEntry();
                    }
                });

                zipfile.on('end', () => {
                    try {
                        // Resolve table names once (honors shadow mode for refresh()).
                        const classesTable = this.tableName('classes_fts');
                        const inheritanceTable = this.tableName('inheritance');
                        const resourcesTable = this.tableName('resources');
                        const resourceClassesTable = this.tableName('resource_classes');

                        db.transaction(() => {
                            const insertClass = db.prepare(`
                                INSERT INTO ${classesTable} (artifact_id, class_name, simple_name)
                                VALUES (?, ?, ?)
                            `);
                            const insertInheritance = db.prepare(`
                                INSERT INTO ${inheritanceTable} (artifact_id, class_name, parent_class_name, type)
                                VALUES (?, ?, ?, ?)
                            `);
                            const insertResource = db.prepare(`
                                INSERT INTO ${resourcesTable} (artifact_id, path, content, type)
                                VALUES (?, ?, ?, ?)
                            `);
                            const insertResourceClass = db.prepare(`
                                INSERT INTO ${resourceClassesTable} (resource_id, class_name)
                                VALUES (?, ?)
                            `);
                            const checkClassExists = db.prepare(`SELECT 1 FROM ${classesTable} WHERE artifact_id = ? AND class_name = ?`);

                            for (const cls of classes) {
                                const simpleName = cls.split('.').pop() || cls;
                                insertClass.run(artifact.id, cls, simpleName);
                            }

                            for (const item of inheritance) {
                                insertInheritance.run(artifact.id, item.className, item.parent, item.type);
                            }

                            for (const res of resources) {
                                const result = insertResource.run(artifact.id, res.path, res.content, res.type);
                                const resourceId = result.lastInsertRowid;

                                if (res.type === 'proto' && res.protoInfo) {
                                    let packageName = res.protoInfo.javaPackage || res.protoInfo.package || '';
                                    let outerClassName = res.protoInfo.javaOuterClassname;

                                    if (!outerClassName) {
                                        const baseName = res.path.split('/').pop()?.replace('.proto', '') || '';
                                        outerClassName = baseName.split('_').map(p => p.charAt(0).toUpperCase() + p.slice(1)).join('');
                                    }

                                    const classesToIndex: string[] = [];
                                    const fullOuterClassName = packageName ? `${packageName}.${outerClassName}` : outerClassName;
                                    classesToIndex.push(fullOuterClassName);

                                    if (res.protoInfo.javaMultipleFiles) {
                                        if (res.protoInfo.definitions) {
                                            res.protoInfo.definitions.forEach((def: string) => {
                                                const fullDefName = packageName ? `${packageName}.${def}` : def;
                                                classesToIndex.push(fullDefName);
                                            });
                                        }
                                    } else {
                                        if (res.protoInfo.definitions) {
                                            res.protoInfo.definitions.forEach((def: string) => {
                                                const fullDefName = `${fullOuterClassName}.${def}`;
                                                classesToIndex.push(fullDefName);
                                            });
                                        }
                                    }

                                    for (const fullClassName of classesToIndex) {
                                        insertResourceClass.run(resourceId, fullClassName);
                                        const simpleName = fullClassName.split('.').pop() || fullClassName;
                                        if (!checkClassExists.get(artifact.id, fullClassName)) {
                                            insertClass.run(artifact.id, fullClassName, simpleName);
                                        }
                                    }
                                }
                            }

                            // Index methods (opt-in via INDEX_METHODS env flag)
                            if (process.env.INDEX_METHODS === '1') {
                                const methodsTable = this.tableName('methods');
                                const insertMethod = db.prepare(`
                                    INSERT OR IGNORE INTO ${methodsTable} (artifact_id, class_name, method_name, descriptor)
                                    VALUES (?, ?, ?, ?)
                                `);
                                for (const cls of methodData) {
                                    for (const methodName of cls.methods) {
                                        insertMethod.run(artifact.id, cls.className, methodName, null);
                                    }
                                }
                            }

                            // Index call-graph edges (opt-in via INDEX_CALL_GRAPH=1).
                            // The parser already suppresses callEdges when the flag is off, so this
                            // block is a no-op in that case.
                            if (callEdgeData.length > 0) {
                                const callEdgesTable = this.tableName('call_edges');
                                const insertCallEdge = db.prepare(`
                                    INSERT INTO ${callEdgesTable}
                                        (caller_class, caller_method, caller_descriptor,
                                         callee_class, callee_method, callee_descriptor,
                                         invoke_kind, artifact_id, resolved)
                                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                                `);
                                for (const edge of callEdgeData) {
                                    insertCallEdge.run(
                                        edge.callerClass,
                                        edge.callerMethod,
                                        edge.callerDescriptor ?? null,
                                        edge.calleeClass,
                                        edge.calleeMethod,
                                        edge.calleeDescriptor ?? null,
                                        edge.invokeKind,
                                        artifact.id,
                                        edge.resolved ? 1 : 0,
                                    );
                                }
                            }

                            db.prepare('UPDATE artifacts SET is_indexed = 1 WHERE id = ?').run(artifact.id);
                        });
                    } catch (e) {
                        console.error(`Failed to insert classes for ${artifact.groupId}:${artifact.artifactId}`, e);
                    }
                    resolve();
                });

                zipfile.on('error', (err) => {
                    // Keep it pending for the same reason as the open failure above.
                    console.error(`⚠️ Zip error for ${artifact.groupId}:${artifact.artifactId}:${artifact.version} (${err instanceof Error ? err.message : String(err)}); leaving it for the next pass.`);
                    resolve();
                });
                zipfile.readEntry();
            });
        });

        // Parse POM for dependencies (best-effort, errors logged not thrown).
        try {
            await this.indexArtifactPomDependencies(artifact, db);
        } catch (e) {
            console.error(`Failed to parse POM for ${artifact.groupId}:${artifact.artifactId}:${artifact.version}: ${e instanceof Error ? e.message : e}`);
        }
    }

    /**
     * Parses the on-disk POM (if present) for the given artifact and stores its
     * `<dependencies>` entries in the `dependencies` table. Best-effort: any
     * error is logged and swallowed so indexing of the artifact's JAR is not
     * affected.
     */
    private async indexArtifactPomDependencies(artifact: Artifact, db: DB): Promise<void> {
        const pomPath = artifact.layout === 'gradle'
            ? path.join(path.dirname(artifact.abspath), `${artifact.artifactId}-${artifact.version}.pom`)
            : path.join(artifact.abspath, `${artifact.artifactId}-${artifact.version}.pom`);
        if (!fsSync.existsSync(pomPath)) {
            return;
        }
        const pomInfo = await PomParser.parse(pomPath);
        const depsTable = this.tableName('dependencies');
        db.transaction(() => {
            db.prepare(`DELETE FROM ${depsTable} WHERE artifact_id = ?`).run(artifact.id);
            if (pomInfo.dependencies.length === 0) {
                return;
            }
            const insertDep = db.prepare(`
                INSERT INTO ${depsTable} (artifact_id, dep_group_id, dep_artifact_id, dep_version, scope, optional)
                VALUES (?, ?, ?, ?, ?, ?)
            `);
            for (const dep of pomInfo.dependencies) {
                insertDep.run(artifact.id, dep.groupId, dep.artifactId, dep.version || null, dep.scope || null, dep.optional ? 1 : 0);
            }
        });
    }

    /** Per-file size cap for stored text resources (64 KB). */
    private static readonly MAX_RESOURCE_SIZE = 64 * 1024;
    private static readonly TEXT_RESOURCE_EXTS = ['.properties', '.xml', '.json', '.yaml', '.yml'];

    /** Returns true if a JAR entry should be indexed as a text resource. */
    public static isTextResource(fileName: string, uncompressedSize: number): boolean {
        if (uncompressedSize > Indexer.MAX_RESOURCE_SIZE) return false;
        if (fileName.startsWith('META-INF/services/')) return true;
        return Indexer.TEXT_RESOURCE_EXTS.some(ext => fileName.endsWith(ext));
    }

    /** Returns the resource type label for a JAR entry path. */
    public static resourceTypeFor(fileName: string): string {
        if (fileName.startsWith('META-INF/services/')) return 'services';
        const ext = path.extname(fileName).slice(1);
        return ext || 'text';
    }

    /**
     * Checks if a class package is included in the configuration patterns.
     *
     * @param className The fully qualified class name.
     * @param normalizedPatterns The list of normalized package patterns.
     */
    private isPackageIncluded(className: string, normalizedPatterns: string[]): boolean {
        if (!normalizedPatterns || normalizedPatterns.length === 0) return true;

        for (const pattern of normalizedPatterns) {
            // Match exact package or subpackage
            if (className === pattern || className.startsWith(pattern + '.')) {
                return true;
            }
        }

        return false;
    }

    /**
     * Decides whether a class should be indexed under the current filter config.
     *
     * Precedence (per requirements-index-filtering.md Req 1 AC3):
     *   1. Force-include (`INCLUDED_PACKAGES` entry ending in `!`) → index.
     *   2. Exclude (`EXCLUDED_PACKAGES`) → skip.
     *   3. Include (`INCLUDED_PACKAGES`) → index.
     *   4. Otherwise → skip.
     *
     * Returns true when the class should be indexed.
     */
    private shouldIndexClass(className: string, config: Config): boolean {
        // 1. Force-include always wins. (Empty force-list means no force-includes;
        //    unlike `includedPackages`, empty here does NOT mean "match all".)
        if (config.forceIncludedPackages.length > 0 && this.isPackageIncluded(className, config.forceIncludedPackages)) {
            return true;
        }
        // 2. Exclude takes precedence over plain include.
        if (config.normalizedExcludedPackages.length > 0 && this.isPackageIncluded(className, config.normalizedExcludedPackages)) {
            return false;
        }
        // 3. Plain include (empty means "include all" — current default behavior).
        return this.isPackageIncluded(className, config.normalizedIncludedPackages);
    }

    /**
     * Searches for artifacts by group ID or artifact ID.
     *
     * A `groupId:artifactId[:version]` query matches those columns exactly;
     * anything else is a substring match on groupId or artifactId.
     * Results are ordered by groupId:artifactId, newest version first, and
     * the limit is applied after sorting so it never drops the newest versions.
     */
    public search(query: string, limit: number = 100): Artifact[] {
        const db = DB.getInstance();
        try {
            const coord = query.split(':').map(p => p.trim());
            const isCoordinate = coord.length >= 2 && coord.length <= 3 && coord.every(p => p.length > 0);
            const rows = isCoordinate
                ? db.prepare(`
                    SELECT id, group_id, artifact_id, version, abspath, has_source, layout
                    FROM artifacts
                    WHERE group_id = ? AND artifact_id = ?${coord.length === 3 ? ' AND version = ?' : ''}
                `).all(...coord) as ArtifactRow[]
                : db.prepare(`
                    SELECT id, group_id, artifact_id, version, abspath, has_source, layout
                    FROM artifacts
                    WHERE group_id LIKE ? ESCAPE '\\'
                       OR artifact_id LIKE ? ESCAPE '\\'
                `).all(likeContains(query), likeContains(query)) as ArtifactRow[];
            return rows
                .map(row => this.mapArtifact(row))
                .sort(ArtifactResolver.compareForListing)
                .slice(0, limit);
        } catch (e) {
            console.error(`search failed (query=${JSON.stringify(query)})`, e);
            return [];
        }
    }

    /**
     * Explains why an exact `g:a:v` is not in the index when its Maven
     * directory exists on disk: the scanner needs a `.pom`, and artifacts
     * without a main JAR are pruned. Returns undefined when there is no such
     * directory (the version is not in the local Maven repository).
     */
    public async explainMissingVersion(groupId: string, artifactId: string, version: string): Promise<string | undefined> {
        const config = await Config.getInstance();
        if (!config.localRepository) return undefined;
        const dir = path.join(config.localRepository, ...groupId.split('.'), artifactId, version);
        let files: string[];
        try {
            files = fsSync.readdirSync(dir);
        } catch {
            return undefined;
        }
        if (!files.some(f => f.endsWith('.pom'))) {
            return `${dir} exists but has no .pom file, so it is not indexed (a failed download leaves only *.lastUpdated files).`;
        }
        const mainJar = resolveMainJar({ abspath: dir, artifactId, version, layout: 'maven' });
        if (!fsSync.existsSync(mainJar)) {
            return `${dir} exists but has no main JAR (${path.basename(mainJar)}), so it is not indexed.`;
        }
        return `${dir} exists on disk but is not indexed yet; refresh the index.`;
    }

    /**
     * Searches for classes matching the pattern.
     * Uses Full-Text Search (FTS) for efficient matching.
     *
     * Options:
     * - `exact`: exact match on class_name or simple_name.
     * - `regex`: treat the pattern as a regex (strip `regex:` prefix if present).
     * - `simpleNameOnly`: apply search to `simple_name` column only.
     * - `packageOnly`: apply search to class_name excluding the last segment
     *   (e.g. `com.example` matches `com.example.Foo`).
     * - `caseSensitive`: for exact and LIKE queries, don't use `LOWER()`.
     *   No-op for FTS (trigram tokenizer is case-insensitive by design).
     *
     * When no flags are given, auto-detection is preserved: `regex:` prefix →
     * regex; `*`/`?` in pattern → glob (LIKE); otherwise FTS.
     */
    public searchClass(
        classNamePattern: string,
        limit: number = 100,
        opts: { exact?: boolean; regex?: boolean; simpleNameOnly?: boolean; packageOnly?: boolean; caseSensitive?: boolean } = {}
    ): { className: string, artifacts: Artifact[] }[] {
        const db = DB.getInstance();

        const selectCols = CLASS_ROW_SELECT;

        try {
            let rows: ClassRow[] = [];

            const hasRegexPrefix = classNamePattern.startsWith('regex:');
            const hasGlobChars = classNamePattern.includes('*') || classNamePattern.includes('?');

            // Determine mode (precedence: --regex > --exact > --package-only > auto-detect)
            let mode: 'regex' | 'exact' | 'package-only' | 'glob' | 'fts';
            if (opts.regex) {
                mode = 'regex';
            } else if (opts.exact) {
                mode = 'exact';
            } else if (opts.packageOnly) {
                mode = 'package-only';
            } else if (hasRegexPrefix) {
                mode = 'regex';
            } else if (hasGlobChars) {
                mode = 'glob';
            } else {
                mode = 'fts';
            }

            if (mode === 'regex') {
                const regex = hasRegexPrefix ? classNamePattern.substring(6) : classNamePattern;
                const compiled = compileUserRegex(regex);
                if (opts.simpleNameOnly) {
                    rows = db.prepare(`${selectCols} WHERE c.simple_name REGEXP ? LIMIT ?`)
                        .all(compiled.source, limit) as ClassRow[];
                } else if (opts.packageOnly) {
                    rows = db.prepare(`${selectCols} WHERE c.class_name REGEXP ? LIMIT ?`)
                        .all(compiled.source, limit) as ClassRow[];
                } else {
                    rows = db.prepare(`${selectCols} WHERE c.class_name REGEXP ? OR c.simple_name REGEXP ? LIMIT ?`)
                        .all(compiled.source, compiled.source, limit) as ClassRow[];
                }
            } else if (mode === 'exact') {
                if (opts.caseSensitive) {
                    if (opts.simpleNameOnly) {
                        rows = db.prepare(`${selectCols} WHERE c.simple_name = ? LIMIT ?`)
                            .all(classNamePattern, limit) as ClassRow[];
                    } else if (opts.packageOnly) {
                        rows = db.prepare(`${selectCols} WHERE c.class_name = ? LIMIT ?`)
                            .all(classNamePattern, limit) as ClassRow[];
                    } else {
                        rows = db.prepare(`${selectCols} WHERE c.class_name = ? OR c.simple_name = ? LIMIT ?`)
                            .all(classNamePattern, classNamePattern, limit) as ClassRow[];
                    }
                } else {
                    const lower = classNamePattern.toLowerCase();
                    if (opts.simpleNameOnly) {
                        rows = db.prepare(`${selectCols} WHERE LOWER(c.simple_name) = ? LIMIT ?`)
                            .all(lower, limit) as ClassRow[];
                    } else if (opts.packageOnly) {
                        rows = db.prepare(`${selectCols} WHERE LOWER(c.class_name) = ? LIMIT ?`)
                            .all(lower, limit) as ClassRow[];
                    } else {
                        rows = db.prepare(`${selectCols} WHERE LOWER(c.class_name) = ? OR LOWER(c.simple_name) = ? LIMIT ?`)
                            .all(lower, lower, limit) as ClassRow[];
                    }
                }
            } else if (mode === 'package-only') {
                // LIKE prefix.% on class_name (e.g. "com.example" -> "com.example.%")
                const likePattern = `${escapeLike(classNamePattern)}.%`;
                if (opts.caseSensitive) {
                    rows = db.prepare(`${selectCols} WHERE c.class_name LIKE ? ESCAPE '\\' LIMIT ?`)
                        .all(likePattern, limit) as ClassRow[];
                } else {
                    rows = db.prepare(`${selectCols} WHERE LOWER(c.class_name) LIKE LOWER(?) ESCAPE '\\' LIMIT ?`)
                        .all(likePattern, limit) as ClassRow[];
                }
            } else if (mode === 'glob') {
                // Glob-style search (auto-detect: pattern has * or ?)
                // Convert glob wildcards to SQL wildcards, escaping literal % and _ first.
                const likePattern = escapeLike(classNamePattern).replace(/\*/g, '%').replace(/\?/g, '_');
                if (opts.simpleNameOnly) {
                    rows = db.prepare(`${selectCols} WHERE c.simple_name LIKE ? ESCAPE '\\' LIMIT ?`)
                        .all(likePattern, limit) as ClassRow[];
                } else {
                    rows = db.prepare(`${selectCols} WHERE c.class_name LIKE ? ESCAPE '\\' OR c.simple_name LIKE ? ESCAPE '\\' LIMIT ?`)
                        .all(likePattern, likePattern, limit) as ClassRow[];
                }
            } else {
                // FTS mode (default)
                const ftsQuery = buildFtsQuery(classNamePattern);
                if (opts.simpleNameOnly) {
                    rows = db.prepare(`${selectCols} WHERE c.simple_name MATCH ? ORDER BY rank LIMIT ?`)
                        .all(ftsQuery, limit) as ClassRow[];
                } else {
                    rows = db.prepare(`${selectCols} WHERE c.classes_fts MATCH ? ORDER BY rank LIMIT ?`)
                        .all(ftsQuery, limit) as ClassRow[];
                }
            }

            return this.groupByArtifact(rows);

        } catch (e) {
            console.error(`searchClass failed (pattern=${JSON.stringify(classNamePattern)})`, e);
            return [];
        }
    }

    /**
     * The class named exactly `className`, with the artifacts that hold it, or
     * undefined. It answers what `searchClass` answers once filtered to that
     * name, artifacts in the same order, without ranking a full-text match: the
     * trigram index narrows the rows to the classes whose simple name contains
     * the last segment of the name, and only the rows of the name itself are kept.
     */
    public findClass(className: string): { className: string, artifacts: Artifact[] } | undefined {
        const db = DB.getInstance();
        const simpleName = className.slice(className.lastIndexOf('.') + 1);
        try {
            // A trigram phrase needs three characters; a shorter simple name is
            // matched by comparing every name.
            const rows = [...simpleName].length >= 3
                ? db.prepare(`${CLASS_ROW_SELECT} WHERE c.classes_fts MATCH ? AND c.class_name = ? ORDER BY c.rowid`)
                    .all(`simple_name : ${quoteFtsPhrase(simpleName)}`, className)
                : db.prepare(`${CLASS_ROW_SELECT} WHERE c.class_name = ? ORDER BY c.rowid`)
                    .all(className);
            return this.groupByArtifact(rows as ClassRow[])[0];
        } catch (e) {
            console.error(`findClass failed (name=${JSON.stringify(className)})`, e);
            return undefined;
        }
    }

    /**
     * The indexed classes `className` may be nested in, longest name first, each
     * with the binary name of the nested class: `com.pkg.Outer$Inner` for
     * `com.pkg.Outer.Inner`. The index holds top-level classes only, so a nested
     * class is read from the artifact of the class that declares it. Every
     * prefix of the name is looked up in one pass.
     */
    public findEnclosingClasses(className: string): { className: string, artifacts: Artifact[], resolvedName: string }[] {
        const parts = className.split('.');
        const prefixes: string[] = [];
        for (let i = parts.length - 1; i > 0; i--) {
            prefixes.push(parts.slice(0, i).join('.'));
        }
        if (prefixes.length === 0) return [];

        const db = DB.getInstance();
        try {
            const placeholders = prefixes.map(() => '?').join(', ');
            const rows = db.prepare(`${CLASS_ROW_SELECT} WHERE c.class_name IN (${placeholders}) ORDER BY c.rowid`)
                .all(...prefixes) as ClassRow[];
            const byName = new Map(this.groupByArtifact(rows).map(m => [m.className, m.artifacts]));
            const found: { className: string, artifacts: Artifact[], resolvedName: string }[] = [];
            for (const prefix of prefixes) {
                const artifacts = byName.get(prefix);
                if (!artifacts) continue;
                const nested = className.slice(prefix.length + 1).split('.').join('$');
                found.push({ className: prefix, artifacts, resolvedName: `${prefix}$${nested}` });
            }
            return found;
        } catch (e) {
            console.error(`findEnclosingClasses failed (name=${JSON.stringify(className)})`, e);
            return [];
        }
    }

    /**
     * Searches for implementations/subclasses of a specific class/interface.
     */
    public searchImplementations(className: string, limit: number = 100): { className: string, artifacts: Artifact[] }[] {
        const db = DB.getInstance();
        try {
            // Recursive search for all implementations/subclasses.
            // depth cap (20) prevents runaway recursion on cyclic hierarchies.
            const rows = db.prepare(`
                WITH RECURSIVE hierarchy(class_name, artifact_id, depth) AS (
                    SELECT class_name, artifact_id, 0
                    FROM inheritance
                    WHERE parent_class_name = ?
                    UNION
                    SELECT i.class_name, i.artifact_id, h.depth + 1
                    FROM inheritance i
                             JOIN hierarchy h ON i.parent_class_name = h.class_name
                    WHERE h.depth < 20
                )
                SELECT DISTINCT h.class_name, a.id, a.group_id, a.artifact_id, a.version, a.abspath, a.has_source, a.layout
                FROM hierarchy h
                         JOIN artifacts a ON h.artifact_id = a.id LIMIT ?
            `).all(className, limit) as ClassRow[];

            return this.groupByArtifact(rows);

        } catch (e) {
            console.error(`searchImplementations failed (className=${JSON.stringify(className)})`, e);
            return [];
        }
    }

    /**
     * Returns true when the `call_edges` table exists and has at least one row.
     * Used by `callers`/`callees`/`impact`/`trace` to report
     * `_meta.callGraphAvailable` (Module 4 Req 2/3, Module 2 Req 2).
     */
    public isCallGraphAvailable(): boolean {
        const db = DB.getInstance();
        try {
            const row = db.prepare('SELECT EXISTS(SELECT 1 FROM call_edges LIMIT 1) as e').get() as { e: number };
            return Boolean(row.e);
        } catch {
            // Table missing — old index without migration v9.
            return false;
        }
    }

    /**
     * Lists callers of `className[.methodName]` — edges whose callee matches.
     *
     * Per Module 4 Req 2:
     * - When `methodName` is omitted, returns edges for all methods of the class.
     * - Results are deduplicated by (caller_class, caller_method, caller_descriptor,
     *   invoke_kind, resolved) with a `sites` count.
     * - Each result includes the artifacts where the caller class is defined.
     * - Capped at `limit` (default 50, max 500).
     */
    public searchCallers(
        className: string,
        methodName: string | undefined,
        limit: number = 50,
    ): CallEdgeResult[] {
        const cappedLimit = Math.max(1, Math.min(500, limit));
        const db = DB.getInstance();
        try {
            const whereClause = methodName
                ? 'WHERE ce.callee_class = ? AND ce.callee_method = ?'
                : 'WHERE ce.callee_class = ?';
            const params = methodName ? [className, methodName, cappedLimit] : [className, cappedLimit];
            const rows = db.prepare(`
                SELECT
                    e.caller_class       AS class_name,
                    e.caller_method      AS method_name,
                    e.caller_descriptor  AS method_descriptor,
                    e.invoke_kind        AS invoke_kind,
                    e.resolved           AS resolved,
                    e.sites              AS sites,
                    a.id, a.group_id, a.artifact_id, a.version, a.abspath, a.has_source, a.layout
                FROM (
                    SELECT ce.caller_class, ce.caller_method, ce.caller_descriptor,
                           ce.invoke_kind, ce.resolved, COUNT(*) AS sites
                    FROM call_edges ce
                    ${whereClause}
                    GROUP BY ce.caller_class, ce.caller_method, ce.caller_descriptor,
                             ce.invoke_kind, ce.resolved
                    ORDER BY sites DESC
                    LIMIT ?
                ) e
                LEFT JOIN classes_fts cf ON cf.class_name = e.caller_class
                LEFT JOIN artifacts a ON cf.artifact_id = a.id
            `).all(...params) as (EdgeGroupRow & ArtifactRow)[];

            return this.groupCallEdgeResults(rows);
        } catch (e) {
            console.error(`searchCallers failed (className=${JSON.stringify(className)}, methodName=${JSON.stringify(methodName)})`, e);
            return [];
        }
    }

    /**
     * Lists callees of `className[.methodName]` — edges whose caller matches.
     *
     * Same dedup / artifact / limit semantics as `searchCallers`, but the
     * artifact is resolved via the callee class (where the callee is defined).
     */
    public searchCallees(
        className: string,
        methodName: string | undefined,
        limit: number = 50,
    ): CallEdgeResult[] {
        const cappedLimit = Math.max(1, Math.min(500, limit));
        const db = DB.getInstance();
        try {
            const whereClause = methodName
                ? 'WHERE ce.caller_class = ? AND ce.caller_method = ?'
                : 'WHERE ce.caller_class = ?';
            const params = methodName ? [className, methodName, cappedLimit] : [className, cappedLimit];
            const rows = db.prepare(`
                SELECT
                    e.callee_class       AS class_name,
                    e.callee_method      AS method_name,
                    e.callee_descriptor  AS method_descriptor,
                    e.invoke_kind        AS invoke_kind,
                    e.resolved           AS resolved,
                    e.sites              AS sites,
                    a.id, a.group_id, a.artifact_id, a.version, a.abspath, a.has_source, a.layout
                FROM (
                    SELECT ce.callee_class, ce.callee_method, ce.callee_descriptor,
                           ce.invoke_kind, ce.resolved, COUNT(*) AS sites
                    FROM call_edges ce
                    ${whereClause}
                    GROUP BY ce.callee_class, ce.callee_method, ce.callee_descriptor,
                             ce.invoke_kind, ce.resolved
                    ORDER BY sites DESC
                    LIMIT ?
                ) e
                LEFT JOIN classes_fts cf ON cf.class_name = e.callee_class
                LEFT JOIN artifacts a ON cf.artifact_id = a.id
            `).all(...params) as (EdgeGroupRow & ArtifactRow)[];

            return this.groupCallEdgeResults(rows);
        } catch (e) {
            console.error(`searchCallees failed (className=${JSON.stringify(className)}, methodName=${JSON.stringify(methodName)})`, e);
            return [];
        }
    }

    /** Groups denormalized call-edge rows into CallEdgeResult entries. */
    private groupCallEdgeResults(rows: (EdgeGroupRow & ArtifactRow)[]): CallEdgeResult[] {
        const map = new Map<string, CallEdgeResult>();
        for (const row of rows) {
            const key = `${row.class_name}\u0000${row.method_name}\u0000${row.method_descriptor ?? ''}\u0000${row.invoke_kind}\u0000${row.resolved}`;
            let entry = map.get(key);
            if (!entry) {
                entry = {
                    className: row.class_name,
                    methodName: row.method_name,
                    methodDescriptor: row.method_descriptor ?? undefined,
                    invokeKind: row.invoke_kind as InvokeKind,
                    resolved: Boolean(row.resolved),
                    sites: row.sites,
                    artifacts: [],
                };
                map.set(key, entry);
            }
            if (row.id != null) {
                const art = this.mapArtifact(row);
                if (!entry.artifacts.some(a => a.id === art.id)) {
                    entry.artifacts.push(art);
                }
            }
        }
        return Array.from(map.values());
    }

    /**
     * Computes the transitive fan-out of callers for `className[.methodName]`
     * via iterative BFS (Module 4 Req 3).
     *
     * - Traversal goes UP the call graph (who calls the target, who calls them, ...).
     * - Depth is capped at `maxDepth` (default 3, max 5).
     * - Total nodes are capped at `maxNodes` (default 200, max 1000); overflow
     *   is counted in `truncated`.
     * - Cycles are detected via a global `visited` set; a node re-encountered
     *   is marked `cycle: true` (reported once, not re-enqueued).
     * - When the call graph is off at index time, returns an empty
     *   result with `callGraphAvailable: false`.
     * - When `methodName` is omitted, traversal is class-level (nodes are
     *   classes); otherwise method-level (nodes are Class.method pairs).
     */
    public impact(
        className: string,
        methodName: string | undefined,
        opts: { depth?: number; maxNodes?: number } = {},
    ): ImpactResult {
        const maxDepth = Math.max(1, Math.min(5, opts.depth ?? 3));
        const maxNodes = Math.max(1, Math.min(1000, opts.maxNodes ?? 200));

        if (!this.isCallGraphAvailable()) {
            return { nodes: [], truncated: 0, callGraphAvailable: false, maxDepth, maxNodes };
        }

        const methodLevel = methodName !== undefined;
        const targetKey = methodLevel ? `${className}.${methodName}` : className;

        // visited includes the target root (not returned in results).
        const visited = new Map<string, ImpactNode>();
        visited.set(targetKey, {
            className, methodName, depth: 0, path: [targetKey], cycle: false,
        });

        const queue: Array<{ className: string; methodName: string | undefined; depth: number; path: string[] }> = [
            { className, methodName, depth: 0, path: [targetKey] },
        ];
        let truncated = 0;

        while (queue.length > 0) {
            const current = queue.shift()!;
            if (current.depth >= maxDepth) continue;

            const callers = this.fetchDirectCallers(current.className, current.methodName, methodLevel);
            for (const caller of callers) {
                const callerKey = caller.methodName !== undefined
                    ? `${caller.className}.${caller.methodName}`
                    : caller.className;

                const existing = visited.get(callerKey);
                if (existing) {
                    // Re-encountered — mark as cycle (diamond or true cycle).
                    existing.cycle = true;
                    continue;
                }

                // -1 because the target root is in `visited` but not in results.
                if (visited.size - 1 >= maxNodes) {
                    truncated++;
                    continue;
                }

                const newPath = [...current.path, callerKey];
                const node: ImpactNode = {
                    className: caller.className,
                    methodName: caller.methodName,
                    depth: current.depth + 1,
                    path: newPath,
                    cycle: false,
                };
                visited.set(callerKey, node);
                queue.push({
                    className: caller.className,
                    methodName: caller.methodName,
                    depth: current.depth + 1,
                    path: newPath,
                });
            }
        }

        const nodes = Array.from(visited.values()).filter(n => n.depth > 0);
        return { nodes, truncated, callGraphAvailable: true, maxDepth, maxNodes };
    }

    /**
     * Fetches direct caller nodes for the impact BFS.
     * When `methodLevel` is true, returns (class, method) pairs; otherwise
     * just distinct caller classes.
     */
    private fetchDirectCallers(
        className: string,
        methodName: string | undefined,
        methodLevel: boolean,
    ): { className: string; methodName: string | undefined }[] {
        const db = DB.getInstance();
        try {
            let rows: any[];
            if (methodLevel && methodName) {
                rows = db.prepare(`
                    SELECT DISTINCT caller_class, caller_method
                    FROM call_edges
                    WHERE callee_class = ? AND callee_method = ?
                `).all(className, methodName);
            } else {
                rows = db.prepare(`
                    SELECT DISTINCT caller_class
                    FROM call_edges
                    WHERE callee_class = ?
                `).all(className);
            }
            return rows.map((r: any) => ({
                className: r.caller_class as string,
                methodName: methodLevel ? (r.caller_method as string | undefined) : undefined,
            }));
        } catch {
            return [];
        }
    }

    /**
     * Searches for methods by name across indexed artifacts.
     *
     * Options:
     * - `exact`: exact (case-insensitive) match on method_name.
     * - `caseSensitive`: for exact mode, don't use LOWER().
     * - `limit`: cap on raw rows (default 100).
     *
     * Default mode is a substring LIKE match on method_name.
     */
    public searchMethods(
        name: string,
        opts: { exact?: boolean; caseSensitive?: boolean; limit?: number } = {}
    ): { methodName: string; className: string; artifacts: Artifact[] }[] {
        const db = DB.getInstance();
        const limit = opts.limit ?? 100;
        try {
            const selectCols = `
                SELECT m.method_name, m.class_name,
                       a.id, a.group_id, a.artifact_id, a.version, a.abspath, a.has_source, a.layout
                FROM methods m JOIN artifacts a ON m.artifact_id = a.id
            `;
            let rows: MethodRow[];
            if (opts.exact) {
                if (opts.caseSensitive) {
                    rows = db.prepare(`${selectCols} WHERE m.method_name = ? LIMIT ?`)
                        .all(name, limit) as MethodRow[];
                } else {
                    const lower = name.toLowerCase();
                    rows = db.prepare(`${selectCols} WHERE LOWER(m.method_name) = ? LIMIT ?`)
                        .all(lower, limit) as MethodRow[];
                }
            } else {
                const like = likeContains(name);
                rows = db.prepare(`${selectCols} WHERE m.method_name LIKE ? ESCAPE '\\' LIMIT ?`)
                    .all(like, limit) as MethodRow[];
            }
            return this.groupByMethod(rows);
        } catch (e) {
            console.error(`searchMethods failed (name=${JSON.stringify(name)})`, e);
            return [];
        }
    }

    /**
     * Retrieves an artifact by its database ID.
     */
    public getArtifactById(id: number): Artifact | undefined {
        const db = DB.getInstance();
        const row = db.prepare(`
            SELECT id, group_id, artifact_id, version, abspath, has_source, layout
            FROM artifacts
            WHERE id = ?
        `).get(id) as ArtifactRow | undefined;

        return row ? this.mapArtifact(row) : undefined;
    }

    /**
     * Retrieves an artifact by its Maven coordinate.
     */
    public getArtifactByCoordinate(groupId: string, artifactId: string, version: string): Artifact | undefined {
        const db = DB.getInstance();
        const row = db.prepare(`
            SELECT id, group_id, artifact_id, version, abspath, has_source, layout
            FROM artifacts
            WHERE group_id = ?
              AND artifact_id = ?
              AND version = ?
        `).get(groupId, artifactId, version) as ArtifactRow | undefined;

        return row ? this.mapArtifact(row) : undefined;
    }

  /**
   * Searches for resources matching the pattern.
   */
  public searchResources(pattern: string, limit: number = 100): { path: string, artifact: Artifact }[] {
      const db = DB.getInstance();
      try {
          const like = likeContains(pattern);
          const rows = db.prepare(`
              SELECT r.path, a.id, a.group_id, a.artifact_id, a.version, a.abspath, a.has_source, a.layout
              FROM resources r
              JOIN artifacts a ON r.artifact_id = a.id
              WHERE r.path LIKE ? ESCAPE '\\'
              LIMIT ?
          `).all(like, limit) as ResourceRow[];

          return rows.map(row => ({
              path: row.path,
              artifact: this.mapArtifact(row)
          }));
      } catch (e) {
          console.error(`searchResources failed (pattern=${JSON.stringify(pattern)})`, e);
          return [];
      }
  }

  /**
   * Retrieves resources associated with a given class name.
   */
  public getResourcesForClass(className: string): { path: string, content: string, type: string }[] {
      const db = DB.getInstance();
      try {
          const rows = db.prepare(`
              SELECT r.path, r.content, r.type
              FROM resource_classes rc
              JOIN resources r ON rc.resource_id = r.id
              WHERE rc.class_name = ?
          `).all(className) as { path: string, content: string, type: string }[];

          // Deduplicate by content to avoid returning the same proto from many artifact versions
          const seen = new Set<string>();
          return rows.filter(row => {
              if (seen.has(row.content)) return false;
              seen.add(row.content);
              return true;
          });
      } catch (e) {
          console.error("Get resources for class failed", e);
          return [];
      }
  }

  public getResourcesForClassInArtifact(className: string, artifactId: number): { path: string, content: string, type: string }[] {
      const db = DB.getInstance();
      try {
          const rows = db.prepare(`
              SELECT r.path, r.content, r.type
              FROM resource_classes rc
              JOIN resources r ON rc.resource_id = r.id
              WHERE rc.class_name = ? AND r.artifact_id = ?
          `).all(className, artifactId) as { path: string, content: string, type: string }[];
          return rows;
      } catch (e) {
          console.error("Get resources for class in artifact failed", e);
          return [];
      }
  }

  /**
   * Returns detailed info for one or more artifacts matching a coordinate.
   * If `version` is omitted, returns info for every known version of the
   * given groupId:artifactId.
   */
  public getArtifactInfo(groupId: string, artifactId: string, version?: string): ArtifactInfo[] {
      const db = DB.getInstance();
      try {
          const sql = version
              ? `SELECT id, group_id, artifact_id, version, abspath, has_source, layout FROM artifacts WHERE group_id=? AND artifact_id=? AND version=?`
              : `SELECT id, group_id, artifact_id, version, abspath, has_source, layout FROM artifacts WHERE group_id=? AND artifact_id=?`;
          const rows = version
              ? (db.prepare(sql).all(groupId, artifactId, version) as ArtifactRow[])
              : (db.prepare(sql).all(groupId, artifactId) as ArtifactRow[]);

          return rows.map(row => {
              const artifact = this.mapArtifact(row);
              const classCount = (db.prepare('SELECT COUNT(*) as n FROM classes_fts WHERE artifact_id=?').get(artifact.id) as { n: number }).n;
              const resourceCount = (db.prepare('SELECT COUNT(*) as n FROM resources WHERE artifact_id=?').get(artifact.id) as { n: number }).n;
              const mainJarExists = fsSync.existsSync(resolveMainJar(artifact));
              return { artifact, classCount, resourceCount, mainJarExists };
          });
      } catch (e) {
          console.error(`getArtifactInfo failed (groupId=${JSON.stringify(groupId)}, artifactId=${JSON.stringify(artifactId)}, version=${JSON.stringify(version)})`, e);
          return [];
      }
  }

  /**
   * Returns aggregate statistics about the index.
   */
  public getStats(opts: { includeTableSizes?: boolean } = {}): IndexStats {
      const db = DB.getInstance();
      const meta = db.prepare("SELECT value FROM meta WHERE key='last_indexed_at'").get() as { value: string } | undefined;
      const skipMeta = db.prepare("SELECT value FROM meta WHERE key='last_skipped_by_excludes'").get() as { value: string } | undefined;
      const artifactCount = (db.prepare('SELECT COUNT(*) as n FROM artifacts').get() as { n: number }).n;
      const classCount = (db.prepare('SELECT COUNT(*) as n FROM classes_fts').get() as { n: number }).n;
      const resourceCount = (db.prepare('SELECT COUNT(*) as n FROM resources').get() as { n: number }).n;
      const dbPath = db.currentPath;
      let dbSizeBytes = 0;
      try {
          dbSizeBytes = fsSync.statSync(dbPath).size;
      } catch (e) {
          // ignore stat errors (e.g. file removed)
      }
      // Free pages say whether a delete or a refresh left space in the file that
      // only VACUUM can return. The breakdown says which table to turn off: call
      // edges are most of an index built with the call graph on.
      let freePageBytes = 0;
      let largestTables: { name: string; bytes: number }[] = [];
      try {
          freePageBytes = readDbSpace(db).freeBytes;
          if (opts.includeTableSizes) {
              // dbstat walks every page, so its cost grows with the file: tens
              // of seconds on a multi-GB index, and it blocks this connection.
              // Only run it when the caller asks (stats --tables).
              largestTables = db.prepare(
                  'SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY bytes DESC LIMIT 5'
              ).all() as { name: string; bytes: number }[];
          }
      } catch (e) {
          // dbstat is optional in a SQLite build; the rest of the stats still stand.
      }
      return {
          lastIndexedAt: meta?.value ?? null,
          artifactCount,
          classCount,
          resourceCount,
          dbPath,
          dbSizeBytes,
          freePageBytes,
          largestTables,
          skippedByExcludes: skipMeta ? Number(skipMeta.value) : 0,
      };
  }

  /**
   * Lists indexed class names that would be excluded under the given patterns.
   * Used by `doctor --check-filters` to preview the effect of a filter change.
   */
  public listClassesMatchingExcludes(normalizedExcludes: string[]): string[] {
      if (!normalizedExcludes || normalizedExcludes.length === 0) return [];
      const db = DB.getInstance();
      const rows = db.prepare('SELECT DISTINCT class_name FROM classes_fts').all() as { class_name: string }[];
      const matches: string[] = [];
      for (const row of rows) {
          for (const pattern of normalizedExcludes) {
              if (row.class_name === pattern || row.class_name.startsWith(pattern + '.')) {
                  matches.push(row.class_name);
                  break;
              }
          }
      }
      return matches;
  }

  /**
   * Deletes already-indexed rows that match the given exclude patterns.
   * Called at the start of `refresh()` so a filter change is honored without a
   * full re-scan. Prunes from `classes_fts`, `methods`, `inheritance`, and
   * `resource_classes` (rows whose class matches an exclude).
   */
  public pruneExcludedClasses(normalizedExcludes: string[]): number {
      if (!normalizedExcludes || normalizedExcludes.length === 0) return 0;
      const matches = this.listClassesMatchingExcludes(normalizedExcludes);
      if (matches.length === 0) return 0;
      const db = DB.getInstance();
      const placeholders = matches.map(() => '?').join(',');
      let pruned = 0;
      db.transaction(() => {
          const ftsRes = db.prepare(`DELETE FROM classes_fts WHERE class_name IN (${placeholders})`).run(...matches);
          pruned += ftsRes.changes;
          db.prepare(`DELETE FROM methods WHERE class_name IN (${placeholders})`).run(...matches);
          db.prepare(`DELETE FROM inheritance WHERE class_name IN (${placeholders})`).run(...matches);
          db.prepare(`DELETE FROM resource_classes WHERE class_name IN (${placeholders})`).run(...matches);
          db.prepare(`DELETE FROM call_edges WHERE caller_class IN (${placeholders})`).run(...matches);
          db.prepare(`DELETE FROM call_edges WHERE callee_class IN (${placeholders})`).run(...matches);
      });
      return pruned;
  }

  /**
   * Lists every distinct class name indexed for the given artifact coordinate.
   */
  public listClasses(groupId: string, artifactId: string, version: string): string[] {
      const db = DB.getInstance();
      try {
          const rows = db.prepare(`
              SELECT DISTINCT class_name FROM classes_fts
              WHERE artifact_id = (SELECT id FROM artifacts WHERE group_id=? AND artifact_id=? AND version=?)
          `).all(groupId, artifactId, version) as { class_name: string }[];
          return rows.map(r => r.class_name);
      } catch (e) {
          console.error(`listClasses failed (groupId=${JSON.stringify(groupId)}, artifactId=${JSON.stringify(artifactId)}, version=${JSON.stringify(version)})`, e);
          return [];
      }
  }

  /**
   * Retrieves a single indexed resource (path/content/type) by artifact coordinate
   * and in-JAR path. Returns null when not found or when the content exceeds the
   * 64KB safety cap.
   */
  public getResource(groupId: string, artifactId: string, version: string, resourcePath: string): { path: string, content: string, type: string } | null {
      const db = DB.getInstance();
      try {
          const row = db.prepare(`
              SELECT r.path, r.content, r.type
              FROM resources r
              JOIN artifacts a ON r.artifact_id = a.id
              WHERE a.group_id=? AND a.artifact_id=? AND a.version=? AND r.path=?
          `).get(groupId, artifactId, version, resourcePath) as { path: string, content: string, type: string } | undefined;
          if (!row) return null;
          // 64KB safety cap (defense-in-depth even though indexing already caps it)
          if (row.content && Buffer.byteLength(row.content, 'utf-8') > Indexer.MAX_RESOURCE_SIZE) {
              return null;
          }
          return { path: row.path, content: row.content, type: row.type };
      } catch (e) {
          console.error(`getResource failed (groupId=${JSON.stringify(groupId)}, artifactId=${JSON.stringify(artifactId)}, version=${JSON.stringify(version)}, resourcePath=${JSON.stringify(resourcePath)})`, e);
          return null;
      }
  }

  /**
   * Returns the parsed `<dependencies>` of the given artifact coordinate.
   * `scope` defaults to 'compile' and `version` defaults to '' when the POM
   * did not specify them. Errors return an empty array.
   */
  public getDependencies(groupId: string, artifactId: string, version: string): { groupId: string; artifactId: string; version: string; scope: string; optional: boolean }[] {
      const db = DB.getInstance();
      try {
          const rows = db.prepare(`
              SELECT d.dep_group_id, d.dep_artifact_id, d.dep_version, d.scope, d.optional
              FROM dependencies d
              JOIN artifacts a ON d.artifact_id = a.id
              WHERE a.group_id = ? AND a.artifact_id = ? AND a.version = ?
              ORDER BY d.dep_group_id, d.dep_artifact_id
          `).all(groupId, artifactId, version) as any[];
          return rows.map(r => ({
              groupId: r.dep_group_id,
              artifactId: r.dep_artifact_id,
              version: r.dep_version || '',
              scope: r.scope || 'compile',
              optional: Boolean(r.optional),
          }));
      } catch (e) {
          console.error(`getDependencies failed (groupId=${JSON.stringify(groupId)}, artifactId=${JSON.stringify(artifactId)}, version=${JSON.stringify(version)})`, e);
          return [];
      }
  }

  /**
   * Returns artifacts that declare a dependency on the given coordinate
   * (version is optional — dependents are matched by groupId:artifactId only).
   */
  public findDependents(groupId: string, artifactId: string): { groupId: string; artifactId: string; version: string; scope: string }[] {
      const db = DB.getInstance();
      try {
          const rows = db.prepare(`
              SELECT DISTINCT a.group_id, a.artifact_id, a.version, d.scope
              FROM artifacts a
              JOIN dependencies d ON d.artifact_id = a.id
              WHERE d.dep_group_id = ? AND d.dep_artifact_id = ?
              ORDER BY a.group_id, a.artifact_id, a.version
          `).all(groupId, artifactId) as any[];
          return rows.map(r => ({
              groupId: r.group_id,
              artifactId: r.artifact_id,
              version: r.version,
              scope: r.scope || 'compile',
          }));
      } catch (e) {
          console.error(`findDependents failed (groupId=${JSON.stringify(groupId)}, artifactId=${JSON.stringify(artifactId)})`, e);
          return [];
      }
  }

}

export interface ArtifactInfo {
    artifact: Artifact;
    classCount: number;
    resourceCount: number;
    mainJarExists: boolean;
}

export interface IndexStats {
    lastIndexedAt: string | null;
    artifactCount: number;
    classCount: number;
    resourceCount: number;
    dbPath: string;
    dbSizeBytes: number;
    /** Bytes on the freelist: deleted rows still occupying the file until VACUUM. */
    freePageBytes: number;
    /** Largest tables and indexes, largest first (empty unless requested, or when dbstat is unavailable). */
    largestTables: { name: string; bytes: number }[];
    skippedByExcludes: number;
}
