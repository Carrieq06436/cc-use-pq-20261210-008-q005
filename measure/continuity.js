import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { workshop } from '../service.js';
import { launch, session } from './capture.js';
import { largestShift } from './aggregate.js';
import { present } from './operations.js';

const TRANSFER_LIMIT = 18 * 1024;
const CLS_LIMIT = 0.10;

async function api(origin, action, body, token) {
  const res = await fetch(origin + '/v1/work/' + action, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Operation-Id': token },
    body: JSON.stringify(body),
  });
  const payload = await res.json();
  assert.equal(res.status, 201, action + ' 失败：' + JSON.stringify(payload));
  return payload;
}

async function review(origin, id, at, note, sealed = true, measured = 62) {
  const lots = (await (await fetch(origin + '/v1/inventory')).json()).lots;
  const lot = lots.find(row => row.id === id);
  return api(origin, 'review', { id, revision: lot.revision, at, measured, sealed, note },
    'continuity-review-' + id + '-' + lot.revision);
}

async function remaining(origin, id) {
  const lots = (await (await fetch(origin + '/v1/inventory')).json()).lots;
  return lots.find(row => row.id === id).remaining;
}

function sheetRow(page, id) {
  return page.getByRole('table', { name: '称重磅单' }).getByRole('row').filter({ hasText: id });
}

async function openRun(page, label) {
  await page.getByRole('navigation', { name: '工位' }).getByRole('link', { name: '加工批次', exact: true }).click();
  await present(page, '加工批次');
  await page.getByRole('link', { name: label }).click();
  await present(page, label);
}

