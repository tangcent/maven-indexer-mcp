import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawn, ChildProcess } from 'child_process';
import path from 'path';
import fs from 'fs';
import { execSync } from 'child_process';
import { DB } from '@maven-indexer/engine';

const TEST_REPO_DIR = path.resolve('test-repo-e2e');
const DB_FILE = 'maven-index-e2e.sqlite';

function createTestArtifact() {
    const groupId = 'com.example';
    const artifactId = 'e2e-demo';
    const version = '1.0.0';
    const groupPath = groupId.replace(/\./g, '/');
    const artifactDir = path.join(TEST_REPO_DIR, groupPath, artifactId, version);

    fs.mkdirSync(artifactDir, { recursive: true });

    // Create Source
    const srcDir = path.join(TEST_REPO_DIR, 'src_tmp');
    fs.mkdirSync(path.join(srcDir, 'com/example/demo'), { recursive: true });
    
    const javaContent = `
package com.example.demo;
/**
 * E2E Test class.
 */
public class E2EUtils {
    /**
     * Says hello.
     */
    public String hello(String name) {
        return "Hello " + name;
    }
}
    `;
    fs.writeFileSync(path.join(srcDir, 'com/example/demo/E2EUtils.java'), javaContent);

    // Compile
    try {
        execSync(`javac ${path.join(srcDir, 'com/example/demo/E2EUtils.java')}`);
    } catch (e) {
        console.error("Javac failed. Ensure JDK is installed.");
        throw e;
    }

    // Jar Main
    const jarPath = path.join(artifactDir, `${artifactId}-${version}.jar`);
    execSync(`jar -cf ${jarPath} -C ${srcDir} .`);

    // Jar Sources
    const sourceJarPath = path.join(artifactDir, `${artifactId}-${version}-sources.jar`);
    execSync(`jar -cf ${sourceJarPath} -C ${srcDir} .`);

    // POM
    const pomContent = `
<project>
  <modelVersion>4.0.0</modelVersion>
  <groupId>${groupId}</groupId>
  <artifactId>${artifactId}</artifactId>
  <version>${version}</version>
</project>
    `;
    fs.writeFileSync(path.join(artifactDir, `${artifactId}-${version}.pom`), pomContent);

    // Cleanup src
    fs.rmSync(srcDir, { recursive: true, force: true });
}

/**
 * An artifact whose sources JAR keeps its Kotlin file under a directory named
 * after the whole package (`com.example.kt/KtModel.kt`), which Kotlin allows.
 */
function createMisplacedSourceArtifact() {
    const artifactDir = path.join(TEST_REPO_DIR, 'com/example/e2e-kt/1.0.0');
    fs.mkdirSync(artifactDir, { recursive: true });

    const srcDir = path.join(TEST_REPO_DIR, 'src_kt_tmp');
    fs.mkdirSync(path.join(srcDir, 'java/com/example/kt'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'java/com/example/kt/KtModel.java'), 'package com.example.kt;\npublic class KtModel {}\n');
    execSync(`javac -d ${path.join(srcDir, 'classes')} ${path.join(srcDir, 'java/com/example/kt/KtModel.java')}`);
    execSync(`jar -cf ${path.join(artifactDir, 'e2e-kt-1.0.0.jar')} -C ${path.join(srcDir, 'classes')} .`);

    fs.mkdirSync(path.join(srcDir, 'sources/com.example.kt'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'sources/com.example.kt/KtModel.kt'), 'package com.example.kt\n\ndata class KtModel(val name: String)\n');
    execSync(`jar -cf ${path.join(artifactDir, 'e2e-kt-1.0.0-sources.jar')} -C ${path.join(srcDir, 'sources')} .`);

    fs.writeFileSync(path.join(artifactDir, 'e2e-kt-1.0.0.pom'),
        '<project><modelVersion>4.0.0</modelVersion><groupId>com.example</groupId><artifactId>e2e-kt</artifactId><version>1.0.0</version></project>');
    fs.rmSync(srcDir, { recursive: true, force: true });
}

