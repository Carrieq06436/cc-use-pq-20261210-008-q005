import assert from 'node:assert/strict';
import { test } from 'node:test';
import { kilos, temperature, clock } from '../plant/rules.js';
import { begin, choose, desk, pack, prepare, recipe, review, sample, weigh } from './fixtures.js';

test('只允许完成收检并处于可用状态的原料参与开称', t => {
  const log = desk(t);
  assert.throws(() => begin(log, 'pending'), { code: 'source_hold' });
  assert.equal(log.board().length, 0);
  assert.equal(choose(log, 'L-101').remaining, 13200);
  review(log, 'L-101', { sealed: false, measured: 20 });
  assert.equal(choose(log, 'L-101').state, 'held');
  assert.match(choose(log, 'L-101').review.issues.join(), /封签异常/);
  assert.throws(() => begin(log, 'hold'), { code: 'source_hold' });
  assert.equal(log.history().filter(row => row.type === 'scaled').length, 0);
  assert.throws(() => review(log, 'L-101', { at: 450 }), { code: 'chronology' });
  assert.equal(choose(log, 'L-101').review.at, 515);
});

test('按产品分别应用模拟原料上限，阈值等号允许、下一单位暂停', t => {
  const log = desk(t);
  review(log, 'L-101', { measured: 80, note: '梨的到货温度刚好' });
  review(log, 'L-201', { measured: 65, note: '梅的到货温度刚好' });
  assert.equal(choose(log, 'L-101').state, 'accepted');
  assert.equal(choose(log, 'L-201').state, 'accepted');
  review(log, 'L-201', { measured: 66, at: 540, note: '稍有升温' });
  assert.equal(choose(log, 'L-201').state, 'held');
  assert.equal(choose(log, 'L-101').state, 'accepted');
  assert.match(choose(log, 'L-201').review.issues[0], /上限/);
  assert.equal(temperature(66), '6.6 ℃');
  assert.equal(clock(540), '09:00');
});

test('开称按整数克守恒校验配方，任一条件失败均不建档', t => {
  const log = prepare(desk(t));
  const cases = [
    [{ kept: 1499 }, 'mass_balance'],
    [{ kept: 0, loss: 2000 }, 'yield_limit'],
    [{ loss: -1 }, 'range'],
    [{ units: 23.5 }, 'range'],
    [{ plan: [{ id: 'L-101', grams: 5000 }, { id: 'L-101', grams: 3000 }] }, 'duplicates'],
    [{ plan: [{ id: 'L-101', grams: 13201 }] }, 'stock'],
    [{ plan: [] }, 'inputs'],
    [{ label: '  \n' }, 'text'],
    [{ at: 499 }, 'chronology'],
    [{ product: 'hasOwnProperty' }, 'product'],
  ];
  for (const [index, [changes, expected]] of cases.entries()) {
    assert.throws(() => begin(log, 'failed-' + index, changes), { code: expected });
    assert.equal(log.board().length, 0);
    assert.equal(choose(log, 'L-101').remaining, 13200);
    assert.equal(choose(log, 'L-102').remaining, 9600);
  }
  assert.throws(() => begin(log, 'wrong-fruit', { plan: [{ id: 'L-203', grams: 10 }] }), { code: 'product_mismatch' });
});

test('两台秤接续同一锅，确认即扣可动余量，另一锅只能领真正可动部分', t => {
  const log = prepare(desk(t));
  const id = begin(log, 'begin-a');
  weigh(log, id, 'L-101', 5000, { at: 601, note: '东秤投料凭证' });
  assert.equal(choose(log, 'L-101').remaining, 8200);
  assert.deepEqual(choose(log, 'L-101').allocations, [
    { id, label: '青桥一号', grams: 5000, status: 'weighing', printed: false },
  ]);
  assert.throws(() => begin(log, 'begin-over', {
    label: '超领试装', plan: [{ id: 'L-101', grams: 8201 }],
  }), { code: 'stock' });
  const other = begin(log, 'begin-b', {
    label: '西坡二锅', at: 602, plan: [{ id: 'L-101', grams: 8000 }],
  });
  weigh(log, other, 'L-101', 8000, { at: 603, note: '二锅领料凭证' });
  assert.equal(choose(log, 'L-101').remaining, 200);
  weigh(log, id, 'L-102', 3000, { at: 604, note: '西秤投料凭证' });
  const result = log.apply('pack', 'pack-a', { id, revision: log.run(id).revision, at: 610 });
  assert.equal(result.state, 'prepared');
  const row = log.run(id);
  assert.deepEqual(row.inputs.map(input => [input.id, input.grams]), [['L-101', 5000], ['L-102', 3000]]);
  assert.equal(row.total, 8000);
  assert.equal(row.net, 6000);
  assert.equal(choose(log, 'L-102').remaining, 6600);
  assert.equal(kilos(row.total), '8 kg');
});

