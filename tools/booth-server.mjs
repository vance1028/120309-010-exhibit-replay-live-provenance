#!/usr/bin/env node
// 展台发布本地服务：node tools/booth-server.mjs [资料.json ...] [端口] [--state 状态.json]
// 例：node tools/booth-server.mjs inputs.json materials/dynamic-booth.json 4173
// 不传端口时使用随机端口，并在 stdout 第一行输出 {"port":...}（与 local-site 一致）。
import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Engine } from '../src/engine.mjs';
import { loadMaterial } from '../src/material.mjs';
import { startBoothServer } from '../src/server.mjs';
import { JsonStore } from '../src/store.mjs';
import { runScenario } from '../src/scenario.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function parseArgs(argv) {
  const opts = { materials: [], port: 0, state: null, scenario: false };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--state') opts.state = argv[++i];
    else if (token.startsWith('--state=')) opts.state = token.slice('--state='.length);
    else if (token === '--port') opts.port = Number(argv[++i]);
    else if (token.startsWith('--port=')) opts.port = Number(token.slice('--port='.length));
    else if (token === '--scenario') opts.scenario = true;
    else if (token === '--no-web') opts.noWeb = true;
    else if (/^\d+$/.test(token)) opts.port = Number(token);
    else opts.materials.push(token);
  }
  if (!Number.isInteger(opts.port) || opts.port < 0 || opts.port > 65535) {
    throw new Error('端口必须是 0..65535 的整数');
  }
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
const statePath = opts.state ? resolve(opts.state) : null;
const store = statePath ? new JsonStore(statePath) : null;
const restored = store ? await store.load() : null;
const engine = restored ? Engine.fromJSON(restored) : new Engine();

const loaded = [];
if (restored) {
  console.error(`[booth-server] 已恢复状态 ${statePath}（${engine.projects.size} 个场次，${engine.clips.size} 份剪辑），跳过资料重复装载`);
} else {
  const materials = opts.materials.length ? opts.materials : [resolve(ROOT, 'inputs.json')];
  for (const path of materials) {
    const abs = resolve(path);
    const data = JSON.parse(await readFile(abs, 'utf8'));
    const summary = loadMaterial(engine, data, { source: abs });
    loaded.push({ path: abs, ...summary });
    console.error(`[booth-server] 装载资料 ${abs}:`, JSON.stringify(summary.counts));
  }
  if (store) await store.save(engine.toJSON());
}

const server = await startBoothServer(engine, {
  port: opts.port,
  host: '127.0.0.1',
  afterCommand: store ? async () => { await store.save(engine.toJSON()); } : null,
});

const banner = {
  port: server.port,
  service: 'exhibit-booth-publisher',
  materials: loaded.map((m) => m.path),
  state: statePath,
  web: opts.noWeb ? false : `http://127.0.0.1:${server.port}/`,
};
console.log(JSON.stringify(banner));

const shutdown = async () => {
  try { if (store) await store.save(engine.toJSON()); } catch { /* 退出时尽力保存 */ }
  await server.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

// --scenario：启动后在本引擎上运行完整实办剧本，控制台立即呈现三场完整态势。
if (opts.scenario) {
  if (engine.archive.get('arch-m2-d2-live')) {
    console.error('[booth-server] 状态中已有完整演示叙事结果，跳过剧本重放');
  } else {
    try {
      const scenarioInputs = JSON.parse(await readFile(resolve(ROOT, 'inputs.json'), 'utf8'));
      const scenarioDynamic = JSON.parse(await readFile(resolve(ROOT, 'materials', 'dynamic-booth.json'), 'utf8'));
      const result = await runScenario(engine, { inputs: scenarioInputs, dynamic: scenarioDynamic });
      if (store) await store.save(engine.toJSON());
      console.error(`[booth-server] 演示叙事办理完成：${result.checkCount} 项断言`);
    } catch (error) {
      console.error('[booth-server] 演示叙事失败：', error.message);
      console.error(error.stack);
      process.exitCode = 1;
    }
  }
}
