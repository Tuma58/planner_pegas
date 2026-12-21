// Узкий импорт BIFF8 из 1С. Не исполняем формулы и макросы.
import {readXlsx} from './xlsx-read.js';

function check(ok) {
  if (!ok) throw Error('Неподдерживаемая структура XLS. Сохраните первый лист как .xlsx');
}
const view = b => new DataView(b.buffer,b.byteOffset,b.byteLength);
const u16 = (b,i) => view(b).getUint16(i,true);
const u32 = (b,i) => view(b).getUint32(i,true);
const decode = (b,wide=true) => new TextDecoder(wide?'utf-16le':'windows-1252').decode(b);

function workbook(b) {
  check(u32(b,0)===0xe011cfd0 && u32(b,4)===0xe11ab1a1);
  const size=2**u16(b,30);
  check([512,4096].includes(size) && u32(b,44)<=109);
  const sector=n=>{check((n+2)*size<=b.length);return b.subarray((n+1)*size,(n+2)*size)};
  const fat=[];
  for(let i=0;i<u32(b,44);i++){
    const block=sector(u32(b,76+i*4));
    for(let j=0;j<size;j+=4) fat.push(u32(block,j));
  }
  function chain(n,table=fat,get=sector){
    const seen=new Set(),parts=[];
    let len=0;
    while(n!==0xfffffffe){
      check(n<table.length && !seen.has(n));
      seen.add(n);
      const part=get(n);len+=part.length;check(len<=b.length);
      parts.push(part);n=table[n];
    }
    const result=new Uint8Array(len);
    let offset=0;
    for(const part of parts){result.set(part,offset);offset+=part.length}
    return result;
  }
  const dir=chain(u32(b,48));
  for(let i=0;i+128<=dir.length;i+=128){
    if(!/^(Workbook|Book)$/i.test(decode(dir.subarray(i,i+Math.max(0,u16(dir,i+64)-2)))))continue;
    const start=u32(dir,i+116),len=u32(dir,i+120);
    if(len>=u32(b,56))return chain(start).slice(0,len);
    const mini=chain(u32(b,60)),root=chain(u32(dir,116)),table=[];
    for(let j=0;j<mini.length;j+=4)table.push(u32(mini,j));
    return chain(start,table,n=>root.subarray(n*64,n*64+64)).slice(0,len);
  }
  check(false);
}

function strings(parts){
  let k=0,i=8;
  function take(n){
    if(i===parts[k].length){k++;i=0}
    check(parts[k] && i+n<=parts[k].length);
    i+=n;return parts[k].subarray(i-n,i);
  }
  const count=u32(parts[0],4),out=[];
  check(count<=150000);
  while(out.length<count){
    let n=u16(take(2),0),flags=take(1)[0],wide=flags&1;
    const rich=flags&8?u16(take(2),0):0,ext=flags&4?u32(take(4),0):0;
    let s='';
    while(n){
      if(i===parts[k].length)wide=take(1)[0]&1;
      const len=Math.min(n,Math.floor((parts[k].length-i)/(1+wide)));
      check(len>0);s+=decode(take(len*(1+wide)),!!wide);n-=len;
    }
    check(ext<=100000);
    for(let j=0;j<rich*4+ext;j++)take(1);
    out.push(s);
  }
  return out;
}

export function readPlXls(bytes){
  const b=workbook(bytes),rows=[];
  let sheet=false,ss=[];
  function put(r,c,v){
    check(r<10000 && c<256);
    (rows[r]??=[])[c]=v;
  }
  function rk(x){
    const tmp=new DataView(new ArrayBuffer(8));tmp.setUint32(4,x&~3,true);
    return (x&2?x>>2:tmp.getFloat64(0,true))/(x&1?100:1);
  }
  for(let i=0;i+4<=b.length;){
    const t=u16(b,i),size=u16(b,i+2),a=b.subarray(i+4,i+4+size);i+=size+4;
    check(a.length===size && t!==0x2f);
    if(t===0xfc){
      const parts=[a];
      while(i+4<=b.length && u16(b,i)===0x3c){
        const end=i+4+u16(b,i+2);parts.push(b.subarray(i+4,end));i=end;
      }
      ss=strings(parts);
    }
    if(t===0x809 && u16(a,2)===16)sheet=true;
    if(!sheet)continue;
    if(t===10)break;
    check(t!==6);
    if(![0xfd,0x203,0x27e,0xbd].includes(t))continue;
    const r=u16(a,0),c=u16(a,2);
    if(t===0xfd){const v=ss[u32(a,6)];check(v!==undefined);put(r,c,v)}
    if(t===0x203)put(r,c,view(a).getFloat64(6,true));
    if(t===0x27e)put(r,c,rk(u32(a,6)));
    if(t===0xbd)for(let j=4;j+6<=size-2;j+=6)put(r,c+(j-4)/6,rk(u32(a,j+2)));
  }
  check(rows.length);
  return rows.filter(Boolean);
}
export async function readPlFile(file){
  if(!file.size || file.size>5_000_000)throw Error('Размер файла должен быть от 1 байта до 5 МБ');
  const bytes=new Uint8Array(await file.arrayBuffer());
  const rows=bytes[0]===0xd0?readPlXls(bytes):await readXlsx(file);
  const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',bytes)),v=>v.toString(16).padStart(2,'0')).join('');
  return {rows,hash,name:file.name};
}

export function columns(rows){
  const header=rows.findIndex(r=>r.includes('Номер')&&r.includes('Дата выезда'));
  if(header<0)throw Error('Не найдена шапка 1С с номером и датой выезда');
  const names=rows[header].map(v=>String(v).trim());
  const fields={number:'Номер',date:'Дата',start:'Дата выезда',end:'Дата возвращения',driver:'Водитель',truck:'ТС',
    trailer:'Прицеп',issuer:'Ответственный',km0:'Спидометр выезда',km1:'Спидометр возвращения'};
  const index={};
  for(const [key,name] of Object.entries(fields)){
    index[key]=names.indexOf(name);
    if(index[key]<0&&!['issuer','km0','km1'].includes(key))throw Error('Нет колонки «'+name+'»');
  }
  return {names,index,header};
}
export function mapped(file,idx=columns(file.rows)){
  const {name,hash,closed,mixed}=file;
  const rows=file.rows.slice(idx.header+1).filter(r=>r.some(x=>x!=null&&String(x).trim()))
    .map(r=>Object.fromEntries(Object.entries(idx.index).map(([field,i])=>[field,r[i]??''])));
  return {name,hash,closed,mixed,rows};
}
