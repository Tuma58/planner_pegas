import { api } from './api.js';

export async function annulVehicle(id) {
  const url = '/api/vehicles/' + encodeURIComponent(id) + '/annul';
  const info = await api(url);
  if (info.archived) {
    alert('ТС уже аннулировано');
    return false;
  }
  if (info.blockers.length) {
    alert('Аннулирование заблокировано. Связи ТС ' + info.plate + ': ' + info.blockers.join(', '));
    return false;
  }
  const author = info.created ? 'Ввод: ' + info.created.full_name + ', ' + info.created.created_at + ' UTC. ' : '';
  const reason = prompt(author + 'Тягач ' + info.plate + ' будет перенесён с реквизитами в архив и исключён из парка и открытых отчётов. Укажите причину аннулирования.');
  if (!reason?.trim() || !confirm('Аннулировать ошибочный ввод ' + info.plate + '?')) return false;
  await api(url,{method:'POST',body:JSON.stringify({reason,fingerprint:info.fingerprint})});
  return true;
}
