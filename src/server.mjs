// 展台发布本地 HTTP 服务：仅做传输与静态控制台，业务规则全部在 Engine。
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, normalize, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { DomainError, CODE } from './errors.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_WEB_DIR = join(HERE, '..', 'web');
const ROOT = join(HERE, '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const STATUS_BY_CODE = new Map([
  [CODE.BAD_REQUEST, 400],
  [CODE.NOT_FOUND, 404],
  [CODE.COMMAND_UNKNOWN, 404],
  [CODE.BASE_MISMATCH, 409],
  [CODE.BASE_UNRESOLVED, 409],
  [CODE.REFERENCE_UNKNOWN, 409],
  [CODE.OUTSIDE_VALIDITY, 409],
  [CODE.INSUFFICIENT_OVERLAP, 409],
  [CODE.ORIGIN_MISMATCH, 409],
  [CODE.LABEL_CONTRADICTION, 409],
  [CODE.CLIP_NOT_READY, 409],
  [CODE.CLIP_NOT_SENT, 409],
  [CODE.WHOLE_PACKAGE_ONLY, 409],
  [CODE.PACKAGE_NOT_LOADED, 409],
  [CODE.DEVICE_TAKEN_OVER, 409],
  [CODE.MOUNT_CONFLICT, 409],
  [CODE.LIVE_NOT_CONFIRMED, 409],
  [CODE.ARCHIVE_NOT_HANDED, 409],
  [CODE.SHOW_ALREADY_COMPLETED, 409],
  [CODE.CARRYOVER_OPEN, 409],
]);

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

async function readBody(req, limit = 1024 * 1024) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > limit) throw new DomainError(CODE.BAD_REQUEST, '请求体过大');
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new DomainError(CODE.BAD_REQUEST, '请求体不是合法 JSON');
  }
}

export function createBoothHandler(engine, options = {}) {
  const webDir = options.webDir ?? DEFAULT_WEB_DIR;
  const afterCommand = options.afterCommand ?? null;

  return async function handler(req, res) {
    const url = new URL(req.url, 'http://127.0.0.1');
    const pathname = url.pathname;
    try {
      if (pathname === '/api/health' && req.method === 'GET') {
        return sendJson(res, 200, { ok: true, service: 'exhibit-booth-publisher', clock: engine.clock, projects: engine.projects.size });
      }

      if (pathname === '/api/state' && req.method === 'GET') {
        return sendJson(res, 200, engine.snapshot());
      }

      let m = pathname.match(/^\/api\/situation\/([^/]+)$/);
      if (m && req.method === 'GET') {
        const at = url.searchParams.get('at');
        return sendJson(res, 200, engine.situation(decodeURIComponent(m[1]), at ? Number(at) : engine.clock));
      }

      m = pathname.match(/^\/api\/clips\/([^/]+)$/);
      if (m && req.method === 'GET') {
        const clip = engine.clips.get(decodeURIComponent(m[1]));
        if (!clip) throw new DomainError(CODE.NOT_FOUND, '剪辑不存在');
        return sendJson(res, 200, { clip, evaluation: clip.evaluation ?? null });
      }

      m = pathname.match(/^\/api\/tickets\/([^/]+)$/);
      if (m && req.method === 'GET') {
        const ticket = engine.tickets.get(decodeURIComponent(m[1]));
        if (!ticket) throw new DomainError(CODE.NOT_FOUND, '凭证不存在');
        const snapshot = await engine.command('ticket.open', { ticketId: ticket.id });
        return sendJson(res, 200, { ticket, snapshot: snapshot.snapshot });
      }

      m = pathname.match(/^\/api\/archive\/([^/]+)$/);
      if (m && req.method === 'GET') {
        const pkg = engine.archive.get(decodeURIComponent(m[1]));
        if (!pkg) throw new DomainError(CODE.NOT_FOUND, '归档段不存在');
        return sendJson(res, 200, { package: pkg });
      }

      if (pathname === '/api/commands' && req.method === 'POST') {
        const body = await readBody(req);
        if (typeof body.command !== 'string') throw new DomainError(CODE.BAD_REQUEST, '需要 {command, args}');
        const result = await engine.command(body.command, body.args ?? {});
        if (afterCommand) await afterCommand(body.command, body.args ?? {}, result);
        return sendJson(res, 200, { ok: true, command: body.command, result });
      }

      if (pathname === '/api/ingest/local-site' && req.method === 'POST') {
        const body = await readBody(req);
        const result = await engine.command('feed.pullLocalSite', body);
        if (afterCommand) await afterCommand('feed.pullLocalSite', body, result);
        return sendJson(res, 200, { ok: true, result });
      }

      // 控制台一键载入并运行完整实办叙事（与 tools/demo.mjs 同一剧本）。
      if (pathname === '/api/demo/run' && req.method === 'POST') {
        // 已运行过（固定归档段存在）则直接复用当前账本，避免固定 id 二次办理冲突。
        if (engine.archive.get('arch-m2-d2-live')) {
          return sendJson(res, 200, { ok: true, result: { reused: true } });
        }
        const { runScenario } = await import('./scenario.mjs');
        const inputs = JSON.parse(await readFile(join(ROOT, 'inputs.json'), 'utf8'));
        const dynamic = JSON.parse(await readFile(join(ROOT, 'materials', 'dynamic-booth.json'), 'utf8'));
        const result = await runScenario(engine, { inputs, dynamic });
        if (afterCommand) await afterCommand('demo.runScenario', {}, result);
        return sendJson(res, 200, { ok: true, result: { checks: result.checkCount } });
      }

      // 静态控制台
      if (req.method === 'GET' && !pathname.startsWith('/api/')) {
        let rel = decodeURIComponent(pathname === '/' ? '/index.html' : pathname);
        const filePath = normalize(join(webDir, rel));
        if (!filePath.startsWith(normalize(webDir))) throw new DomainError(CODE.NOT_FOUND, '路径越界');
        try {
          const content = await readFile(filePath);
          res.writeHead(200, { 'content-type': MIME[extname(filePath)] ?? 'application/octet-stream' });
          return res.end(content);
        } catch (error) {
          if (error.code === 'ENOENT') return sendJson(res, 404, { ok: false, error: { code: CODE.NOT_FOUND, message: '资源不存在' } });
          throw error;
        }
      }

      return sendJson(res, 404, { ok: false, error: { code: CODE.NOT_FOUND, message: `无此地址 ${pathname}` } });
    } catch (error) {
      if (error instanceof DomainError) {
        return sendJson(res, STATUS_BY_CODE.get(error.code) ?? 400, {
          ok: false, error: { code: error.code, message: error.message, details: error.details ?? {} },
        });
      }
      console.error('[booth-server]', error);
      return sendJson(res, 500, { ok: false, error: { code: 'INTERNAL', message: error.message } });
    }
  };
}

export function startBoothServer(engine, options = {}) {
  const handler = createBoothHandler(engine, options);
  const server = createServer(handler);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1', () => {
      const address = server.address();
      resolve({ server, port: typeof address === 'object' && address ? address.port : options.port ?? 0, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}
