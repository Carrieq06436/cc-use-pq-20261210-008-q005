import { clock, kilos, products } from '../plant/rules.js';
import { button, card, field, flag, link, menu, message, node, number, plain, submitForm, table, title } from './dom.js';
import { gates } from './gates.js';
import { apply, load } from './request.js';

function quantities(run) {
  return card(node('h2', {}, '分装实数'),
    node('p', {}, '投入 ' + kilos(run.total) + '，包装 ' + kilos(run.net) + '，副产留存 ' + kilos(run.kept)
      + '，过程损耗 ' + kilos(run.loss) + '。'),
    table('原料投入', ['原料', '来源', '称量'], run.inputs.map(input => [
      input.id, input.township + ' ' + input.source, kilos(input.grams),
    ])));
}

function evidence(run) {
  if (!run.weighLog?.length) return null;
  return card(node('h2', {}, '称重依据'),
    table('称重依据', ['分钟', '批次', '办理', '克数', '凭证'], run.weighLog.map(row => [
      clock(row.at), row.lot, row.back ? '退回仓库' : '投入本锅', kilos(row.grams), row.note,
    ])));
}

function sourceStatus(run) {
  const rows = run.sourceChecks.map(check => [
    check.id, flag(check.state), check.at == null ? '—' : clock(check.at), check.issues.join('，'),
  ]);
  return card(node('h2', {}, '当前上游收检'),
    run.blockers.length ? message('这些收检状态影响当前放行决定。', true) : null,
    table('当前原料状态', ['编号', '状态', '最近收检', '异常'], rows));
}

function inspection(run) {
  if (!run.test) return null;
  return card(node('h2', {}, '成品复核凭证'),
    node('p', {}, clock(run.test.at) + ' · 抽检 ' + run.test.inspected + ' 份 · 样包净重 ' + run.test.sample + ' 克'),
    node('p', {}, run.test.note),
    run.test.issues.length ? message(run.test.issues.join('，'), true) : null);
}

function detailed(run, signal) {
  const destination = node('div', { 'aria-live': 'polite' });
  const toggle = button('展开批次谱系', { class: 'secondary' });
  toggle.addEventListener('click', async () => {
    toggle.disabled = true;
    destination.replaceChildren(message('正在读取原料和产品的历史证据…'));
    try {
      const { explore } = await import('./lineage-pane.js');
      if (signal.aborted) return;
      await explore(destination, run.id, signal);
      if (!signal.aborted) toggle.remove();
    } catch (error) {
      if (!signal.aborted) destination.replaceChildren(message(error.message, true));
      toggle.disabled = false;
    }
  });
  return card(node('h2', {}, '流向和原始凭证'),
    node('div', { class: 'actions' }, toggle, link('下载台账 CSV', '/v1/run/' + run.id + '/audit.csv', 'action secondary')),
    destination);
}

function wire(context, result, send) {
  return async () => {
    try {
      await send();
      if (!context.signal.aborted) await context.refresh();
    } catch (error) {
      if (context.signal.aborted) return;
      const refresh = button('读取当前办理状态', { class: 'secondary' });
      refresh.addEventListener('click', context.refresh);
      result.replaceChildren(message(error.message, true), refresh);
    }
  };
}

function minuteField(run) {
  return number('at', run.lastAt, 1439, run.lastAt + (run.lastAt < 1439 ? 1 : 0));
}

function sheetTable(run) {
  return table('称重磅单', ['批次', '来源', '状态', '计划', '已确认', '待领', '仓内可动', '核对'], run.lines.map(line => {
    const conflict = line.lotState !== 'accepted' ? ['held', '暂停使用']
      : line.due > line.remaining ? ['stock', '仓内可动不足'] : null;
    return [
      line.id, line.township + ' ' + line.source, flag(line.lotState),
      line.planned ? kilos(line.planned) : '计划外', kilos(line.confirmed), kilos(line.due), kilos(line.remaining),
      conflict ? node('span', { class: 'conflict', 'data-conflict': conflict[0] }, conflict[1]) : '—',
    ];
  }));
}

