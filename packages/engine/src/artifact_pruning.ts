import type { DB } from './db/index.js';

/**
 * Deletes every row an artifact owns from the child tables: classes, inheritance,
 * resources and their resource_class links, methods, and call edges.
 *
 * A re-index must call this before inserting. Those inserts are plain INSERTs
 * (and `methods` dedups nothing while its descriptor is NULL, which SQLite's
 * UNIQUE treats as distinct), so a pass that re-indexes an artifact without
 * clearing it first — the 24h full scan, a directory mtime change — appends a
 * second copy of every row and the database grows without bound (#36).
 *
 * Runs inside the caller's transaction. The ids are interpolated rather than
 * bound: a full scan passes every artifact id at once, and they come from the
 * artifacts table, so no outside value reaches the SQL text.
 */
export function deleteArtifactRows(db: DB, artifactIds: number[]): void {
    if (artifactIds.length === 0) return;
    const ids = artifactIds.join(',');

    // `classes_fts` has no index on artifact_id, so each of these DELETEs scans
    // the whole class index. One statement covering the whole batch keeps that
    // to a single scan instead of one per artifact.
    db.exec(`
        DELETE FROM resource_classes WHERE resource_id IN (
            SELECT id FROM resources WHERE artifact_id IN (${ids})
        );
        DELETE FROM resources WHERE artifact_id IN (${ids});
        DELETE FROM classes_fts WHERE artifact_id IN (${ids});
        DELETE FROM inheritance WHERE artifact_id IN (${ids});
        DELETE FROM methods WHERE artifact_id IN (${ids});
        DELETE FROM call_edges WHERE artifact_id IN (${ids});
    `);
}

/** Remove missing-JAR artifacts and their metadata in one atomic batch. */
export function pruneArtifacts(db: DB, artifactIds: number[]): void {
    if (artifactIds.length === 0) return;

    db.transaction(() => {
        deleteArtifactRows(db, artifactIds);
        const ids = artifactIds.join(',');
        db.exec(`
            DELETE FROM artifact_dir_mtimes WHERE artifact_id IN (${ids});
            DELETE FROM artifacts WHERE id IN (${ids});
        `);
    });
}
