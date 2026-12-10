import { randomUUID } from 'node:crypto';
import { current, demand, find, integer, text, time } from './errors.js';
import { acceptedInputs } from './intake.js';
import { products } from './rules.js';

function recipe(state, entries, product, at) {
  demand(Array.isArray(entries) && entries.length >= 1 && entries.length <= 12, 'inputs', '选择 1 至 12 个原料批次');
  const used = new Set();
  return entries.map(entry => {
    demand(entry && typeof entry === 'object', 'inputs', '原料行格式错误');
    const lot = find(state.lots, entry.id);
    demand(!used.has(lot.id), 'duplicates', '同一原料只能填写一次');
    used.add(lot.id);
    demand(lot.product === product, 'product_mismatch', '原料与加工产品不匹配');
    demand(lot.state === 'accepted', 'source_hold', '上游原料仍需收检或已暂停使用', 409, { lot: lot.id });
    demand(at >= lot.review.at, 'chronology', '开称不得早于该批次最新收检');
    const grams = integer(entry.grams, '计划用量（克）', 1, 100000);
    demand(grams <= lot.remaining, 'stock', '原料余量不足', 409, { lot: lot.id, remaining: lot.remaining });
    return { id: lot.id, grams };
  });
}

function balance(total, net, kept, loss) {
  demand(net + kept + loss === total, 'mass_balance', '投入应等于包装净重、副产留存和过程损耗之和',
    422, { total, net, kept, loss, deviation: total - net - kept - loss });
}

export function beginRun(state, input) {
  const product = input.product;
  demand(Object.hasOwn(products, product), 'product', '请选择加工产品');
  const rule = products[product];
  const at = time(input.at);
  const plan = recipe(state, input.plan, product, at);
  const label = text(input.label, '分装批次名称', 48);
  const units = integer(input.units, '份数', 1, 4000);
  const kept = integer(input.kept, '副产留存量（克）', 0, 500000);
  const loss = integer(input.loss, '过程损耗量（克）', 0, 100000);
  const net = units * rule.packGrams;
  const total = plan.reduce((sum, row) => sum + row.grams, 0);
  balance(total, net, kept, loss);
  demand(loss * 1000 <= total * rule.lossPermille, 'yield_limit', '过程损耗超出演练工艺允许的比例', 422);
  return {
    type: 'scaled',
    body: { id: 'P-' + randomUUID(), product, label, at, units, kept, loss, net, total, plan },
  };
}

function weighing(state, id) {
  const run = find(state.runs, id);
  demand(run.state === 'weighing', 'state', '该批次当前不在称重阶段', 409);
  return run;
}

export function weighRun(state, input) {
  const run = weighing(state, input.id);
  const lot = find(state.lots, input.lot);
  demand(lot.product === run.product, 'product_mismatch', '原料与加工产品不匹配');
  const at = time(input.at);
  demand(at >= run.lastAt, 'chronology', '称重时间不得早于本锅最新记录');
  const note = text(input.note, '称重凭证');
  demand(lot.state === 'accepted', 'source_hold', '上游原料仍需收检或已暂停使用', 409, { lot: lot.id });
  demand(at >= lot.review.at, 'chronology', '称重不得早于该批次最新收检');
  const grams = integer(input.grams, '称量（克）', 1, 100000);
  demand(grams <= lot.remaining, 'stock', '原料余量不足', 409, { lot: lot.id, remaining: lot.remaining });
  return { type: 'weighed', body: { id: run.id, lot: lot.id, grams, at, note } };
}

export function returnRun(state, input) {
  const run = weighing(state, input.id);
  const lot = find(state.lots, input.lot);
  const at = time(input.at);
  demand(at >= run.lastAt, 'chronology', '退回时间不得早于本锅最新记录');
  const note = text(input.note, '退回凭证');
  const grams = integer(input.grams, '退回量（克）', 1, 100000);
  const line = run.confirmed.find(row => row.id === lot.id);
  demand(line && grams <= line.grams, 'return_excess', '退回数量超过本锅已确认投入', 409,
    { lot: lot.id, confirmed: line ? line.grams : 0 });
  return { type: 'returned', body: { id: run.id, lot: lot.id, grams, at, note } };
}

export function packRun(state, input) {
  const run = find(state.runs, input.id);
  current(run, input.revision);
  demand(run.state === 'weighing', 'state', '该批次当前不在称重阶段', 409);
  const at = time(input.at);
  demand(at >= run.lastAt, 'chronology', '分装时间不得早于本锅最新记录');
  demand(run.confirmed.length >= 1, 'inputs', '尚无已确认投入的原料');
  const total = run.confirmed.reduce((sum, row) => sum + row.grams, 0);
  balance(total, run.net, run.kept, run.loss);
  const checks = acceptedInputs(state, run.confirmed, at);
  const inputs = run.confirmed.map(row => {
    const lot = state.lots.get(row.id);
    return { id: row.id, grams: row.grams, source: lot.source, township: lot.township };
  });
  return { type: 'packed', body: { id: run.id, at, inputs, checks } };
}

export function testRun(state, input) {
  const run = find(state.runs, input.id);
  current(run, input.revision);
  demand(run.state !== 'weighing', 'state', '称重中的批次尚不能登记成品复核', 409);
  demand(['prepared', 'failed', 'checked'].includes(run.state),
    'already_issued', '已印码批次须使用流通处置入口', 409);
  const at = time(input.at);
  demand(at >= run.lastAt, 'chronology', '复核时间不得早于分装或前次复核');
  const sample = integer(input.sample, '抽样单包净重', 1, 1000);
  const inspected = integer(input.inspected, '抽样份数', 1, run.units);
  const note = text(input.note, '台秤与封装凭证');
  demand(typeof input.packGood === 'boolean', 'sample_pack', '请核验包装完整性');
  const { packGrams, tolerance } = products[run.product];
  const issues = [];
  if (!input.packGood) issues.push('样包封装异常');
  if (Math.abs(sample - packGrams) > tolerance) issues.push('样包净重超出允许偏差');
  return { type: 'tested', body: { id: run.id, at, sample, inspected, packGood: input.packGood, note, issues } };
}