test('无关批次改动不让已确认实数失效，相关批次复检合格同样保留', t => {
  const log = prepare(desk(t));
  const id = begin(log, 'begin-a');
  weigh(log, id, 'L-101', 5000, { at: 601 });
  review(log, 'L-201', { at: 602, note: '无关梅脯批次收检' });
  review(log, 'L-103', { at: 603, note: '无关梨批次收检' });
  weigh(log, id, 'L-102', 3000, { at: 604 });
  const first = log.apply('pack', 'pack-a', { id, revision: log.run(id).revision, at: 610 });
  assert.equal(first.state, 'prepared');
  assert.deepEqual(log.run(id).inputs.map(input => input.id), ['L-101', 'L-102']);
  const second = begin(log, 'begin-c', {
    label: '三锅', at: 620, units: 18, kept: 1100, loss: 400, plan: [{ id: 'L-102', grams: 6000 }],
  });
  weigh(log, second, 'L-102', 6000, { at: 621 });
  review(log, 'L-102', { at: 622, measured: 63, note: '河岔例行复检' });
  assert.equal(choose(log, 'L-102').state, 'accepted');
  assert.deepEqual(log.run(second).confirmed, [{ id: 'L-102', grams: 6000 }]);
  const done = log.apply('pack', 'pack-c', { id: second, revision: log.run(second).revision, at: 625 });
  assert.equal(done.state, 'prepared');
  assert.equal(choose(log, 'L-102').remaining, 600);
});

test('封签疑问保留已投入实数但阻断交接，退回后改选合格原料仍逐项对上', t => {
  const log = prepare(desk(t));
  review(log, 'L-103', { at: 506, note: '白石原料表' });
  const id = begin(log, 'begin-a');
  weigh(log, id, 'L-101', 5000, { at: 601, note: '东秤投料凭证' });
  weigh(log, id, 'L-102', 3000, { at: 602, note: '西秤投料凭证' });
  review(log, 'L-101', { at: 606, sealed: false, note: '现场复核封签存疑' });
  assert.equal(choose(log, 'L-101').state, 'held');
  const view = log.run(id);
  assert.deepEqual(view.confirmed, [{ id: 'L-101', grams: 5000 }, { id: 'L-102', grams: 3000 }]);
  assert.deepEqual(view.blockers.map(item => item.id), ['L-101']);
  assert.throws(() => log.apply('pack', 'pack-held', { id, revision: view.revision, at: 610 }),
    { code: 'source_hold' });
  assert.ok(log.history().some(event => event.type === 'weighed' && event.body.lot === 'L-101'));
  log.apply('return', 'return-a', { id, lot: 'L-101', grams: 5000, at: 612, note: '存疑原料回仓待检' });
  assert.equal(choose(log, 'L-101').remaining, 13200);
  weigh(log, id, 'L-103', 5000, { at: 613, note: '改用白石合格原料' });
  const result = log.apply('pack', 'pack-a', { id, revision: log.run(id).revision, at: 615 });
  assert.equal(result.state, 'prepared');
  assert.deepEqual(log.run(id).inputs.map(input => [input.id, input.grams]),
    [['L-102', 3000], ['L-103', 5000]]);
});

test('实际退回先确认回仓再被另一锅领用，投入不少记也不双扣', t => {
  const log = prepare(desk(t));
  const id = begin(log, 'begin-a');
  weigh(log, id, 'L-101', 5000, { at: 601 });
  weigh(log, id, 'L-102', 3000, { at: 602 });
  log.apply('return', 'return-1', { id, lot: 'L-102', grams: 1000, at: 603, note: '回仓复核凭证' });
  assert.equal(choose(log, 'L-102').remaining, 7600);
  assert.throws(() => log.apply('return', 'return-2', { id, lot: 'L-102', grams: 2001, at: 604, note: '超退' }),
    { code: 'return_excess' });
  const other = begin(log, 'begin-b', {
    label: '二锅', at: 605, units: 20, kept: 1100, loss: 500, plan: [{ id: 'L-102', grams: 6600 }],
  });
  weigh(log, other, 'L-102', 6600, { at: 606, note: '二锅领用退回料' });
  assert.equal(choose(log, 'L-102').remaining, 1000);
  weigh(log, id, 'L-102', 1000, { at: 607, note: '补足差额' });
  log.apply('pack', 'pack-a', { id, revision: log.run(id).revision, at: 610 });
  assert.equal(log.run(id).state, 'prepared');
  assert.equal(choose(log, 'L-102').remaining, 0);
  const events = log.history();
  assert.equal(events.filter(event => event.type === 'weighed' && event.body.id === id).length, 3);
  assert.equal(events.filter(event => event.type === 'returned').length, 1);
  const graph = log.graph(id);
  assert.ok(graph.timeline.some(row => row.type === 'returned' && row.note === '回仓复核凭证'));
});