function weighForm(run, context, shortage) {
  const eligible = run.stock.filter(lot => lot.state === 'accepted' && lot.remaining > 0);
  if (!eligible.length) {
    return card(node('h2', {}, '确认投入'), message('当前没有可接续称重的合格原料。', true));
  }
  const byId = new Map(eligible.map(lot => [lot.id, lot]));
  const dueOf = id => run.lines.find(line => line.id === id)?.due ?? 0;
  const lot = menu('lot', eligible.map(item => {
    const due = dueOf(item.id);
    return [item.id, item.id + ' ' + item.source + ' · 可动 ' + kilos(item.remaining)
      + (due ? ' · 待领 ' + kilos(due) : '')];
  }));
  const grams = number('grams', 1, 100000, 1);
  const at = minuteField(run);
  const note = plain('note', 120);
  const save = button('确认投入', { type: 'submit' });
  const result = node('div', { 'aria-live': 'polite' });
  function preset() {
    const current = byId.get(lot.value);
    grams.max = current.remaining;
    grams.value = Math.max(1, Math.min(dueOf(lot.value) || shortage, current.remaining));
  }
  lot.addEventListener('change', preset);
  const firstDue = run.lines.find(line => line.due > 0 && byId.has(line.id));
  if (firstDue) lot.value = firstDue.id;
  preset();
  const form = node('form', {},
    node('div', { class: 'grid' }, field('原料批次', lot), field('称量（克）', grams),
      field('现场分钟', at), field('称重凭证', note)),
    node('div', { class: 'actions' }, save), result);
  submitForm(form, save, wire(context, result, () => apply('weigh', {
    id: run.id, lot: lot.value, grams: Number(grams.value), at: Number(at.value), note: note.value,
  })));
  return card(node('h2', {}, '确认投入（过秤入斗）'), form);
}

function returnForm(run, context) {
  if (!run.confirmed.length) return null;
  const byId = new Map(run.confirmed.map(row => [row.id, row]));
  const lot = menu('lot', run.confirmed.map(row => [row.id, row.id + ' · 已确认 ' + kilos(row.grams)]));
  const grams = number('grams', 1, 100000, 1);
  const at = minuteField(run);
  const note = plain('note', 120);
  const save = button('登记退回', { type: 'submit' });
  const result = node('div', { 'aria-live': 'polite' });
  function preset() {
    const current = byId.get(lot.value);
    grams.max = current.grams;
    grams.value = current.grams;
  }
  lot.addEventListener('change', preset);
  preset();
  const form = node('form', {},
    node('div', { class: 'grid' }, field('退回批次', lot), field('退回量（克）', grams),
      field('现场分钟', at), field('退回凭证', note)),
    node('div', { class: 'actions' }, save), result);
  submitForm(form, save, wire(context, result, () => apply('return', {
    id: run.id, lot: lot.value, grams: Number(grams.value), at: Number(at.value), note: note.value,
  })));
  return card(node('h2', {}, '登记退回（实物回仓）'), form);
}

function packForm(run, context, shortage) {
  const at = minuteField(run);
  const save = button('登记分装', { type: 'submit' });
  const result = node('div', { 'aria-live': 'polite' });
  const blocked = run.blockers.length > 0;
  const balanced = shortage === 0 && run.confirmed.length > 0;
  save.disabled = blocked || !balanced;
  const form = node('form', {}, node('div', { class: 'grid' }, field('现场分钟', at)),
    node('div', { class: 'actions' }, save), result);
  submitForm(form, save, wire(context, result, () => apply('pack', {
    id: run.id, revision: run.revision, at: Number(at.value),
  })));
  return card(node('h2', {}, '登记分装'),
    blocked ? message('斗内原料收检异常，本锅不能继续按正常交接办理。可登记退回后改选合格原料。', true)
      : balanced ? message('已确认投入与需要量持平，可以分装。')
      : message('已确认投入与需要量尚有差额 ' + kilos(shortage) + '，请继续称重或登记退回。'),
    form);
}

function weighingPage(run, context) {
  const confirmed = run.confirmed.reduce((sum, row) => sum + row.grams, 0);
  const shortage = run.total - confirmed;
  const description = products[run.product].name + ' · ' + run.units + ' 包 · ' + clock(run.at) + ' 开称';
  return [
    title(run.label, description, flag(run.state)),
    card(node('h2', {}, '分装实数'),
      node('p', {}, '需要投入 ' + kilos(run.total) + '（包装净重 ' + kilos(run.net) + ' · 副产留存 '
        + kilos(run.kept) + ' · 过程损耗 ' + kilos(run.loss) + '）。'),
      node('p', {}, '已确认投入 ' + kilos(confirmed) + ' · 差额 ' + kilos(shortage) + '。')),
    card(node('h2', {}, '称重磅单'), sheetTable(run)),
    evidence(run),
    weighForm(run, context, shortage),
    returnForm(run, context),
    packForm(run, context, shortage),
    sourceStatus(run),
    detailed(run, context.signal),
  ].filter(Boolean);
}

export async function show(context) {
  const run = await load('run/' + context.key, context.signal);
  if (run.state === 'weighing') return weighingPage(run, context);
  const description = products[run.product].name + ' · ' + run.units + ' 包 · ' + clock(run.at) + ' 加工';
  const scan = run.tag ? card(
    node('h2', {}, '已印查询码'), link(run.tag, '/trace/' + run.tag),
    run.state === 'suspended' && message(run.stop.lot + ' 原料触发暂停。上游复检通过后还需确认恢复。', true))
    : null;
  return [
    title(run.label, description, flag(run.state)),
    quantities(run), evidence(run), inspection(run), sourceStatus(run), scan, ...gates(run, context), detailed(run, context.signal),
  ].filter(Boolean);
}
