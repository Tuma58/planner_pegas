// End-to-end intent regression using the installed local model and synthetic identifiers.
import assert from 'node:assert/strict';
import { understandQuestion } from '../src/assistant-language.mjs';
const cases = [
  {question:'Маякни, куда сейчас доехала 287',expected:['position'],vehicle:'287'},
  {question:'А ко второй она вовремя подоспеет?',history:['Где ТС 287?','Успевает на плановую выгрузку ТС 287?'],expected:['forecast'],vehicle:'287',point:'точка 2'},
  {question:'Передай коллеге поручение проверить расписание',expected:['task']},
  {question:'Собери мне табличку по поручениям за неделю',expected:['report']},
  {question:'По каким моим рейсам рискуем опоздать и подготовь поручение диспетчеру',expected:['risks','task']}
];
for (const item of cases) {
  const start=Date.now();
  const plan=await understandQuestion(item.question,item.history || []);
  assert.deepEqual(plan?.operations,item.expected,item.question);
  if (item.vehicle) assert.ok(plan.queries[0].includes(item.vehicle));
  if (item.point) assert.ok(plan.queries[0].includes(item.point));
  console.log(item.expected.join(' + '),Date.now()-start,'ms');
}
