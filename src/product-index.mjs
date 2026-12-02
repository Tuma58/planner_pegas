import {createHash} from 'node:crypto';
import {readFileSync,readdirSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';
import {GUIDES} from '../public/assets/guide.js';
import {kbTokens,kbStem} from '../public/assets/kb.js';

const root=fileURLToPath(new URL('../',import.meta.url));
const skipWords=new Set(kbTokens('репозиторий репозитории коде коду исходниках исходники реализован реализована реализовано найти найди покажи планере планер устроен устроена устроено работает работает видны доступны разделы источники'));
function terms(text){
  return [...new Set(kbTokens(text).filter(w=>!skipWords.has(w) && !/^\d+$/.test(w)).map(kbStem))];
}
const digest=text=>createHash('sha256').update(text).digest('hex');
const fingerprint=word=>digest(word).slice(0,16);

// В индекс техматериалов попадают отпечатки слов, путь и номер строки.
// Ни исходный текст, ни значения из примеров в ответы не переносятся.
export function buildProductIndex(base=root){
  const files=[];
  function walk(dir){
    for(const entry of readdirSync(join(base,dir),{withFileTypes:true})){
      const path=join(dir,entry.name);
      if(entry.isDirectory() && !entry.name.startsWith('.') && entry.name!=='vendor') walk(path);
      if(entry.isFile() && /\.(?:m?js|sql|md|py|html|css)$/i.test(entry.name) && !/secret|credential|\.env|\.min\./i.test(path)) files.push(path);
    }
  }
  for(const dir of ['src','public','scripts','docs','test']) walk(dir);
  const hash=createHash('sha256'), blocks=[];
  for(const path of files.sort()){
    const content=readFileSync(join(base,path),'utf8');
    hash.update(path).update('\0').update(content).update('\0');
    const lines=content.split('\n');
    for(let i=0;i<lines.length;i+=40){
      const body=lines.slice(i,i+40).join('\n');
      const words=terms(path+' '+body);
      const symbols=[...body.matchAll(/(?:export\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(/g)].map(m=>m[1]);
      const tables=[...new Set([...body.matchAll(/(?:CREATE TABLE IF NOT EXISTS|FROM|JOIN)\s+([a-z][a-z0-9_]{2,60})\b/g)].map(m=>m[1]))];
      if(words.length) blocks.push({path,line:i+1,keys:words.map(fingerprint),symbols,tables});
    }
  }
  const paragraphs=GUIDES.flatMap(guide=>Array.from(guide.html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi),match=>{
    const text=match[1].replace(/<[^>]+>/g,' ').replace(/\s+/g,' ').trim();
    return {view:guide.id,title:guide.title,text,keys:terms(guide.title+' '+text).map(fingerprint)};
  }));
  return {version:hash.digest('hex').slice(0,12),blocks,paragraphs};
}

let cached;
function index(){
  if(!cached){
    try{cached=JSON.parse(readFileSync(new URL('../product-index.json',import.meta.url),'utf8'));}
    catch(error){
      if(error.code!=='ENOENT' || process.env.NODE_ENV==='production') throw error;
      cached=buildProductIndex();
    }
  }
  return cached;
}

export function searchProductIndex(question,{technical=false,views=[]}={}){
  const {version,blocks,paragraphs}=index();
  const keys=terms(question).map(fingerprint);
  const identifiers=new Set(question.toLowerCase().match(/[a-z_][a-z0-9_]*/g)||[]);
  const pool=technical?blocks:paragraphs.filter(row=>views.includes(row.view));
  const freq=new Map();
  const candidates=[];
  for(const row of pool){
    const hits=keys.filter(k=>row.keys.includes(k));
    for(const k of hits) freq.set(k,(freq.get(k)||0)+1);
    if(hits.length) candidates.push({row,hits});
  }
  const ranked=candidates.filter(r=>r.hits.length>=Math.ceil(keys.length/2)).map(({row,hits})=>({
    row,score:hits.reduce((n,k)=>n+Math.log(1+pool.length/freq.get(k)),0)
      +(technical && row.symbols.some(name=>identifiers.has(name.toLowerCase()))?100:0)
      +(technical && row.path.startsWith('src/')?0.1:0)
  })).sort((a,b)=>b.score-a.score);
  const first=ranked[0]?.row;
  return {version,found:first && (technical?[first.path+':'+first.line,first.symbols.length?'Функции: '+first.symbols.join(', '):'',first.tables.length?'Таблицы: '+first.tables.join(', '):''].filter(Boolean).join(' · '):first.text),section:first?.title};
}