const browser = await launch();
const server = workshop({ root: resolve('dist/split') });
await new Promise(done => server.listen(0, '127.0.0.1', done));
const origin = 'http://127.0.0.1:' + server.address().port;
const staff = await session(browser, true);
const page = staff.page;
try {
  // 布置：收检合格、两锅开称、东秤已投料、另一锅领走余量（接口直达，不计入页面测量）
  await review(origin, 'L-101', 505, '北坡收货凭证', true, 61);
  await review(origin, 'L-102', 507, '河岔收货凭证', true, 60);
  await review(origin, 'L-103', 509, '白石收货凭证', true, 62);
  await review(origin, 'L-104', 511, '同顺收货凭证', true, 63);
  const potA = (await api(origin, 'begin', {
    product: 'pear', label: '东坡头锅', at: 540, units: 24, kept: 1500, loss: 500,
    plan: [{ id: 'L-101', grams: 5000 }, { id: 'L-102', grams: 3000 }],
  }, 'continuity-begin-a')).entity;
  await api(origin, 'weigh', { id: potA, lot: 'L-101', grams: 5000, at: 550, note: '东秤投料凭证' }, 'continuity-weigh-a1');
  const potB = (await api(origin, 'begin', {
    product: 'pear', label: '西坡二锅', at: 545, units: 24, kept: 1500, loss: 500,
    plan: [{ id: 'L-102', grams: 8000 }],
  }, 'continuity-begin-b')).entity;
  await api(origin, 'weigh', { id: potB, lot: 'L-102', grams: 8000, at: 555, note: '二锅领料凭证' }, 'continuity-weigh-b1');
  assert.equal(await remaining(origin, 'L-102'), 1600);

  await staff.observePhase('冷进称重作业', async () => {
    await page.goto(origin + '/#run/' + potA);
    await present(page, '东坡头锅');
    await page.locator('.section-title [data-state=weighing]').waitFor();
    assert.match(await sheetRow(page, 'L-101').innerText(), /5 kg/, '东秤已过秤实数应在页面找回');
    const shortage = sheetRow(page, 'L-102');
    assert.match(await shortage.innerText(), /待领|3 kg/);
    assert.match(await shortage.innerText(), /仓内可动不足/, '冲突项应可辨认');
    assert.equal(await shortage.locator('[data-conflict=stock]').count(), 1);
    assert.equal(await page.getByLabel('原料批次').inputValue(), 'L-102', '第一项未完成用料应可填写');
    const grams = page.getByLabel('称量（克）');
    assert.ok(await grams.isEnabled());
    assert.equal(await grams.inputValue(), '1600', '预填不应超过真正可动余量');
  }, true);

  await staff.observePhase('改选合格原料接续称重', async () => {
    await review(origin, 'L-201', 600, '无关梅脯批次补检');
    const control = page.getByRole('button', { name: '确认投入' });
    const form = page.locator('form').filter({ has: control });
    await form.getByLabel('原料批次').selectOption('L-103');
    assert.equal(await form.getByLabel('称量（克）').inputValue(), '3000', '改选后按整锅缺口预填');
    await form.getByLabel('称重凭证').fill('西秤复核凭证');
    await form.getByLabel('现场分钟').fill('605');
    await control.click();
    await sheetRow(page, 'L-103').waitFor();
    await present(page, '东坡头锅');
    const switched = sheetRow(page, 'L-103');
    assert.match(await switched.innerText(), /3 kg/);
    assert.match(await switched.innerText(), /15\.2 kg/, '领料后仓内可动应立即减少');
    assert.equal(await switched.locator('[data-conflict]').count(), 0);
    const basis = await page.getByRole('table', { name: '称重依据' }).innerText();
    assert.match(basis, /东秤投料凭证/);
    assert.match(basis, /西秤复核凭证/);
    assert.match(await sheetRow(page, 'L-102').innerText(), /仓内可动不足/, '冲突项仍应保留辨认');
  });

  await staff.observePhase('分装交接逐项对上', async () => {
    const control = page.getByRole('button', { name: '登记分装' });
    assert.ok(await control.isEnabled(), '持平且无阻断时应可分装');
    const form = page.locator('form').filter({ has: control });
    await form.getByLabel('现场分钟').fill('615');
    await control.click();
    await page.locator('.section-title [data-state=prepared]').waitFor();
    await present(page, '东坡头锅');
    const inputs = await page.getByRole('table', { name: '原料投入' }).innerText();
    assert.match(inputs, /L-101[\s\S]*5 kg/);
    assert.match(inputs, /L-103[\s\S]*3 kg/);
    assert.ok(!inputs.includes('L-102'), '被改选的批次不应进入分装实数');
    const basis = await page.getByRole('table', { name: '称重依据' }).innerText();
    assert.match(basis, /西秤复核凭证/, '分装前的称重依据应保留可查');
  });

  await staff.observePhase('换锅找回已确认实数', async () => {
    await openRun(page, '西坡二锅');
    await page.locator('.section-title [data-state=weighing]').waitFor();
    assert.match(await sheetRow(page, 'L-102').innerText(), /8 kg/, '另一锅已确认实数应可找回');
    await openRun(page, '东坡头锅');
    await page.locator('.section-title [data-state=prepared]').waitFor();
    assert.match(await page.getByRole('table', { name: '原料投入' }).innerText(), /L-101/);
  });

  await staff.observePhase('封签疑问阻断交接', async () => {
    await review(origin, 'L-102', 640, '河岔封签复核存疑', false);
    await openRun(page, '西坡二锅');
    assert.match(await sheetRow(page, 'L-102').innerText(), /8 kg/, '已投入记录仍是实数');
    assert.equal(await sheetRow(page, 'L-102').locator('[data-conflict=held]').count(), 1);
    assert.match(await page.locator('main').innerText(), /不能继续按正常交接办理/);
    assert.ok(await page.getByRole('button', { name: '登记分装' }).isDisabled());
  });

  await staff.observePhase('实物退回与另一锅领用', async () => {
    const control = page.getByRole('button', { name: '登记退回' });
    const form = page.locator('form').filter({ has: control });
    assert.equal(await form.getByLabel('退回批次').inputValue(), 'L-102');
    assert.equal(await form.getByLabel('退回量（克）').inputValue(), '8000');
    await form.getByLabel('现场分钟').fill('650');
    await form.getByLabel('退回凭证').fill('斗内余料回仓复核凭证');
    await control.click();
    await page.locator('main').filter({ hasText: '已确认投入 0 kg' }).waitFor();
    await present(page, '西坡二锅');
    assert.match(await page.locator('main').innerText(), /已确认投入 0 kg/);
    assert.match(await sheetRow(page, 'L-102').innerText(), /9\.6 kg/, '退回部分应回到仓内可动');
    await review(origin, 'L-102', 660, '回仓复检合格', true, 62);
    assert.equal(await remaining(origin, 'L-102'), 9600, '同一量不能被扣两次');
    const potD = (await api(origin, 'begin', {
      product: 'pear', label: '南坡三锅', at: 665, units: 12, kept: 700, loss: 300,
      plan: [{ id: 'L-102', grams: 4000 }],
    }, 'continuity-begin-d')).entity;
    await api(origin, 'weigh', { id: potD, lot: 'L-102', grams: 4000, at: 670, note: '三锅领用退回料' }, 'continuity-weigh-d1');
    assert.equal(await remaining(origin, 'L-102'), 5600, '另一锅只能领到真正回仓的部分');
    const graph = await (await fetch(origin + '/v1/run/' + potB + '/graph')).json();
    assert.ok(graph.timeline.some(row => row.type === 'weighed' && row.note === '二锅领料凭证'), '投入不能少记');
    assert.ok(graph.timeline.some(row => row.type === 'returned' && row.note === '斗内余料回仓复核凭证'), '退回不能少记');
    assert.equal(await remaining(origin, 'L-101'), 8200);
    assert.equal(await remaining(origin, 'L-103'), 15200);
  });

  const report = await staff.report();
  assert.deepEqual(report.errors, []);
  const cold = report.phases[0];
  const transferred = cold.scripts.transfer + cold.data.transfer;
  assert.ok(transferred <= TRANSFER_LIMIT,
    '冷进作业脚本与接口实际传输 ' + transferred + ' 超过上限 ' + TRANSFER_LIMIT);
  for (const phase of report.phases) {
    assert.ok(phase.layoutShift <= CLS_LIMIT, phase.name + ' 布局位移 ' + phase.layoutShift + ' 超过 ' + CLS_LIMIT);
    assert.ok(!phase.overflow, phase.name + ' 出现横向溢出');
  }
  const shifts = await page.evaluate(() => window.tracePerformance.shift);
  const windowShift = largestShift(shifts);
  assert.ok(windowShift <= CLS_LIMIT, '整个窗口 CLS ' + windowShift + ' 超过 ' + CLS_LIMIT);
  console.log(JSON.stringify({
    chromium: browser.version(),
    narrow: { width: 390, height: 844, latencyMs: 64, download: 520000, cpu: 3 },
    coldTransfer: { bytes: transferred, limit: TRANSFER_LIMIT, scripts: cold.scripts, data: cold.data },
    cls: { window: windowShift, limit: CLS_LIMIT },
    waterfall: report.phases.map(phase => ({
      name: phase.name, elapsedMs: phase.elapsedMs, layoutShift: phase.layoutShift,
      resources: [...phase.scripts.items, ...phase.data.items]
        .map(item => ({ path: item.path, start: item.start, duration: item.duration, transfer: item.transfer }))
        .sort((a, b) => a.start - b.start),
    })),
    coverage: report.coverage,
  }, null, 2));
} finally {
  await staff.stop();
  await new Promise(done => { server.closeAllConnections(); server.close(done); });
  await browser.close();
}
