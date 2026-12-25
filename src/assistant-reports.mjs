import { readFile } from 'node:fs/promises';
import Zip from 'jszip';
import { rolesOf } from './permissions.mjs';

export const managesTasks = user => rolesOf(user).some(role => ['admin', 'manager'].includes(role));
export function managementIntent(question) {
  if (/постав[ьи]|поручи|создай/iu.test(question) && /задач|поручени/iu.test(question)) return 'task';
  if (/задач|просроч|поручени/iu.test(question) && /покажи|отч[её]т|таблиц|презентац|сводк|сколько|список/iu.test(question)) return 'report';
  return null;
}

export function taskSnapshot(db, user, question, now = new Date()) {
  const days = /недел/iu.test(question) ? 7 : /месяц/iu.test(question) ? 30 : 0;
  const since = days ? new Date(+now - days * 86400000).toISOString() : '';
  const rows = db.prepare(`SELECT COALESCE(NULLIF(dept_key,''),'Без отдела') department,
    COUNT(*) total, SUM(status IN ('new','work')) open,
    SUM(status IN ('new','work') AND due_at < ?) overdue, SUM(status='done') done
    FROM arm_tasks WHERE from_user_id=? AND (?='' OR datetime(created_at)>=datetime(?))
    GROUP BY dept_key ORDER BY department`).all(now.toISOString(), user.id, since, since);
  return { at: now.toISOString(), period: days ? 'Поставлены за последние ' + days + ' дней' : 'За весь период',
    source: 'АРМ · задачи, поставленные вами', rows };
}

export async function exportTaskReport(snapshot, format) {
  const headings = ['Отдел', 'Всего', 'Открыто', 'Просрочено', 'Выполнено'];
  const data = snapshot.rows.map(r => [r.department,r.total,r.open,r.overdue,r.done]);
  const caption = [snapshot.period,snapshot.source,snapshot.at].join(' · ');
  const escape = value => String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'')
    .replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  if (format === 'pptx') {
    const template = await readFile(new URL('./data/assistant-report.pptx',import.meta.url));
    const zip = await Zip.loadAsync(template);
    const xml = path => zip.file(path).async('string');
    const slide = await xml('ppt/slides/slide1.xml');
    const example = slide.match(/<a:tr [^>]*>(?:(?!<a:tr )[\s\S])*?DEPT_TOKEN[\s\S]*?<\/a:tr>/)[0];
    const keys = ['DEPT_TOKEN','TOTAL_TOKEN','OPEN_TOKEN','OVERDUE_TOKEN','DONE_TOKEN'];
    const pageSize = 10;
    let presentation = await xml('ppt/presentation.xml');
    let relations = await xml('ppt/_rels/presentation.xml.rels');
    let types = await xml('[Content_Types].xml');
    for (let start=0; start<Math.max(data.length,1); start+=pageSize) {
      const page = start/pageSize + 1;
      const rows = data.slice(start,start+pageSize).map(row =>
        example.replace(/DEPT_TOKEN|TOTAL_TOKEN|OPEN_TOKEN|OVERDUE_TOKEN|DONE_TOKEN/g, key => escape(row[keys.indexOf(key)])));
      zip.file('ppt/slides/slide'+page+'.xml',slide.replace(example,()=>rows.join('')).replace('CAPTION_TOKEN',()=>escape(caption)));
      if (page === 1) continue;
      const id = 'rIdPage'+page;
      presentation = presentation.replace('</p:sldIdLst>', '<p:sldId id="'+(500+page)+'" r:id="'+id+'"/></p:sldIdLst>');
      relations = relations.replace('</Relationships>', '<Relationship Id="'+id+'" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide'+page+'.xml"/></Relationships>');
      types = types.replace('</Types>', '<Override PartName="/ppt/slides/slide'+page+'.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/></Types>');
      const layout = (await xml('ppt/slides/_rels/slide1.xml.rels')).replace(/<Relationship [^>]*notesSlide[^>]*\/>/g,'');
      zip.file('ppt/slides/_rels/slide'+page+'.xml.rels',layout);
    }
    zip.file('ppt/presentation.xml',presentation);
    zip.file('ppt/_rels/presentation.xml.rels',relations);
    zip.file('[Content_Types].xml',types);
    return zip.generateAsync({type:'nodebuffer',compression:'DEFLATE'});
  }
  return exportSheet('Задачи',[[snapshot.period],[snapshot.source],[snapshot.at],headings,...data]);
}

