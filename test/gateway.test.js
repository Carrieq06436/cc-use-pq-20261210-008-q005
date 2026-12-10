import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workshop } from '../service.js';

async function server(t) {
  const root = await mkdtemp(join(tmpdir(), 'trace-web-'));
  const service = workshop({ root });
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    service.closeAllConnections();
    await new Promise(resolve => service.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  const origin = 'http://127.0.0.1:' + service.address().port;
  return {
    origin, root,
    get: route => fetch(origin + route),
    submit: (action, input, token) => fetch(origin + '/v1/work/' + action, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Operation-Id': token },
      body: JSON.stringify(input),
    }),
  };
}

async function lots(http) {
  return (await (await http.get('/v1/inventory')).json()).lots;
}

async function review(http, id, time, degrees, note) {
  const prior = (await lots(http)).find(row => row.id === id);
  const res = await http.submit('review', {
    id, revision: prior.revision, at: time, measured: degrees, note, sealed: true,
  }, 'test-review-' + id + '-' + prior.revision);
  assert.equal(res.status, 201);
  return res.json();
}

let sequence = 0;

async function begin(http, overrides = {}) {
  const res = await http.submit('begin', {
    label: '周末装箱', product: 'pear', at: 610, units: 24, kept: 1500, loss: 500,
    plan: [{ id: 'L-101', grams: 5000 }, { id: 'L-102', grams: 3000 }],
    ...overrides,
  }, 'test-begin-' + ++sequence);
  assert.equal(res.status, 201);
  return (await res.json()).entity;
}

async function weigh(http, id, lot, grams, at, note) {
  const res = await http.submit('weigh', { id, lot, grams, at, note }, 'test-weigh-' + ++sequence);
  assert.equal(res.status, 201);
  return res.json();
}

async function pack(http, id, at = 615) {
  const run = await (await http.get('/v1/run/' + id)).json();
  const res = await http.submit('pack', { id, revision: run.revision, at }, 'test-pack-' + ++sequence);
  assert.equal(res.status, 201);
  return res.json();
}

async function packedRun(http) {
  await review(http, 'L-101', 505, 62, '最初北坡到货检查');
  await review(http, 'L-102', 510, 63, '最初河岔到货检查');
  const id = await begin(http);
  await weigh(http, id, 'L-101', 5000, 611, '东秤投料凭证');
  await weigh(http, id, 'L-102', 3000, 612, '西秤投料凭证');
  await pack(http, id);
  return id;
}

test('HTTP 平行提交同一锅称重，余量只够一笔时只记一份投入', async t => {
  const http = await server(t);
  await review(http, 'L-101', 505, 62, '最初北坡到货检查');
  const id = await begin(http, { plan: [{ id: 'L-101', grams: 8000 }] });
  const [a, b] = await Promise.all([
    http.submit('weigh', { id, lot: 'L-101', grams: 8000, at: 611, note: '东秤' }, 'weigh-a'),
    http.submit('weigh', { id, lot: 'L-101', grams: 8000, at: 611, note: '西秤' }, 'weigh-b'),
  ]);
  const accepted = [a, b].find(response => response.status === 201);
  const conflict = [a, b].find(response => response.status === 409);
  assert.ok(accepted);
  assert.ok(conflict);
  assert.equal((await conflict.json()).code, 'stock');
  const raw = await lots(http);
  assert.equal(raw.find(x => x.id === 'L-101').remaining, 5200);
  const run = await (await http.get('/v1/run/' + id)).json();
  assert.deepEqual(run.confirmed, [{ id: 'L-101', grams: 8000 }]);
  assert.equal(run.state, 'weighing');
  const floor = await (await http.get('/v1/floor')).json();
  assert.equal(floor.runs.length, 1);
  assert.equal(floor.runs[0].inputs, undefined);
});

