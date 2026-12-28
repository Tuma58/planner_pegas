import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {monthlyFacts} from '../src/dispatcher-fact.mjs';

const colors={red:'ffceca',yellow:'ffe6af',gray:'e7eaee',ok:'ddf2ef',blank:'ffffff'};
function cell(value,level) {
  const data={userEnteredValue: typeof value==='number'?{numberValue:value}:{stringValue:value}};
  if (level) {
    const [red,green,blue]=colors[level].match(/../g).map(v=>parseInt(v,16)/255);
    data.userEnteredFormat={backgroundColor:{red,green,blue}};
  }
  return data;
}

export function updates(sheetId,facts,now) {
  const write=(rowIndex,columnIndex,rows,paint=false)=>({updateCells:{
    start:{sheetId,rowIndex,columnIndex},rows:rows.map(values=>({values})),
    fields:'userEnteredValue'+(paint?',userEnteredFormat.backgroundColor':'')
  }});
  const time=new Date(now+10800000).toISOString().slice(0,19).replace('T',' ');
  return [
    write(4,4,facts.map(f=>[cell(f.auto)])),
    write(4,7,facts.map(f=>[cell(f.info[0]||'',f.level)]),true),
    write(4,8,facts.map(f=>Array.from({length:4},(_,i)=>cell(f.info[i+1]??'')))),
    write(1,7,[[cell(time)]])
  ];
}

export async function sync(db,config,token,request=fetch,now=Date.now()) {
  const {spreadsheet,sheetId,month,people}=config;
  if (!token || !/^[\w-]{20,}$/.test(spreadsheet||'') || !Number.isSafeInteger(sheetId) || sheetId<0)
    throw Error('Missing configuration');
  const url='https://sheets.googleapis.com/v4/spreadsheets/'+spreadsheet;
  async function post(method,payload) {
    const response=await request(url+method,{method:'POST',redirect:'error',signal:AbortSignal.timeout(30000),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(payload)});
    if (!response.ok) throw Error('Sheets HTTP '+response.status);
    return response.json();
  }
  const gridRange={sheetId,startRowIndex:3,endRowIndex:221,startColumnIndex:0,endColumnIndex:4};
  const headings={...gridRange,endRowIndex:4,startColumnIndex:4,endColumnIndex:13};
  const data=await post('/values:batchGetByDataFilter',{dataFilters:[{gridRange},{gridRange:headings}],valueRenderOption:'UNFORMATTED_VALUE'});
  const planRange=data.valueRanges.find(v=>v.valueRange.range.endsWith('!A4:D221')).valueRange;
  const titles=data.valueRanges.find(v=>v.valueRange.range.endsWith('!E4:M4')).valueRange.values[0];
  const [header,...rows]=planRange.values;
  const months='Январь Февраль Март Апрель Май Июнь Июль Август Сентябрь Октябрь Ноябрь Декабрь'.split(' ');
  if (header.join('|')!==months[Number(month.slice(5))-1]+'|Код|Диспетчер|План' ||
      titles.join('|')!=='Авто|✎ Вручную|Итог|Сверка|Операций|Первая|Последняя|После, мин|Комментарий' ||
      !planRange.range.startsWith("'Факт "+header[0]+" "+month.slice(0,4)+"'!"))
    throw Error('Unexpected sheet');
  const facts=monthlyFacts(db,month,people,rows,now);
  await post(':batchUpdate',{requests:updates(sheetId,facts,now)});
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  let db;
  try {
    const config=JSON.parse(readFileSync(process.argv[2],'utf8'));
    db=new DatabaseSync(config.database,{readOnly:true});
    await sync(db,config,process.env.SHEETS_ACCESS_TOKEN);
    console.log('Сверка смен завершена');
  } catch (err) {
    console.error('Сверка не выполнена',/^Sheets HTTP \d+$/.test(err.message)?err.message:'Проверьте настройки, доступ, лист и состав смен');
    process.exitCode=1;
  } finally { db?.close(); }
}