test('称量与分装的逐项校验，分装后不能再改动本锅称重', t => {
  const log = prepare(desk(t));
  const id = begin(log, 'begin-a');
  assert.throws(() => weigh(log, id, 'L-104', 100, { at: 601 }), { code: 'source_hold' });
  review(log, 'L-201', { at: 606 });
  assert.throws(() => weigh(log, id, 'L-201', 100, { at: 607 }), { code: 'product_mismatch' });
  assert.throws(() => weigh(log, id, 'L-101', 13201, { at: 607 }), { code: 'stock' });
  weigh(log, id, 'L-101', 5000, { at: 608 });
  assert.throws(() => weigh(log, id, 'L-102', 3000, { at: 607 }), { code: 'chronology' });
  assert.throws(() => log.apply('pack', 'early', { id, revision: log.run(id).revision, at: 609 }),
    { code: 'mass_balance' });
  weigh(log, id, 'L-102', 1500, { at: 609 });
  weigh(log, id, 'L-102', 1500, { at: 610 });
  assert.deepEqual(log.run(id).confirmed, [{ id: 'L-101', grams: 5000 }, { id: 'L-102', grams: 3000 }]);
  assert.throws(() => sample(log, id, { at: 610 }), { code: 'state' });
  log.apply('pack', 'pack-a', { id, revision: log.run(id).revision, at: 611 });
  assert.throws(() => weigh(log, id, 'L-101', 1, { at: 612 }), { code: 'state' });
  assert.throws(() => log.apply('return', 'late-return', { id, lot: 'L-101', grams: 1, at: 612, note: 'x' }),
    { code: 'state' });
  assert.throws(() => log.apply('pack', 'pack-b', { id, revision: 1, at: 612 }), { code: 'revision' });
});

test('同一操作号重放保留原回执，失败称重不占号', t => {
  const log = prepare(desk(t));
  const id = begin(log, 'begin-a');
  const first = weigh(log, id, 'L-101', 5000, { at: 601 });
  const token = 'weigh-' + id + '-L-101-5000-601';
  const replayed = log.apply('weigh', token, { id, lot: 'L-101', grams: 5000, at: 601, note: 'L-101 投料凭证' });
  assert.deepEqual(replayed, first);
  assert.equal(log.history().filter(event => event.type === 'weighed').length, 1);
  assert.throws(() => log.apply('weigh', 'retry-token', { id, lot: 'L-101', grams: 99999, at: 602, note: '超量' }),
    { code: 'stock' });
  const continued = log.apply('weigh', 'retry-token', { id, lot: 'L-102', grams: 3000, at: 602, note: '西秤凭证' });
  assert.equal(continued.state, 'weighing');
  assert.equal(choose(log, 'L-101').remaining, 8200);
  assert.equal(choose(log, 'L-102').remaining, 6600);
});

test('加工按整数克守恒，分开保存包装净重、副产和工艺损耗', t => {
  const log = prepare(desk(t));
  const id = pack(log);
  const row = log.run(id);
  assert.equal(row.product, 'pear');
  assert.equal(row.total, 8000);
  assert.equal(row.net, 6000);
  assert.equal(row.kept, 1500);
  assert.equal(row.loss, 500);
  assert.equal(row.inputs.length, 2);
  assert.deepEqual(row.checks.map(check => check.review.at), [505, 507]);
  assert.equal(choose(log, 'L-101').remaining, 8200);
  assert.equal(choose(log, 'L-102').remaining, 6600);
  assert.deepEqual(choose(log, 'L-101').allocations, [{
    id, label: '青桥一号', grams: 5000, status: 'prepared', printed: false,
  }]);
  assert.equal(row.weighLog.length, 2);
});

test('成品抽样可失败后再经处理复核，保留两次互相独立的证据', t => {
  const log = prepare(desk(t));
  const id = pack(log);
  assert.throws(() => sample(log, id, { inspected: 25 }), { code: 'range' });
  assert.equal(log.run(id).state, 'prepared');
  const bad = sample(log, id, { sample: 241, packGood: false, note: '发现单包低重且封装异常' });
  assert.equal(bad.state, 'failed');
  assert.equal(log.run(id).test.issues.length, 2);
  assert.throws(() => sample(log, id, { at: 598 }), { code: 'chronology' });
  const next = sample(log, id, { at: 614, sample: 242, note: '重称合格' });
  assert.equal(next.state, 'checked');
  assert.equal(log.run(id).test.issues.length, 0);
  const timeline = log.graph(id).timeline.filter(event => event.type === 'tested');
  assert.deepEqual(timeline.map(event => event.note), ['发现单包低重且封装异常', '重称合格']);
  assert.deepEqual(timeline.map(event => event.issues.length), [2, 0]);
});
