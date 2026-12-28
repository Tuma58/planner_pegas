import {previewForPeriod,attachPreview,comparisonLabels,comparisonValues} from './mileage-preview.mjs';
import {tripNet,calcSettings} from './money.mjs';
import {mileageReport} from './mileage-report.mjs';
import {exportSheet} from './assistant-reports.mjs';

export const metrics = {
  revenue:'Выручка', variable:'Переменные (факт)', fixed:'Постоянные (факт)', salary:'ФОТ водителей',
  fuel:'ГСМ', maintenance:'ТОиР', lease:'Лизинг / амортизация', actual:'По журналу', cost:'По нормативу', profit:'Операционная прибыль'
};
const round = x => Math.round(x*100)/100;
const sections = {salary:'salary',fuel:'fuel',parts:'maintenance',repair:'maintenance',evac:'maintenance',lease:'lease'};
const blank = (plate,id) => ({plate,id,km:0,loaded:0,missing:0,estimated:0,docs:[],days:[],
  ...Object.fromEntries(Object.keys(metrics).map(k=>[k,0]))});

export function economicsPeriod(from,to,today=new Date(Date.now()+10800000).toISOString().slice(0,10)){
  const valid=s=>/^\d{4}-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s)) && new Date(s).toISOString().startsWith(s);
  if(!valid(from)||!valid(to)||to<from||from>=today) return null;
  const end=Math.min(Date.parse(to)+86400000,Date.parse(today));
  if(end-Date.parse(from)>92*86400000) return null;
  return {from,to:new Date(end-86400000).toISOString().slice(0,10),until:new Date(end).toISOString().slice(0,10)};
}

function finish(row,rate){
  row.actual=row.variable+row.fixed;
  const available=rate!==null && (row.km>0 || (!row.missing && row.days.length>0) || row.aggregate);
  row.cost=available?row.km*rate:null;
  row.profit=available?row.revenue-row.cost:null;
  row.margin=available && row.revenue>0?round(row.profit*100/row.revenue):null;
  row.perKm=Object.fromEntries(Object.keys(metrics).map(k=>[k,row.km>0?round(row[k]/row.km):null]));
  row.empty=round(row.km-row.loaded);
  for(const key of ['km','loaded',...Object.keys(metrics)]) if(row[key]!=null) row[key]=round(row[key]);
  return row;
}

export function vehicleEconomics(db,{from,to,until},{preview=false}={}){
  const calc=calcSettings(db);
  const rate=calc.vehicleEconomicsRate??61;
  const vehicles=new Map(db.prepare('SELECT id,plate FROM vehicles').all().map(v=>[v.id,blank(v.plate,v.id)]));
  const unknown=blank('Без привязки',null);
  const mileage=mileageReport(db,from,until,null,{includeId:true});
  for(const v of mileage.perVehicle){
    const row=vehicles.get(v.vehicleId);
    row.km=v.rawKm;
    row.loaded=v.rawLoaded;
    row.days=v.details.map(d=>({day:d.day,km:d.km,loaded:d.loaded,source:d.source,reason:d.reason,trips:d.trips}));
    row.missing=v.details.filter(d=>d.km===null).length;
    row.estimated=v.details.filter(d=>d.quality==='estimated').length;
  }
  for(const t of db.prepare(`SELECT t.*,date(unloaded_at,'+3 hours') day FROM trips t
      WHERE status IN ('unloaded','done','paid') AND datetime(unloaded_at)>=datetime(?)
      AND datetime(unloaded_at)<datetime(?) ORDER BY unloaded_at,id`).iterate(from+'T00:00:00+03:00',until+'T00:00:00+03:00')){
    const r=vehicles.get(t.vehicle_id)??unknown;
    const net=tripNet(t,calc);
    r.revenue+=net;
    r.docs.push({day:t.day,id:t.id,ref:t.order_no||t.external_id,category:'Выручка',party:t.customer_name,
      source:t.source_system,gross:t.revenue_vat,net,trip:t.id,basis:'Выгрузка · '+t.status});
  }
  for(const e of db.prepare(`SELECT e.*,c.kind,c.name,t.vehicle_id trip_vehicle FROM expenses e
      JOIN expense_categories c ON c.id=e.category_id LEFT JOIN trips t ON t.id=e.trip_id
      WHERE spent_on BETWEEN ? AND ? ORDER BY spent_on,e.id`).iterate(from,to)){
    const conflict=e.vehicle_id && e.trip_vehicle && e.vehicle_id!==e.trip_vehicle;
    const r=conflict?unknown:vehicles.get(e.vehicle_id||e.trip_vehicle)??unknown;
    const net=e.vat?e.amount/(1+Math.max(0,Number(calc.vatRate??0.22))):e.amount;
    r[e.kind]+=net;
    if(Object.hasOwn(sections,e.category_id)) r[sections[e.category_id]]+=net;
    r.docs.push({day:e.spent_on,id:e.id,ref:e.doc_ref,category:e.name,kind:metrics[e.kind],party:e.supplier,
      source:e.source,gross:e.amount,net,trip:e.trip_id,basis:conflict?'ТС документа и рейса различаются':
        r===unknown?'Нет ТС':e.vehicle_id?'ТС документа':'ТС рейса'});
  }
  const rows=[...vehicles.values()].filter(r=>r.days.length||r.docs.length);
  const total=blank('Итого по ТС',null);
  total.aggregate=true;
  for(const r of rows){
    for(const k of ['km','loaded','missing','estimated',...Object.keys(metrics)]) total[k]+=r[k];
  }
  const km=preview?attachPreview(rows,total,previewForPeriod(db,from,until,mileageReport),rate):total.km;
  const profit=total.revenue-rate*km;
  let confirmed=0;
  for(const v of mileage.perVehicle) for(const d of v.details){
    if(d.quality==='measured'||d.quality==='recovered') confirmed+=d.km;
  }
  for(const r of rows){
    finish(r,rate);
  }
  rows.sort((a,b)=>Number(b.profit!=null)-Number(a.profit!=null)||b.profit-a.profit||a.plate.localeCompare(b.plate,'ru'));
  let rank=0;
  for(const r of rows) if(r.profit!=null && (r.docs.length||r.km>0)) r.rank=++rank;
  const results=rows.map(r=>(preview?r.preview:r).profit);
  const fleet={
    profit:round(profit), revenue:round(total.revenue), km:round(km), cost:round(rate*km),
    margin:total.revenue>0?round(100*profit/total.revenue):null,
    perKm:km>0?round(profit/km):null, confirmed:km>0?round(100*confirmed/km):null,
    vehicles:rows.length, positive:results.filter(x=>x>0).length, negative:results.filter(x=>x<0).length,
    zero:results.filter(x=>x===0).length, unavailable:results.filter(x=>x==null).length,
    missing:(preview?total.preview:total).missing
  };
  return {from,to,rate,metrics,rows,fleet,total:finish(total,rate),unknown:finish(unknown,null),version:mileage.version,...(preview?{comparisonLabels}:{})};
}

