import { createLog } from '../plant/logbook.js';

export function desk(t, path = ':memory:') {
  const log = createLog(path);
  t.after(() => log.close());
  return log;
}

export function choose(log, id) {
  return log.lots().find(lot => lot.id === id);
}

export function review(log, id, options = {}) {
  const payload = {
    id, revision: choose(log, id).revision, at: 515, measured: 65, sealed: true, note: id + ' 原料登记',
    ...options,
  };
  return log.apply('review', 'review-' + id + '-' + payload.revision, payload);
}

export function prepare(log) {
  review(log, 'L-101', { at: 505, note: '北坡原料表' });
  review(log, 'L-102', { at: 507, note: '河岔原料表' });
  return log;
}

export function recipe(overrides = {}) {
  return {
    product: 'pear', label: '青桥一号', at: 600, units: 24, kept: 1500, loss: 500,
    plan: [
      { id: 'L-101', grams: 5000 },
      { id: 'L-102', grams: 3000 },
    ],
    ...overrides,
  };
}

export function begin(log, token = 'begin-first', overrides = {}) {
  return log.apply('begin', token, recipe(overrides)).entity;
}

export function weigh(log, id, lot, grams, options = {}) {
  const payload = { id, lot, grams, at: 605, note: lot + ' 投料凭证', ...options };
  return log.apply('weigh', 'weigh-' + id + '-' + lot + '-' + grams + '-' + payload.at, payload);
}

export function pack(log, token = 'first-pack', overrides = {}) {
  const id = begin(log, token + '-begin', overrides);
  for (const line of recipe(overrides).plan) weigh(log, id, line.id, line.grams);
  const revision = log.run(id).revision;
  return log.apply('pack', token, { id, revision, at: 610 }).entity;
}

export function sample(log, id, options = {}) {
  const payload = {
    id, at: 610, revision: log.run(id).revision, inspected: 3, sample: 250, packGood: true,
    note: '分装台抽样记录', ...options,
  };
  return log.apply('test', 'sample-' + id + '-' + payload.revision, payload);
}

export function action(log, id, name, at, note = '批次确认') {
  const revision = log.run(id).revision;
  return log.apply(name, name + '-' + id + '-' + revision, { id, at, revision, note });
}

export function printed(log, token, opts) {
  const id = pack(log, token, opts);
  sample(log, id);
  const { code } = action(log, id, 'issue', 620);
  return { code, id };
}
