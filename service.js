import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { createLog } from './plant/logbook.js';
import { demand, PlantError } from './plant/errors.js';
import { auditCsv } from './plant/audit.js';

const compressible = /^(?:application\/javascript|application\/json|text\/css|text\/html)/;

function encodingFor(request, type, length) {
  if (length < 360 || !compressible.test(type)) return null;
  const accepted = request.headers['accept-encoding'] ?? '';
  if (/(?:^|,)\s*br(?:\s*[,;]|$)/.test(accepted)) return 'br';
  if (/(?:^|,)\s*gzip(?:\s*[,;]|$)/.test(accepted)) return 'gzip';
  return null;
}

function reply(request, response, payload, options = {}) {
  const { status = 200, type = 'application/json; charset=utf-8', cache = 'no-store', headers = {} } = options;
  let body = type.startsWith('application/json') ? JSON.stringify(payload) : payload;
  const encoding = encodingFor(request, type, Buffer.byteLength(body));
  const extra = {};
  if (encoding) {
    body = encoding === 'br' ? brotliCompressSync(body) : gzipSync(body);
    extra['Content-Encoding'] = encoding;
    extra.Vary = 'Accept-Encoding';
  }
  response.writeHead(status, {
    'Content-Type': type, 'Cache-Control': cache, 'X-Content-Type-Options': 'nosniff', ...extra, ...headers,
  });
  response.end(body);
}

async function object(request) {
  demand(/^application\/json(?:;|$)/i.test(request.headers['content-type'] ?? ''),
    'content_type', '提交须使用 JSON', 415);
  const parts = [];
  let bytes = 0;
  for await (const part of request.iterator({ destroyOnReturn: false })) {
    bytes += part.length;
    if (bytes > 24_000) {
      request.resume();
      demand(false, 'too_large', '提交超过处理上限', 413);
    }
    parts.push(part);
  }
  let data;
  try {
    data = JSON.parse(Buffer.concat(parts).toString());
  } catch {
    demand(false, 'json', '无法解析提交内容');
  }
  demand(data && typeof data === 'object' && !Array.isArray(data), 'json', '需要 JSON 对象');
  return data;
}

const actionRoute = /^\/v1\/work\/(review|begin|weigh|return|pack|test|issue|restart|withdraw)$/;
const batchRoute = /^\/v1\/run\/(P-[0-9a-f-]{36})(?:\/(graph|audit\.csv))?$/;
const publicRoute = /^\/v1\/trace\/(XT-[0-9A-F]{12})$/;
const assetRoute = /^\/assets\/[a-zA-Z0-9_-]+\.js$/;

async function handle(log, request, response, url, root) {
  const path = url.pathname;
  const action = actionRoute.exec(path);
  if (action) {
    demand(request.method === 'POST', 'method', '此入口须使用 POST', 405);
    return reply(request, response, log.apply(action[1], request.headers['x-operation-id'], await object(request)), { status: 201 });
  }
  demand(request.method === 'GET', 'method', '此入口须使用 GET', 405);
  if (path === '/v1/inventory') return reply(request, response, { lots: log.lots() });
  if (path === '/v1/floor') return reply(request, response, { runs: log.board() });

  const batch = batchRoute.exec(path);
  if (batch) {
    const [, id, variant] = batch;
    if (variant === 'graph') return reply(request, response, log.graph(id));
    if (variant === 'audit.csv') {
      return reply(request, response, auditCsv(log.graph(id)), {
        type: 'text/csv; charset=utf-8',
        headers: { 'Content-Disposition': 'attachment; filename="audit-' + id + '.csv"' },
      });
    }
    return reply(request, response, log.run(id));
  }

  const scan = publicRoute.exec(path);
  if (scan) return reply(request, response, log.trace(scan[1]));
  if (path === '/' || /^\/trace\/XT-[0-9A-F]{12}$/.test(path)) {
    return reply(request, response, await readFile(join(root, 'index.html')), {
      type: 'text/html; charset=utf-8', cache: 'no-cache',
    });
  }
  if (path === '/sheet.css') return reply(request, response, await readFile(join(root, 'sheet.css')), {
    type: 'text/css; charset=utf-8', cache: 'no-cache',
  });
  if (assetRoute.test(path)) {
    return reply(request, response, await readFile(join(root, path.slice(1))), {
      type: 'application/javascript; charset=utf-8',
      cache: path.endsWith('/lineage-worker.js') ? 'no-cache' : 'public,max-age=31536000,immutable',
    });
  }
  demand(false, 'missing', '页面或接口不存在', 404);
}

export function workshop({ root, database = ':memory:', seed }) {
  const log = createLog(database, seed);
  const server = createServer(async (request, response) => {
    try {
      await handle(log, request, response, new URL(request.url, 'http://127.0.0.1'), root);
    } catch (error) {
      if (response.destroyed) return;
      const expected = error instanceof PlantError;
      const missing = error.code === 'ENOENT';
      if (!expected && !missing) console.error(error);
      reply(request, response, {
        code: expected ? error.code : missing ? 'missing' : 'internal',
        message: expected ? error.message : missing ? '找不到构建文件' : '当前操作无法完成',
        context: expected ? error.context : undefined,
      }, { status: expected ? error.status : missing ? 404 : 500 });
    }
  });
  server.once('close', () => log.close());
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const database = resolve(process.env.TRACE_DB || 'var/workshop.sqlite3');
  mkdirSync(dirname(database), { recursive: true });
  const server = workshop({ root: resolve(process.env.TRACE_WEB || 'dist/split'), database });
  server.listen(Number(process.env.PORT || 4188), '127.0.0.1', () => {
    console.log('土特产批次追溯台 http://127.0.0.1:' + server.address().port);
  });
}