export function economicsExcel(report){
  const {from,to,rows,total,unknown}=report;
  const keys=Object.keys(metrics);
  const values=[['Экономика каждого ТС',from,to,'МСК',report.version],
    ['Норматив, ₽/км',report.rate,'Общий пробег','Затраты журнала справочно. При пропусках результат предварительный.'],
    ['ТС','Место','Общий, км','Гружёный, км','Порожний, км','Дней без данных','Дней оценки','Рентабельность, %',
      ...Object.values(metrics),...Object.values(metrics).map(label=>label+' ₽/км')]];
  const rowStyles={0:1,2:1};
  for(const r of [...rows,total,unknown]){
    if(!r.id) rowStyles[values.length]=r===total?5:3;
    values.push([r.plate,r.rank,r.km,r.loaded,r.empty,r.missing,r.estimated,r.margin,...keys.map(k=>r[k]),...keys.map(k=>r.perKm[k])]);
  }
  const documents=[['ТС','Дата МСК','Статья','Вид','Документ','Контрагент','Сумма','Без НДС','Источник','ID записи','Рейс','Основание']];
  for(const r of [...rows,unknown]) for(const d of r.docs)
    documents.push([r.plate,d.day,d.category,d.kind,d.ref,d.party,d.gross,d.net,d.source,d.id,d.trip,d.basis]);
  const days=[['ТС','Дата МСК','Общий, км','Гружёный, км','Источник','Причина','Рейсы']];
  for(const r of rows) for(const d of r.days) days.push([r.plate,d.day,d.km,d.loaded,d.source,d.reason,d.trips.join(', ')]);
  const comparison=total.preview?[
    {title:'Сравнение',values:[['ТС',...comparisonLabels],...[total,...rows].map(r=>[r.plate,...comparisonValues(r)])],
      widths:[20,...comparisonLabels.map(x=>Math.max(18,x.length+4))],filterRow:1,rowStyles:{0:1,1:5}},
    {title:'Сверка дней',values:[['ТС','Дата МСК','Км до','Км после','Расчётное основание'],
      ...rows.flatMap(r=>r.days.filter(d=>d.preview).map(d=>[r.plate,d.day,d.km,d.preview.km,d.preview.reason]))],
      widths:[20,16,16,16,85],filterRow:1,rowStyles:{0:1}}
  ]:[];
  return exportSheet('Экономика ТС',values,{rowStyles,filterRow:3,
    widths:values[2].map(label=>Math.max(18,label.length+5)),
    additionalSheets:[
      {title:'Документы',values:documents,widths:[20,16,30,20,25,36,18,18,20,42,42,36],filterRow:1,rowStyles:{0:1}},
      {title:'Пробег',values:days,widths:[20,16,16,18,24,46,54],filterRow:1,rowStyles:{0:1}},...comparison,
      {title:'Свод по парку',filterRow:1,widths:[46,32],rowStyles:{0:1,4:5},values:[
        ['Весь парк',total.preview?'Сравнение пробега':'Основной расчёт'],
        ['С, МСК',from],['По включительно, МСК',to],['Норматив, ₽/км',report.rate],
        ['Операционная прибыль, ₽',report.fleet.profit],['Выручка без НДС, ₽',report.fleet.revenue],
        ['Пробег, км',report.fleet.km],['Затраты по нормативу, ₽',report.fleet.cost],
        ['Рентабельность, %',report.fleet.margin],['Прибыль, ₽/км',report.fleet.perKm],
        ['Подтверждённый пробег, %',report.fleet.confirmed],['Всего ТС',report.fleet.vehicles],
        ['Прибыльные',report.fleet.positive],['Убыточные',report.fleet.negative],
        ['Нулевой результат',report.fleet.zero],['Без расчёта',report.fleet.unavailable],
        ['Машино-дней без данных',report.fleet.missing],
        ['Подтверждено одометром и телематикой','Без кэша и оценок']
      ]}
    ]});
}