export async function exportSheet(title,values,{rowStyles,filterRow,widths,additionalSheets=[]}={}) {
  const escape = value => String(value??'').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g,'')
    .replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
  const zip = new Zip();
  const main = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
  const rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
  const pkg = 'http://schemas.openxmlformats.org/package/2006';
  const relationship = (type,target) => `<Relationships xmlns="${pkg}/relationships"><Relationship Id="rId1" Type="${rel}/${type}" Target="${target}"/></Relationships>`;
  zip.file('_rels/.rels',relationship('officeDocument','xl/workbook.xml'));
  zip.file('xl/_rels/workbook.xml.rels',relationship('worksheet','worksheets/sheet1.xml'));
  zip.file('[Content_Types].xml',`<Types xmlns="${pkg}/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`);
  zip.file('xl/workbook.xml',`<workbook xmlns="${main}" xmlns:r="${rel}"><sheets><sheet name="${escape(title)}" sheetId="1" r:id="rId1"/></sheets></workbook>`);
  let view='',filter='';
  if(rowStyles){
    const colors=['23405B','DDEEFF','FFF0C2','FFDAD6','D9F0E7'];
    const styles='application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml';
    const extend=async(path,tag,item)=>zip.file(path,(await zip.file(path).async('string')).replace('</'+tag+'>',item+'</'+tag+'>'));
    await extend('xl/_rels/workbook.xml.rels','Relationships',`<Relationship Id="rId2" Type="${rel}/styles" Target="styles.xml"/>`);
    await extend('[Content_Types].xml','Types',`<Override PartName="/xl/styles.xml" ContentType="${styles}"/>`);
    zip.file('xl/styles.xml',`<styleSheet xmlns="${main}">
      <fonts count="2"><font><sz val="10"/><name val="Calibri"/></font><font><b/><color rgb="FFFFFFFF"/><sz val="10"/><name val="Calibri"/></font></fonts>
      <fills count="7"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill>
      ${colors.map(c=>'<fill><patternFill patternType="solid"><fgColor rgb="FF'+c+'"/><bgColor indexed="64"/></patternFill></fill>').join('')}</fills>
      <borders count="1"><border/></borders><cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
      <cellXfs count="6"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
      ${colors.map((_,i)=>'<xf numFmtId="0" fontId="'+(i===0?1:0)+'" fillId="'+(i+2)+'" borderId="0" xfId="0" applyFill="1" applyFont="1"/>').join('')}</cellXfs>
      <cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>`);
    view='<sheetViews><sheetView workbookViewId="0"><pane xSplit="3" topLeftCell="D1" activePane="topRight" state="frozen"/></sheetView></sheetViews>';
    if(filterRow) filter=`<autoFilter ref="A${filterRow}:${String.fromCharCode(64+values[filterRow-1].length)}${values.length}"/>`;
  }
  function sheetXml(values,widths,header,styles){
    const rows=values.map((row,i)=>{
      const style=styles?.[i]?` s="${styles[i]}"`:'';
      return '<row>'+row.map(value=>typeof value==='number' ? `<c${style}><v>${value}</v></c>` :
        `<c${style} t="inlineStr"><is><t>${escape(value)}</t></is></c>`).join('')+'</row>';
    }).join('');
    const cols=widths?widths.map((w,i)=>`<col min="${i+1}" max="${i+1}" width="${w}" customWidth="1"/>`).join(''):`<col min="1" max="1" width="45" customWidth="1"/><col min="2" max="${rowStyles?16:18}" width="21" customWidth="1"/>${rowStyles?'<col min="17" max="17" width="64" customWidth="1"/><col min="18" max="19" width="22" customWidth="1"/><col min="20" max="20" width="70" customWidth="1"/><col min="21" max="23" width="22" customWidth="1"/>':''}`;
    let pane=view,autoFilter=filter;
    if(widths && header){
      pane=`<sheetViews><sheetView workbookViewId="0"><pane xSplit="1" ySplit="${header}" topLeftCell="B${header+1}" activePane="bottomRight" state="frozen"/></sheetView></sheetViews>`;
      let end='';
      for(let n=widths.length;n>0;n=Math.floor((n-1)/26)) end=String.fromCharCode(65+(n-1)%26)+end;
      autoFilter=`<autoFilter ref="A${header}:${end}${values.length}"/>`;
    }
    return `<worksheet xmlns="${main}">${pane}<cols>${cols}</cols><sheetData>${rows}</sheetData>${autoFilter}</worksheet>`;
  }
  zip.file('xl/worksheets/sheet1.xml',sheetXml(values,widths,filterRow,rowStyles));
  if(additionalSheets.length){
    const append=async(path,tag,xml)=>{
      const content=await zip.file(path).async('string');
      zip.file(path,content.replace('</'+tag+'>',()=>xml+'</'+tag+'>'));
    };
    for(const [index,sheet] of additionalSheets.entries()){
      const n=index+2, id='sheet'+n;
      await append('xl/workbook.xml','sheets',`<sheet name="${escape(sheet.title)}" sheetId="${n}" r:id="${id}"/>`);
      await append('xl/_rels/workbook.xml.rels','Relationships',`<Relationship Id="${id}" Type="${rel}/worksheet" Target="worksheets/sheet${n}.xml"/>`);
      await append('[Content_Types].xml','Types',`<Override PartName="/xl/worksheets/sheet${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`);
      zip.file(`xl/worksheets/sheet${n}.xml`,sheetXml(sheet.values,sheet.widths,sheet.filterRow,sheet.rowStyles));
    }
  }
  return zip.generateAsync({type:'nodebuffer'});
}
