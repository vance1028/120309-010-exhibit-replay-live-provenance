import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('tools/demo.mjs 端到端实办叙事：77 项断言全过并写出报告', { timeout: 90000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'booth-demo-'));
  const report = join(dir, 'demo-report.json');
  const child = spawn(process.execPath, [join(ROOT, 'tools', 'demo.mjs'), '--report', report], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => { output += chunk.toString(); });
  child.stderr.on('data', (chunk) => { output += chunk.toString(); });
  const [code] = await once(child, 'exit');
  assert.equal(code, 0, `demo 退出码 ${code}：\n${output.slice(-3000)}`);
  assert.match(output, /DEMO OK/);
  assert.match(output, /本地终端/);
  assert.match(output, /归档端交接/);
  const parsed = JSON.parse(await readFile(report, 'utf8'));
  assert.equal(parsed.ok, true);
  assert.ok(parsed.checkCount >= 70, `checkCount=${parsed.checkCount}`);
  assert.equal(parsed.summary.archive.length, 3);
  assert.equal(parsed.summary.tickets.length, 4);
});
