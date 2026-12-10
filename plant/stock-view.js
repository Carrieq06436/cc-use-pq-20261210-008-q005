import { committed } from './projection.js';

export function intakeSummary(state) {
  const usage = new Map();
  for (const run of state.runs.values()) {
    for (const input of committed(run)) {
      const descendants = usage.get(input.id) ?? [];
      descendants.push({
        id: run.id, label: run.label, grams: input.grams,
        status: run.state, printed: Boolean(run.tag),
      });
      usage.set(input.id, descendants);
    }
  }
  return [...state.lots.values()].map(lot => ({
    ...lot, allocations: (usage.get(lot.id) ?? []).reverse(),
  }));
}

export function workOrder(state, run) {
  const inputs = committed(run);
  const sourceChecks = inputs.map(input => {
    const lot = state.lots.get(input.id);
    return {
      id: lot.id, state: lot.state,
      at: lot.review?.at, issues: lot.review?.issues ?? [],
    };
  });
  const blockers = sourceChecks.filter(item => item.state !== 'accepted');
  const order = { ...run, sourceChecks, blockers };
  if (run.state !== 'weighing') return order;
  const lines = new Map();
  for (const planned of run.plan) lines.set(planned.id, { id: planned.id, planned: planned.grams, confirmed: 0 });
  for (const row of run.confirmed) {
    const line = lines.get(row.id) ?? { id: row.id, planned: 0, confirmed: 0 };
    line.confirmed = row.grams;
    lines.set(row.id, line);
  }
  order.lines = [...lines.values()].map(line => {
    const lot = state.lots.get(line.id);
    return {
      ...line, source: lot.source, township: lot.township,
      remaining: lot.remaining, lotState: lot.state,
      due: Math.max(0, line.planned - line.confirmed),
    };
  });
  order.stock = [...state.lots.values()]
    .filter(lot => lot.product === run.product)
    .map(lot => ({
      id: lot.id, source: lot.source, township: lot.township,
      remaining: lot.remaining, state: lot.state,
    }));
  return order;
}
