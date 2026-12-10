import { kilos, products } from '../plant/rules.js';
import { button, card, field, menu, message, node, number, plain, submitForm, title } from './dom.js';
import { apply, load } from './request.js';

function stockLine(lot) {
  const control = number('plan-' + lot.id, 0, lot.remaining, 0);
  return field(lot.id + ' ' + lot.source + ' · 可动 ' + kilos(lot.remaining), control);
}

export async function show({ signal }) {
  const { lots } = await load('inventory', signal);
  const accepted = lots.filter(lot => lot.state === 'accepted' && lot.remaining);
  const product = menu('product', Object.entries(products).map(([id, info]) => [id, info.name]));
  const sourceFields = node('div', { class: 'grid' });
  const label = plain('label', 48);
  const units = number('units', 1, 4000, 24);
  const kept = number('kept', 0, 500000, 1500);
  const loss = number('loss', 0, 100000, 500);
  const at = number('at', 0, 1439, 600);
  const figures = node('output', { class: 'message', 'aria-live': 'polite' });
  const notices = node('div', { 'aria-live': 'polite' });
  const save = button('开称建档', { type: 'submit' });
  const form = node('form', {},
    node('div', { class: 'grid' }, field('产品', product), field('批次名称', label), field('现场分钟', at),
      field('包装份数', units), field('副产留存量（克）', kept), field('过程损耗量（克）', loss)),
    node('h2', {}, '按配方计划用料（克）'), sourceFields, figures,
    node('div', { class: 'actions' }, save), notices);

  function plan(values) {
    const selected = [];
    for (const [name, value] of values) {
      if (!name.startsWith('plan-') || Number(value) <= 0) continue;
      selected.push({ id: name.slice(5), grams: Number(value) });
    }
    return selected;
  }

  function update() {
    const planned = plan(new FormData(form)).reduce((sum, item) => sum + item.grams, 0);
    const need = Number(units.value) * products[product.value].packGrams
      + Number(kept.value) + Number(loss.value);
    figures.textContent = '计划投入 ' + kilos(planned) + ' · 需要 ' + kilos(need) + ' · 差额 ' + kilos(planned - need);
  }

  function showSource() {
    const eligible = accepted.filter(lot => lot.product === product.value);
    sourceFields.replaceChildren(...eligible.map(stockLine));
    if (!eligible.length) sourceFields.append(message('该产品当前没有可用的已收检原料。'));
    save.disabled = !eligible.length;
    update();
  }

  product.addEventListener('change', showSource);
  form.addEventListener('input', update);
  showSource();

  submitForm(form, save, async values => {
    try {
      const result = await apply('begin', {
        label: values.get('label'), product: values.get('product'), at: Number(values.get('at')),
        units: Number(values.get('units')), kept: Number(values.get('kept')), loss: Number(values.get('loss')),
        plan: plan(values),
      });
      if (!signal.aborted) location.hash = 'run/' + result.entity;
    } catch (error) {
      if (!signal.aborted) notices.replaceChildren(message(error.message, true));
    }
  });

  return [title('记录加工', '先按配方开称建档，再到批次页逐秤确认投入。'), card(form)];
}
