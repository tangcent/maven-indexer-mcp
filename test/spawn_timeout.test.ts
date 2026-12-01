import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { spawnWithTimeout } from '../packages/engine/src/project_context.js';

/**
 * The dependency-tree command is a wrapper (`mvn.cmd`, `gradlew.bat`, or the
 * shell on Windows) that starts the build tool, and the build tool inherits the
 * output pipes. A timeout must end the run even though that process outlives
 * the wrapper: here the child starts a grandchild with inherited stdio, and
 * both sleep well past the timeout.
 */
describe('spawnWithTimeout', () => {
  let tmpDir: string;
  let pidFile: string;
  let script: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spawn-timeout-'));
    pidFile = path.join(tmpDir, 'grandchild.pid');
    script = path.join(tmpDir, 'build-tool.js');
    fs.writeFileSync(script, [
      "const { spawn } = require('child_process');",
      "const fs = require('fs');",
      `const g = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'inherit' });`,
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));`,
      "setTimeout(() => {}, 20000);",
    ].join('\n'));
  });

  afterEach(() => {
    // Leave no sleeper behind on a platform that does not end the tree.
    if (fs.existsSync(pidFile)) {
      try { process.kill(Number(fs.readFileSync(pidFile, 'utf-8')), 'SIGKILL'); } catch { /* already gone */ }
    }
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* a sleeper may still hold a file */ }
  });

  it('rejects at the timeout although a process the command started keeps the pipes open', async () => {
    const started = Date.now();
    await expect(spawnWithTimeout('node', [script], os.tmpdir(), 1000)).rejects.toThrow(/timed out after 1000ms/);
    expect(Date.now() - started).toBeLessThan(5000);
  }, 15_000);

  it.runIf(process.platform === 'win32')('ends the whole process tree on Windows', async () => {
    await expect(spawnWithTimeout('node', [script], os.tmpdir(), 1000)).rejects.toThrow(/timed out/);
    const pid = Number(fs.readFileSync(pidFile, 'utf-8'));
    // The tree is ended in the background, well before the sleepers' 20 s.
    await expect.poll(() => isAlive(pid), { timeout: 10_000, interval: 100 }).toBe(false);
  }, 15_000);

  it('resolves with the output and exit code of a command that finishes in time', async () => {
    const quick = path.join(tmpDir, 'quick.js');
    fs.writeFileSync(quick, "process.stdout.write('tree'); process.stderr.write('warn'); process.exit(3);");
    const result = await spawnWithTimeout('node', [quick], os.tmpdir(), 10_000);
    expect(result).toEqual({ stdout: 'tree', stderr: 'warn', exitCode: 3 });
  }, 15_000);
});

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
