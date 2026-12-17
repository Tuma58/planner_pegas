import {readFileSync} from 'node:fs';
import {PdfLite,BRAND} from './pdf-lite.mjs';
import {exportSheet} from './assistant-reports.mjs';
import {fmt} from './period-summary.mjs';

const regular=readFileSync(new URL('./fonts/DejaVuSans.ttf',import.meta.url));
const bold=readFileSync(new URL('./fonts/DejaVuSans-Bold.ttf',import.meta.url));
const labels=['Показатель','Ед.','Период','₽/км','База','База ₽/км','Разница'];
const cells=a=>[a.name,a.unit,a.value,a.rate,a.previous,a.prevRate,a.delta];
export function periodExcel(r){
  const series=rows=>rows.map(d=>[d.date,d.orders,d.net,d.km,d.km?d.net/d.km:null,d.loaded,d.missing,d.estimated]);
  const headings=['Период','Рейсы','Без НДС, ₽','Весь пробег, км','₽/км','Гружёный, км','Пропуски, ТС·сут','Оценка, ТС·сут'];
  return exportSheet('Сводка',[[r.caption],[r.notice],[r.outlook],...r.notes.map(s=>[s]),
    [...labels,'Раздел'],...r.rows.map(a=>[...cells(a),a.section]),[],headings,...series(r.daily),[],headings,...series(r.weeks),[],
    ['ТС','Км','Гружёный','Без привязки','Рейс, ч','Перегон, ч','Ремонт, ч','Нет водителя, ч','Пересменка, ч','Простой, ч','Резерв, ч','Вне работы, ч'],
    ...r.vehicles.map(v=>[v.plate,v.km,v.loaded,v.unassigned,...['work','transfer','repair','noDriver','shift','idle','reserve','out'].map(k=>v.hours?.[k])]),[],
    ['Номер рейса','ТС','Выгрузка МСК','Статус','Выручка, ₽','Погрузка Δ, мин','Выгрузка Δ, мин','Транзит, ч','Норма, ч','Сверх, ч'],
    ...r.trips.map(t=>[t.number,t.plate,t.unloaded,t.status,t.net,t.pickup,t.delivery,t.elapsed,t.norm,t.excess]),[],...r.methods.map(s=>[s])]);
}

export function periodPdf(r,deck=false){
  const pdf=new PdfLite({landscape:true});
  pdf.addFont('R',regular);pdf.addFont('B',bold);
  const text=(x,y,s,size=10,font='R',color=BRAND.ink,align='left')=>pdf.text(x,y,s,{size,font,color,align});
  const pages=deck?['Экономика','Движение','Парк','Операции','Решения']:['Сводка периода'];
  for(const [index,title] of pages.entries()){
    pdf.page();
    pdf.rect(0,0,842,6,{fill:BRAND.u800});
    pdf.logo(760,23,26);
    text(36,41,title,20,'B');
    text(36,64,r.caption,11);
    text(36,81,r.notice||r.methods[0],9,'R',BRAND.muted);
    const rows=r.rows.filter(a=>deck?(a.section===title||(title==='Операции'&&a.section==='По отделам')):a.primary);
    let y=110;
    if(rows.length){
      const xs=[44,266,424,503,625,712,800];
      for(const [i,row] of [labels,...rows.map(cells)].entries()){
        pdf.rect(36,y-15,772,21,{fill:i===0?BRAND.u800:i%2?BRAND.panel2:'#ffffff'});
        row.forEach((v,j)=>text(xs[j],y,i&&j>1?fmt(v):v,9.5,i===0||j===3?'B':'R',
          i===0?'#ffffff':j===3?BRAND.accent:BRAND.ink,j<2?'left':'right'));
        y+=22;
      }
    }
    const lines=!deck?r.text.split('\n').filter(l=>!r.rows.some(a=>a.primary&&l.startsWith(a.name+' · '))&&l!==r.caption&&l!==r.notice):
      title==='Решения'?[r.outlook,...r.notes,...r.methods]:title==='Экономика'?[r.outlook,r.methods[0],r.methods[1],r.expenses?r.methods.at(-1):'']:
      title==='Операции'?[r.methods[3]]:title==='Парк'?[r.methods[2]]:[r.methods[4]];
    for(const line of lines.filter(Boolean)){
      let str='';
      for(const word of line.split(' ')){
        if(pdf.width(str+' '+word,10)>756){text(40,y,str);y+=14;str='';}
        str+=(str?' ':'')+word;
      }
      text(40,y,str);y+=19;
    }
    if(deck && ['Экономика','Движение'].includes(title)){
      const rate=title==='Экономика';
      const values=r.weeks.map(w=>rate?(w.km?w.net/w.km:null):w.km);
      const maximum=Math.max(1,...values.filter(Number.isFinite));
      const width=750/r.weeks.length;
      text(40,438,rate?'Выручка за неделю, ₽/км':'Весь пробег за неделю, км',10,'B');
      r.weeks.forEach((week,i)=>{
        const x=42+i*width,w=Math.min(width-8,90);
        const h=Math.max(0,values[i]||0)/maximum*69;
        if(h)pdf.rect(x,538-h,w,h,{fill:BRAND.accent});
        text(x,530-h,fmt(values[i],rate?2:0),8,'B');
        text(x,551,week.date.slice(8,10)+'.'+week.date.slice(5,7),8,'R',BRAND.muted);
      });
    }
    text(36,572,'Пегас-Планер   /   Без НДС   /   ₽ на весь пробег',9,'R',BRAND.muted);
    text(805,572,(index+1)+' / '+pages.length,9,'R',BRAND.muted,'right');
  }
  return pdf.build();
}