describe('MCP Server E2E', () => {
    let server: ChildProcess;
    let requestId = 1;

    beforeAll(() => {
        // Cleanup old
        if (fs.existsSync(TEST_REPO_DIR)) fs.rmSync(TEST_REPO_DIR, { recursive: true, force: true });
        if (fs.existsSync(DB_FILE)) fs.unlinkSync(DB_FILE);

        // Setup Repo
        createTestArtifact();
        createMisplacedSourceArtifact();
    });

    afterAll(async () => {
        if (server) {
            server.kill();
            await new Promise<void>(resolve => {
                if (server.killed) { resolve(); return; }
                server.on('exit', () => resolve());
                setTimeout(() => resolve(), 5000);
            });
        }
        DB.reset();
        if (fs.existsSync(TEST_REPO_DIR)) fs.rmSync(TEST_REPO_DIR, { recursive: true, force: true });
        if (fs.existsSync(DB_FILE)) {
            try { fs.unlinkSync(DB_FILE); } catch { }
        }
    });

    function sendRequest(method: string, params: any): Promise<any> {
        return new Promise((resolve, reject) => {
            const id = requestId++;
            const request = {
                jsonrpc: "2.0",
                id: id,
                method: method,
                params: params
            };

            const onData = (data: Buffer) => {
                const str = data.toString();
                const lines = str.split('\n');
                for (const line of lines) {
                    if (!line.trim()) continue;
                    try {
                        const response = JSON.parse(line);
                        if (response.id === id) {
                            server.stdout?.off('data', onData);
                            if (response.error) {
                                reject(response.error);
                            } else {
                                resolve(response.result);
                            }
                        }
                    } catch (e) {
                        // Ignore non-JSON lines
                    }
                }
            };

            server.stdout?.on('data', onData);
            server.stdin?.write(JSON.stringify(request) + '\n');
        });
    }

    it('should start and respond to requests', async () => {
        // Build first to ensure we test the built artifact
        execSync('npm run build');

        server = spawn('node', ['packages/mcp/dist/index.js'], {
            stdio: ['pipe', 'pipe', 'inherit'],
            env: { 
                ...process.env, 
                MAVEN_REPO_PATH: TEST_REPO_DIR,
                GRADLE_REPO_PATH: "/non-existent/path/to/disable/gradle",
                DB_FILE: DB_FILE,
                MAVEN_INDEXER_MCP_TOOLS: ''
            }
        });

        // Wait for the server's background index to finish. A fixed sleep races
        // the async indexing once the suite runs under parallel load.
        //
        // `Artifact Count` alone is not a completion signal: artifact rows are
        // written before JARs are parsed, so it can be non-zero while the first
        // search still sees zero classes. `last_indexed_at` is stamped only
        // after the whole pass ends (indexer.index()), so require it too.
        const deadline = Date.now() + 60_000;
        let indexed = false;
        while (Date.now() < deadline && !indexed) {
            try {
                const stats = await sendRequest("tools/call", { name: "stats", arguments: {} });
                const text = stats?.content?.[0]?.text ?? '';
                const lastIndexedAt = /Last Indexed At:\s*(\S+)/.exec(text)?.[1];
                indexed = /Artifact Count:\s*[1-9]/.test(text) && !!lastIndexedAt && lastIndexedAt !== 'never';
            } catch {
                // server not ready yet
            }
            if (!indexed) await new Promise(resolve => setTimeout(resolve, 500));
        }
        expect(indexed, 'MCP server should finish indexing the test repo').toBe(true);

        // Test 1: Search Classes
        const searchResult = await sendRequest("tools/call", {
            name: "search",
            arguments: { className: "E2EUtils" }
        });

        expect(searchResult.content[0].text).toContain("com.example.demo.E2EUtils");
        
        // Extract Coordinate
        // Output: Class: com.example.demo.E2EUtils\n    com.example:e2e-demo:1.0.0 (Has Source)
        const match = searchResult.content[0].text.match(/([a-zA-Z0-9.-]+:[a-zA-Z0-9.-]+:[a-zA-Z0-9.-]+)/);
        expect(match).not.toBeNull();
        const coordinate = match[1];

        // Test 2: Get Class Details
        const detailsResult = await sendRequest("tools/call", {
            name: "get_class",
            arguments: {
                className: "com.example.demo.E2EUtils",
                coordinate: coordinate,
                type: "source"
            }
        });

        expect(detailsResult.content[0].text).toContain("public String hello(String name)");

        // Test 3: Source kept away from its package path in the sources JAR
        const ktResult = await sendRequest("tools/call", {
            name: "get_class",
            arguments: { className: "com.example.kt.KtModel", type: "source" }
        });
        const ktText = ktResult.content[0].text;
        expect(ktText).toContain("data class KtModel(val name: String)");
        expect(ktText).not.toContain("decompiled");
    }, 180000); // 180s: this case runs `npm run build` itself, and that has to share
                // the machine with the rest of the suite (same as batch.test.ts).
});
