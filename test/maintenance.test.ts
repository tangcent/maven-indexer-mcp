import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { Indexer, Config, DB } from '@maven-indexer/engine';
import { purgeCallEdges, readDbSpace, vacuumIfWorthwhile } from '../packages/engine/src/db/maintenance.js';
import { buildArtifact } from './helpers/fixture.js';

/**
 * Post-pass housekeeping (#36): a pass leaves free pages behind that only
 * VACUUM returns, and call edges that nobody queries are pure disk cost.
 */
describe('index maintenance', () => {
    let tmpDir: string;
    let repoDir: string;
    let dbFile: string;
    let savedEnv: Record<string, string | undefined>;

    beforeEach(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'maintenance-'));
        repoDir = path.join(tmpDir, 'repo');
        dbFile = path.join(tmpDir, 'index.sqlite');
        fs.mkdirSync(repoDir, { recursive: true });

        savedEnv = {
            DB_FILE: process.env.DB_FILE,
            MAVEN_REPO_PATH: process.env.MAVEN_REPO_PATH,
            GRADLE_REPO_PATH: process.env.GRADLE_REPO_PATH,
            MAVEN_INDEXER_CFR_PATH: process.env.MAVEN_INDEXER_CFR_PATH,
            MAVEN_INDEXER_FULL_SCAN_INTERVAL_HOURS: process.env.MAVEN_INDEXER_FULL_SCAN_INTERVAL_HOURS,
            INDEX_CALL_GRAPH: process.env.INDEX_CALL_GRAPH,
        };
        process.env.DB_FILE = dbFile;
        process.env.MAVEN_REPO_PATH = repoDir;
        process.env.GRADLE_REPO_PATH = path.join(tmpDir, 'no-gradle');
        process.env.MAVEN_INDEXER_CFR_PATH = path.resolve(__dirname, '..', 'packages', 'engine', 'lib', 'cfr-0.152.jar');

        DB.reset();
        Config.reset();
        (Indexer as any).instance = undefined;
    });

    afterEach(() => {
        DB.reset();
        Config.reset();
        (Indexer as any).instance = undefined;
        for (const [k, v] of Object.entries(savedEnv)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
        try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
            // ignore
        }
    });

    async function indexOnce(): Promise<string> {
        const config = await Config.getInstance();
        config.localRepository = repoDir;
        config.gradleRepository = '';
        await Indexer.getInstance().index();
        return dbFile;
    }

    it('does not index call edges unless INDEX_CALL_GRAPH=1', async () => {
        buildArtifact(repoDir, 'com.test', 'lib-a', '1.0.0', 'com.test.LibA');
        delete process.env.INDEX_CALL_GRAPH;
        await indexOnce();

        const db = DB.getInstance().getDb();
        expect((db.prepare('SELECT COUNT(*) AS c FROM classes_fts').get() as { c: number }).c).toBeGreaterThan(0);
        expect((db.prepare('SELECT COUNT(*) AS c FROM call_edges').get() as { c: number }).c).toBe(0);
    });

    it('indexes call edges when INDEX_CALL_GRAPH=1', async () => {
        buildArtifact(repoDir, 'com.test', 'lib-a', '1.0.0', 'com.test.LibA');
        process.env.INDEX_CALL_GRAPH = '1';
        await indexOnce();

        const db = DB.getInstance().getDb();
        expect((db.prepare('SELECT COUNT(*) AS c FROM call_edges').get() as { c: number }).c).toBeGreaterThan(0);
    });

    it('drops stored call edges once the call graph is off', async () => {
        buildArtifact(repoDir, 'com.test', 'lib-a', '1.0.0', 'com.test.LibA');
        process.env.INDEX_CALL_GRAPH = '1';
        await indexOnce();
        const db = DB.getInstance().getDb();
        expect((db.prepare('SELECT COUNT(*) AS c FROM call_edges').get() as { c: number }).c).toBeGreaterThan(0);

        // Turning the flag off must free the rows an earlier version (or this
        // run) wrote, or the disk would stay spent on them.
        delete process.env.INDEX_CALL_GRAPH;
        process.env.MAVEN_INDEXER_FULL_SCAN_INTERVAL_HOURS = '0';
        await Indexer.getInstance().index();

        expect((db.prepare('SELECT COUNT(*) AS c FROM call_edges').get() as { c: number }).c).toBe(0);
    });

    it('purges across batch boundaries', () => {
        const db = DB.getInstance();
        const sqlite = db.getDb();
        sqlite.prepare(`INSERT INTO artifacts (id, group_id, artifact_id, version, abspath)
                        VALUES (1, 'com.example', 'lib', '1.0', '${path.join(tmpDir, 'lib')}')`).run();
        const rows = 100_500; // more than one 100k purge batch
        sqlite.exec(`
            INSERT INTO call_edges (caller_class, caller_method, callee_class, callee_method, invoke_kind, artifact_id, resolved)
            WITH RECURSIVE seq(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM seq WHERE x < ${rows})
            SELECT 'com.example.C' || x, 'run', 'com.example.T', 'run', 'virtual', 1, 1 FROM seq
        `);

        expect(purgeCallEdges(db)).toBe(rows);
        expect(sqlite.prepare('SELECT COUNT(*) AS c FROM call_edges').get()).toEqual({ c: 0 });
    });

    it('leaves a file alone when little of it is free pages', () => {
        const db = DB.getInstance();
        db.prepare(`INSERT INTO artifacts (id, group_id, artifact_id, version, abspath)
                    VALUES (1, 'com.example', 'lib', '1.0', '${path.join(tmpDir, 'lib')}')`).run();

        const space = readDbSpace(db);
        expect(space.freeBytes).toBe(0);
        // Permissive thresholds: only the free-page check can refuse here.
        expect(vacuumIfWorthwhile(db, dbFile, { minFreeRatio: 0.2, minFreeBytes: 0 })).toBe(false);
    });

    it('compacts the file when a delete left most of it free', () => {
        const db = DB.getInstance();
        db.exec('CREATE TABLE bulk (id INTEGER PRIMARY KEY, payload TEXT)');
        const insert = db.prepare('INSERT INTO bulk (payload) VALUES (?)');
        const payload = 'x'.repeat(1024);
        db.transaction(() => {
            for (let i = 0; i < 4000; i++) insert.run(payload);
        });
        const before = fs.statSync(dbFile).size;

        db.exec('DELETE FROM bulk');
        const space = readDbSpace(db);
        expect(space.freeBytes / space.totalBytes).toBeGreaterThan(0.5);

        expect(vacuumIfWorthwhile(db, dbFile, { minFreeRatio: 0.2, minFreeBytes: 0 })).toBe(true);
        expect(fs.statSync(dbFile).size).toBeLessThan(before);
        expect(readDbSpace(db).freeBytes).toBe(0);
    });
});
