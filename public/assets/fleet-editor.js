import { api, escapeHtml, toast } from './api.js';
import { annulVehicle } from './fleet-registration.js';
import { openVehicleCard } from './vehicle-card.js';

const byId=id=>document.getElementById(id);
export function editFleetVehicle(vehicle,{reference,canAnnulVehicle,showModal,closeModal,onSaved,source}) {
  const types = reference.vehicleTypes.map(type =>
    `<option value="${type.id}" ${vehicle?.type_id === type.id ? 'selected' : ''}>${escapeHtml(type.name)}</option>`).join('');
  const zones = reference.zones.map(zone =>
    `<option value="${zone.id}" ${vehicle?.zone_id === zone.id ? 'selected' : ''}>${escapeHtml(zone.name)}</option>`).join('');
  const statuses = [['work', 'В работе'], ['no_driver', 'Без водителя'], ['repair', 'В ремонте'], ['out', 'Выведен']];
  showModal(`<form id="vehicleForm"><h2>${vehicle ? 'Редактирование ТС' : 'Новое ТС'}</h2>
    <div class="fields">
      ${vehicle ? '' : '<label class="field">Ввод в эксплуатацию<input type="date" name="inSince" required></label>'}
      <label class="field">Госномер<input name="plate" value="${escapeHtml(vehicle?.plate || '')}" required></label>
      <label class="field">Модель тягача<input name="model" value="${escapeHtml(vehicle?.model || '')}" placeholder="DAF FT XF 105 460"></label>
      <label class="field">Прицеп<input list="fleetPool" name="trailerPlate" value="${escapeHtml(vehicle?.trailer_plate || '')}"></label>
      <datalist id="fleetPool"></datalist>
      <label class="field">Модель прицепа<input name="trailerModel" value="${escapeHtml(vehicle?.trailer_model || '')}" placeholder="SKO24"></label>
      <label class="field">Тип<select name="typeId">${types}</select></label>
      <label class="field">Водитель<input name="driverName" value="${escapeHtml(vehicle?.driver_name || '')}"></label>
      <label class="field">Зона<select name="zoneId">${zones}</select></label>
      <label class="field">Статус<select name="status">${statuses.map(([id, label]) =>
        `<option value="${id}" ${vehicle?.status === id ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
    </div>
    <div class="form-grid">
      <label class="field">Недоступно с<input name="unavailableFrom" type="date" value="${vehicle?.unavailable_from || ''}"></label>
      <label class="field">Недоступно до<input name="unavailableTo" type="date" value="${vehicle?.unavailable_to || ''}"></label>
      <label class="field" title="учитывается при статусе «Выведен»: продажа или списание, можно задним числом; пусто — сегодня. График и процессы закрываются с этой даты, история остаётся">
        Выведен с<input name="outSince" type="date" value="${vehicle?.out_since || ''}"></label>
    </div>
    <div class="modal-actions"><button type="button" class="button ghost" data-close>Отмена</button>
      ${vehicle ? '<button type="button" class="button ghost" id="annulVehicle">' +
        (canAnnulVehicle ? 'Аннулировать ошибочный ввод' : 'Запросить исправление') + '</button>' : ''}
      ${vehicle ? '<button type="button" class="button ghost" id="fleetPassport">Паспорт и история</button>' : ''}
      <button class="button">Сохранить</button></div></form>`);
  const form=byId('vehicleForm');
  const picker=byId('fleetPool');
  api('/api/trailers').then(pool=>{
    picker.replaceChildren(...pool.detached.map(row=>new Option(row.tp+' · свободен',row.tp)));
  }).catch(e=>toast(e.message,'error'));
  if (vehicle) {
    byId('fleetPassport').onclick=()=>openVehicleCard(vehicle.id,{showModal,closeModal});
    form.elements.trailerPlate.oninput=()=>{
      const changed=form.elements.trailerPlate.value.trim()!==(vehicle.trailer_plate || '').trim();
      form.elements.trailerModel.disabled=changed;
      form.elements.trailerModel.value=changed?'':vehicle.trailer_model || '';
    };
  }
  if (vehicle) byId('annulVehicle').onclick = async () => {
    try {
      if (!canAnnulVehicle) {
        const note = prompt('Опишите ошибку для Хелпдеска по ТС ' + vehicle.plate);
        if (!note?.trim()) return;
        await api('/api/helpdesk',{method:'POST',body:JSON.stringify({
          place:'Состав ТС',problem:'Проверьте ввод ТС ' + vehicle.plate + ' — ' + note
        })});
        toast('Запрос зарегистрирован');
      } else if (await annulVehicle(vehicle.id)) {
        closeModal();
        await onSaved();
        toast('Ошибочный ввод аннулирован');
      }
    } catch (error) { toast(error.message,'error'); }
  };
  byId('vehicleForm').onsubmit = async event => {
    event.preventDefault();
    const payload = Object.fromEntries(new FormData(event.currentTarget));
    payload.fleetSource=source;
    if(vehicle) {
      payload.expectedTrailer=vehicle.trailer_plate || '';
      payload.expectedUpdated=vehicle.updated_at;
      if(payload.trailerPlate===payload.expectedTrailer) delete payload.trailerPlate;
      if(payload.trailerModel===(vehicle.trailer_model || '')) delete payload.trailerModel;
    }
    try {
      await api(vehicle ? `/api/vehicles/${vehicle.id}` : '/api/vehicles', {
        method: vehicle ? 'PATCH' : 'POST', body: JSON.stringify(payload)
      });
      window.dispatchEvent(new Event('pegas:fleet'));
      closeModal(); toast(vehicle ? 'ТС обновлено' : 'ТС добавлено');
      await onSaved();
    } catch (error) { toast(error.message, 'error'); }
  };
}
