import { parseStringPromise } from 'xml2js';
import fs from 'fs/promises';
// Type-only import to avoid a runtime circular dependency:
// project_context.ts imports PomParser (runtime), pom_parser.ts imports only types (erased at compile time).
import type { ProjectCoordinate, ProjectDep } from './project_context.js';

export interface Dependency {
    groupId: string;
    artifactId: string;
    version?: string;
    scope?: string;
    optional?: boolean;
    classifier?: string;
}

export interface PomInfo {
    /** The POM's own coordinate as written; groupId and version inherit from `<parent>`. */
    groupId?: string;
    artifactId?: string;
    version?: string;
    parentVersion?: string;
    dependencies: Dependency[];
}

export class PomParser {
    public static async parse(pomPath: string): Promise<PomInfo> {
        const content = await fs.readFile(pomPath, 'utf-8');
        const xml = await parseStringPromise(content, { explicitArray: false, trim: true });
        const project = xml?.project;
        const deps: Dependency[] = [];
        const rawDeps = project?.dependencies?.dependency;
        if (rawDeps) {
            const depArray = Array.isArray(rawDeps) ? rawDeps : [rawDeps];
            for (const dep of depArray) {
                if (!dep.groupId || !dep.artifactId) continue;
                deps.push({
                    groupId: dep.groupId,
                    artifactId: dep.artifactId,
                    version: dep.version,
                    scope: dep.scope,
                    optional: dep.optional === 'true',
                    ...(typeof dep.classifier === 'string' && dep.classifier ? { classifier: dep.classifier } : {}),
                });
            }
        }
        const text = (value: unknown): string | undefined => (typeof value === 'string' && value ? value : undefined);
        const parent = project?.parent;
        return {
            groupId: text(project?.groupId) ?? text(parent?.groupId),
            artifactId: text(project?.artifactId),
            version: text(project?.version) ?? text(parent?.version),
            parentVersion: text(parent?.version),
            dependencies: deps,
        };
    }

    /**
     * Parses the project's own coordinate (`<groupId>/<artifactId>/<version>`)
     * with `<parent>` inheritance fallback (groupId & version inherit; artifactId
     * does NOT — the project's artifactId is its own), plus the declared
     * `<dependencies>`. Used by Module 8's project-context lens (D8.2).
     */
    public static async parseProjectInfo(pomPath: string): Promise<{
        projectCoordinate: ProjectCoordinate;
        dependencies: ProjectDep[];
    }> {
        const { groupId, artifactId, version, dependencies } = await PomParser.parse(pomPath);
        if (!groupId || !artifactId || !version) {
            throw new Error(
                'Invalid POM: missing groupId/artifactId/version (and no parent to inherit from)'
            );
        }

        const projectCoordinate: ProjectCoordinate = { groupId, artifactId, version };
        const deps: ProjectDep[] = dependencies.map(d => ({
            groupId: d.groupId,
            artifactId: d.artifactId,
            version: d.version,
            scope: d.scope,
        }));
        return { projectCoordinate, dependencies: deps };
    }
}
