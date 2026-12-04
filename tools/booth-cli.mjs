#!/usr/bin/env node
// 展台发布服务的命令行客户端（零依赖）。
// 用法：
//   node tools/booth-cli.mjs http://127.0.0.1:4173 status [showId]
//   node tools/booth-cli.mjs http://127.0.0.1:4173 command <命令名> [JSON参数]
//   node tools/booth-cli.mjs http://127.0.0.1:4173 claim <clipId> [audienceId]
//   node tools/booth-cli.mjs http://127.0.0.1:4173 demo
const base = process.argv[2]?.replace(/\/$/, '');
const action = process.argv[3];

if (!base || !action) {
  console.error('用法: node tools/booth-cli.mjs <baseUrl> <status|command|claim|demo> [...]');
  process.exit(2);
}

async function request(path, options) {
  const res = await fetch(base + path, { signal: AbortSignal.timeout(15000), ...options });
  const body = await res.json().catch(() => null);
  if (!res.ok || body?.ok === false) {
    const err = body?.error ?? { code: 'HTTP_' + res.status, message: `请求失败 ${res.status}` };
    console.error(JSON.stringify(err, null, 2));
    process.exitCode = 1;
    return null;
  }
  return body;
}

if (action === 'status') {
  const showId = process.argv[4];
  const body = showId
    ? await request(`/api/situation/${encodeURIComponent(showId)}`)
    : await request('/api/state');
  if (body) console.log(JSON.stringify(body, null, 2));
} else if (action === 'command') {
  const name = process.argv[4];
  const argsText = process.argv[5] ?? '{}';
  let args;
  try { args = JSON.parse(argsText); } catch (e) { console.error('JSON 参数解析失败:', e.message); process.exit(2); }
  const body = await request('/api/commands', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: name, args }),
  });
  if (body) console.log(JSON.stringify(body.result, null, 2));
} else if (action === 'claim') {
  const clipId = process.argv[4];
  const audienceId = process.argv[5] ?? 'cli-audience';
  const ticketId = `tk-cli-${Date.now().toString(36)}`;
  const body = await request('/api/commands', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ command: 'audience.claim', args: { clipId, ticketId, audienceId, at: Number(process.env.AT ?? 0) } }),
  });
  if (body) console.log(JSON.stringify(body.result, null, 2));
} else if (action === 'demo') {
  const body = await request('/api/demo/run', { method: 'POST' });
  if (body) console.log(JSON.stringify(body, null, 2));
} else {
  console.error('未知动作:', action);
  process.exit(2);
}
