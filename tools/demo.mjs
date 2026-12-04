#!/usr/bin/env node
// 端到端实办演示入口：启动本地数据终端 → 运行共享剧本 src/scenario.mjs（77 项断言）
// → 写出 runtime/demo-report.json。
// 运行：node tools/demo.mjs [--report path] [--no-spawn]
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { Engine } from '../src/engine.mjs';
import { runScenario } from '../src/scenario.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const reportAt = argv.indexOf('--report');
const reportPath = reportAt >= 0 ? resolve(argv[reportAt + 1]) : join(ROOT, 'runtime', 'demo-report.json');
const noSpawn = argv.includes('--no-spawn');

const results = [];
let sectionName = '';
const section = (title) => { sectionName = title; console.log(`\n━━━ ${title} ━━━`); };
function check(name, cond, detail) {
  if (!cond) {
    results.push({ section: sectionName, name, ok: false, detail: detail ?? null });
    throw new Error(`断言失败：${name}`);
  }
  results.push({ section: sectionName, name, ok: true });
  console.log(`  ✅ ${name}`);
}

const started = Date.now();
let siteChild = null;
let siteRl = null;

try {
  let siteBase = null;
  if (!noSpawn) {
    section('0. 本地数据终端接入（tools/local-site.mjs 契约）');
    siteChild = spawn(process.execPath, [join(ROOT, 'tools', 'local-site.mjs'), join(ROOT, 'inputs.json'), '0'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    siteRl = createInterface({ input: siteChild.stdout });
    const exitP = once(siteChild, 'exit').then((code) => { throw new Error(`local-site 提前退出 code=${code}`); });
    const first = await Promise.race([once(siteRl, 'line'), exitP]);
    const banner = JSON.parse(first[0]);
    siteBase = `http://127.0.0.1:${banner.port}`;
    console.log(`  · 本地终端 ${siteBase}`);

    // 终端传输契约本身（与 test/local-site.test.mjs 同口径）
    const feed = `${siteBase}/observations?stream=frames&size=1`;
    const page1 = await (await fetch(feed, { signal: AbortSignal.timeout(5000) })).json();
    const page1Again = await (await fetch(feed, { signal: AbortSignal.timeout(5000) })).json();
    assert.deepEqual(page1, page1Again);
    check('同一游标重复读取返回同一页（游标仅反映传输位置）', page1.next === 1 && page1.complete === false);

    const receipt = await fetch(`${siteBase}/receipt`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'demo-receipt-1', payload: { type: 'observe' } }),
    });
    const receiptBody = await receipt.json();
    check('POST /receipt 仅证明字节收讫（202 received），不代表业务进度',
      receipt.status === 202 && receiptBody.id === 'demo-receipt-1' && receiptBody.kind === 'received');
  }

  const engine = new Engine();
  const inputs = JSON.parse(await readFile(join(ROOT, 'inputs.json'), 'utf8'));
  const dynamic = JSON.parse(await readFile(join(ROOT, 'materials', 'dynamic-booth.json'), 'utf8'));

  await runScenario(engine, { inputs, dynamic, siteBase, check, section });

  const snap = engine.snapshot();
  const report = {
    ok: true,
    durationMs: Date.now() - started,
    generatedAt: new Date().toISOString(),
    siteBase,
    checks: results,
    checkCount: results.length,
    summary: {
      journalEvents: snap.journal.length,
      clips: [...engine.clips.values()].map((c) => ({ id: c.id, status: c.status, version: c.currentVersion, claims: c.claims.length, annotations: c.annotations.length })),
      tickets: [...engine.tickets.values()].map((t) => ({ id: t.id, clipId: t.clipId, version: t.version })),
      archive: [...engine.archive.packages.values()].map((p) => ({ id: p.id, disposition: p.disposition, handed: Boolean(p.handover), breakpoints: p.breakpoints.length, lateAdditions: p.lateAdditions.length })),
      shows: [...engine.projects.values()].map((p) => ({ id: p.id, status: p.status, endAt: p.endAt, liveConfirmed: p.liveConfirmation?.confirmed === true })),
      lateProofs: engine.store.lateProofs.map((p) => ({ frameId: p.frameId, seq: p.seq, linkedRange: p.linkedRange?.refId ?? null })),
    },
  };
  await mkdir(dirname(reportPath), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2), 'utf8');
  console.log(`\n📄 报告已写入 ${reportPath}`);
  console.log(`\n🎉 DEMO OK：${results.length} 项断言全部通过（${report.durationMs} ms）`);
} catch (error) {
  console.error('\n💥 DEMO FAILED:', error.message);
  console.error(error.stack);
  try {
    await mkdir(dirname(reportPath), { recursive: true });
    await writeFile(reportPath, JSON.stringify({ ok: false, error: error.message, stack: error.stack, checks: results }, null, 2), 'utf8');
  } catch { /* ignore */ }
  process.exitCode = 1;
} finally {
  if (siteRl) siteRl.close();
  if (siteChild && !siteChild.killed) {
    siteChild.kill('SIGTERM');
    await once(siteChild, 'exit').catch(() => {});
  }
}