test('公开最小接口的暂停和内部谱系导出使用同一笔上游异常', async t => {
  const http = await server(t);
  const id = await packedRun(http);
  const run = await (await http.get('/v1/run/' + id)).json();
  const test = await http.submit('test', { id, revision: run.revision, at: 616, inspected: 3,
    sample: 249, packGood: true, note: '内部成品抽样备注' }, 'test');
  assert.equal(test.status, 201);
  const tested = await test.json();
  const released = await http.submit('issue', { id, revision: tested.seq, at: 620, note: '内部负责人审批' }, 'issue');
  assert.equal(released.status, 201);
  const { code } = await released.json();
  const url = '/v1/trace/' + code;
  const before = await http.get(url);
  assert.equal(before.status, 200);
  assert.equal(before.headers.get('cache-control'), 'no-store');
  const label = await before.json();
  assert.equal(label.status, 'live');
  assert.equal(label.facts.weight, 6000);
  assert.equal(label.facts.origins.length, 2);
  const block = await review(http, 'L-101', 640, 91, '内部温度补检异常');
  assert.deepEqual(block.affected, [id]);
  const after = await (await http.get(url)).json();
  assert.equal(after.status, 'suspended');
  assert.deepEqual(after.facts, label.facts);
  assert.equal(after.digest, label.digest);
  assert.doesNotMatch(JSON.stringify(after), /内部温度|内部负责人|成品抽样备注/);
  const detail = await (await http.get('/v1/run/' + id)).json();
  assert.equal(detail.blockers[0].id, 'L-101');
  const graph = await (await http.get('/v1/run/' + id + '/graph')).json();
  assert.ok(graph.timeline.some(event => event.note === '内部温度补检异常' && event.affected));
  assert.ok(graph.timeline.some(event => event.type === 'weighed' && event.note === '东秤投料凭证'));
  const exported = await http.get('/v1/run/' + id + '/audit.csv');
  assert.match(exported.headers.get('content-disposition'), /attachment; filename="audit-P-/);
  assert.match(await exported.text(), /内部温度补检异常/);
});

test('明确拒绝不对应的路径、方法、请求媒体和过长正文', async t => {
  const http = await server(t);
  assert.equal((await http.get('/v1/work/review')).status, 405);
  assert.equal((await http.get('/v1/work/weigh')).status, 405);
  assert.equal((await http.get('/v1/trace/XT-AAAAAAAAAAAA')).status, 404);
  assert.equal((await http.get('/v1/trace/%2e%2e')).status, 404);
  assert.equal((await http.get('/v1/run/P-not-an-id')).status, 404);
  for (const [body, media, status, code] of [
    ['{}', 'text/plain', 415, 'content_type'],
    ['{bad', 'application/json', 400, 'json'],
    ['null', 'application/json', 400, 'json'],
    ['[]', 'application/json', 400, 'json'],
    [JSON.stringify({ note: 'a'.repeat(25000) }), 'application/json', 413, 'too_large'],
  ]) {
    const result = await fetch(http.origin + '/v1/work/pack', {
      method: 'POST', headers: { 'Content-Type': media }, body,
    });
    assert.equal(result.status, status);
    assert.equal((await result.json()).code, code);
  }
  assert.equal((await lots(http)).length, 7);
});

test('公开路由直接打开外壳，哈希资源可缓存但工位及流水数据不作为静态路径', async t => {
  const http = await server(t);
  await mkdir(join(http.root, 'assets'));
  await Promise.all([
    writeFile(join(http.root, 'index.html'), '<main>联名品牌</main>'),
    writeFile(join(http.root, 'sheet.css'), 'main { color: darkgreen }'),
    writeFile(join(http.root, 'assets/app-abc123.js'), 'export const a = 1;'),
    writeFile(join(http.root, 'assets/lineage-worker.js'), 'self.onmessage = () => {}'),
    writeFile(join(http.root, 'workshop.sqlite3'), 'event data'),
  ]);
  const page = await http.get('/trace/XT-A0123456BCDE');
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  assert.match(await page.text(), /联名品牌/);
  const css = await http.get('/sheet.css');
  assert.match(css.headers.get('content-type'), /^text\/css/);
  const chunk = await http.get('/assets/app-abc123.js');
  assert.match(chunk.headers.get('cache-control'), /immutable/);
  assert.equal(chunk.headers.get('x-content-type-options'), 'nosniff');
  const worker = await http.get('/assets/lineage-worker.js');
  assert.equal(worker.headers.get('cache-control'), 'no-cache');
  assert.equal((await http.get('/workshop.sqlite3')).status, 404);
});
