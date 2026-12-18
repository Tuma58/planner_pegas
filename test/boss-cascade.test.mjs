import test from 'node:test';
import assert from 'node:assert/strict';
import { renderBoss } from '../public/assets/boss.js';
import { emptyHours, ratios } from '../src/report-hours.mjs';

test('Отчёт руководителя показывает прочерк без базы и отклонение при реальном нуле', async t => {
  const elements = new Map();
  const element = key => {
    if (!elements.has(key)) elements.set(key, {addEventListener() {}});
    return elements.get(key);
  };
  const container = {dataset: {}, querySelector: element, querySelectorAll: () => []};
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    utilization: {...basis, hourBasis: basis, hours, days: 1, normDays: 0, utilizationTarget: 1},
    byVehicleType: [], netRevenue: 0, trips: 0
  }));
  globalThis.document = {getElementById: element};
  globalThis.IntersectionObserver = class {};
  t.after(() => { delete globalThis.document; delete globalThis.IntersectionObserver; });
  const context = {state: {bossView: 'classic', month: new Date('2025-03-01'), bossTo: '2025-03-02',
    data: {settings: {calculation: {}}, trips: []}}};
  let hours = {...emptyHours(), repair: 24};
  let basis = ratios(hours);
  await renderBoss(container, context);
  assert.match(container.innerHTML, /КВЛ <b>—<\/b> · план 99%<\/span>/);
  assert.match(container.innerHTML, /КИП <b>—<\/b> · план 99%<\/span>/);
  hours = {...emptyHours(), noDriver: 24};
  basis = ratios(hours);
  await renderBoss(container, context);
  assert.match(container.innerHTML, /КВЛ <b>0\.0%<\/b> · план 99% <span class="bi-tag neg">-99\.0<\/span>/);
});
