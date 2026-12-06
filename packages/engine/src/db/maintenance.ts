import fs from 'fs';
import path from 'path';
import type { DB } from './index.js';

/**
 * Housekeeping that runs after an index pass: reclaim the space a pass leaves
 * behind, and drop call edges nobody asked for.
 *
 * Both are best-effort. A pass must not fail because housekeeping did, and a
 * machine short of disk must not lose its index to a failed VACUUM.
 */

/** Free pages below this share of the file are not worth an exclusive VACUUM. */
const MIN_FREE_RATIO = 0.25;
/** Nor is a file with less free space than this. */
const MIN_FREE_BYTES = 128 * 1024 * 1024;
/** VACUUM writes a compacted copy before replacing the file; leave headroom. */
const VACUUM_SPACE_FACTOR = 1.1;
/**
 * Rows removed per transaction when purging call edges. A single DELETE of a
 * multi-gigabyte table grows the WAL by about as much as it removes, which is
 * the worst thing to do on a disk that is already short.
 */
const PURGE_BATCH = 100_000;

export interface DbSpace {
    /** Size of the file, free pages included. */
    totalBytes: number;
    /** Pages on the freelist: already deleted, still occupying the file. */
    freeBytes: number;
    /** Bytes actually holding rows and indexes. */
    liveBytes: number;
}

/** Reads the file's page accounting: SQLite only truncates it on VACUUM. */
export function readDbSpace(db: DB): DbSpace {
    const sqlite = db.getDb();
    const pageSize = sqlite.pragma('page_size', { simple: true }) as number;
    const pageCount = sqlite.pragma('page_count', { simple: true }) as number;
    const freePages = sqlite.pragma('freelist_count', { simple: true }) as number;
    const totalBytes = pageCount * pageSize;
    const freeBytes = freePages * pageSize;
    return { totalBytes, freeBytes, liveBytes: totalBytes - freeBytes };
}

/** Bytes this process may still write to the volume holding `file`. */
function availableBytes(file: string): number | null {
    try {
        const stats = fs.statfsSync(path.dirname(file));
        return stats.bavail * stats.bsize;
    } catch {
        return null;
    }
}

export interface CompactOptions {
    /** Share of the file that must be free pages before compacting. */
    minFreeRatio?: number;
    /** Free pages (bytes) below which compacting is not worth the lock. */
    minFreeBytes?: number;
}

/**
 * VACUUMs the index when most of the file is free pages and the volume has room
 * for the compacted copy.
 *
 * A pass always leaves free pages behind: deletes (including the ones a
 * re-index makes, and the call-edge purge) only move pages to the freelist, and
 * `refresh` literally drops the tables it rebuilt. SQLite returns them to the
 * filesystem only on VACUUM, so without this the file stays at its high-water
 * mark — for a `refresh` that is about twice the live size, forever.
 *
 * Returns true when the file was compacted. Never throws.
 */
export function vacuumIfWorthwhile(db: DB, dbPath: string, opts: CompactOptions = {}): boolean {
    const minRatio = opts.minFreeRatio ?? MIN_FREE_RATIO;
    const minFreeBytes = opts.minFreeBytes ?? MIN_FREE_BYTES;
    try {
        const space = readDbSpace(db);
        if (space.freeBytes < minFreeBytes) return false;
        if (space.totalBytes === 0 || space.freeBytes / space.totalBytes < minRatio) return false;

        const needed = Math.round(space.liveBytes * VACUUM_SPACE_FACTOR);
        const available = availableBytes(dbPath);
        if (available !== null && available < needed) {
            console.error(
                `Index has ${toMb(space.freeBytes)} MB of free pages, but compacting needs about ` +
                `${toMb(needed)} MB and only ${toMb(available)} MB is available; leaving the file as it is. ` +
                `Deleting ${dbPath} and letting it rebuild needs no temporary space.`,
            );
            return false;
        }

        const before = space.totalBytes;
        db.exec('VACUUM');
        // In WAL mode VACUUM writes the compacted image through the WAL, and the
        // file keeps its old length until a truncating checkpoint moves it back.
        // Without this the bytes are free but the file is still huge on disk.
        try {
            db.getDb().pragma('wal_checkpoint(TRUNCATE)');
        } catch (e) {
            // A reader holds the WAL; the next checkpoint or the last close truncates.
            console.error('Truncating the WAL after VACUUM was skipped', e);
        }
        console.error(`Compacted the index: ${toMb(before)} MB → ${toMb(readDbSpace(db).totalBytes)} MB.`);
        return true;
    } catch (e) {
        console.error('Compacting the index failed', e);
        return false;
    }
}

/**
 * Deletes every call edge, in bounded batches.
 *
 * Call edges are most of an index built with them (455 of 514 MB on a mixed
 * sample with method indexing on too), so a user who does not query them should
 * not pay for them.
 * Rows written by an earlier version — or while the flag was on — have to go
 * too, or turning the flag off would free nothing.
 *
 * Returns the number of rows removed. Caller catches: a purge failure must not
 * fail the pass.
 */
export function purgeCallEdges(db: DB): number {
    const sqlite = db.getDb();
    const remove = sqlite.prepare('DELETE FROM call_edges WHERE id IN (SELECT id FROM call_edges LIMIT ?)');
    let removed = 0;
    for (;;) {
        const changes = db.transaction(() => remove.run(PURGE_BATCH).changes);
        if (changes === 0) return removed;
        removed += changes;
    }
}

export interface MaintenanceOptions {
    /** True when the call graph is off, so stored edges are stale and unwanted. */
    purgeCallEdges: boolean;
    /** True when the pass rewrote every class row, as a full scan does. */
    optimizeFts: boolean;
    /**
     * False skips the VACUUM. It is synchronous, so a caller that serves
     * requests (the MCP server) turns it off to avoid freezing its handlers.
     */
    vacuum?: boolean;
}

/**
 * Merges the class index into a single segment.
 *
 * A pass rewrites every class row of every artifact it re-indexes, and FTS5
 * answers a delete by writing new segments rather than freeing the old ones.
 * Until the segments merge, `classes_fts_data` grows to several times its size —
 * and SQLite never gives back the pages a merge frees, so the file keeps the
 * peak. Optimizing right after a pass that rewrote everything keeps the peak,
 * and with it the file, at the size of the data.
 */
export function optimizeClassIndex(db: DB): void {
    db.exec("INSERT INTO classes_fts(classes_fts) VALUES('optimize')");
}

/** Runs the post-pass housekeeping described above. Never throws. */
export function maintainIndex(db: DB, dbPath: string, opts: MaintenanceOptions): void {
    try {
        if (opts.purgeCallEdges) {
            const removed = purgeCallEdges(db);
            if (removed > 0) {
                console.error(`Removed ${removed} call edge row(s): INDEX_CALL_GRAPH is not "1".`);
            }
        }
        if (opts.optimizeFts) {
            optimizeClassIndex(db);
        }
        if (opts.vacuum !== false) {
            vacuumIfWorthwhile(db, dbPath);
        }
    } catch (e) {
        console.error('Index maintenance failed', e);
    }
}

function toMb(bytes: number): number {
    return Math.round(bytes / (1024 * 1024));
}
