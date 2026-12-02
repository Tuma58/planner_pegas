import {internalIntent} from './assistant-internal.mjs';
import {evidenceIntent} from './assistant-evidence.mjs';
import {safeShape,classifyRoute,bindRoute,eligibleRoutes,trainingExamples,referenceRoute} from './assistant-routing.mjs';
import {staffShiftIntent,staffShiftAnswer} from './assistant-staff-shifts.mjs';
import {agentSession,runDeepSeekAgent,renderAgentResult} from './deepseek-agent.mjs';
import {managesTasks,taskSnapshot} from './assistant-reports.mjs';
import {understandQuestion} from './assistant-language.mjs';
import {assistantReply,finishAssistantQuestion,resolveAssistantQuery} from './assistant-queries.mjs';

// One inference at a time. The SQLite row survives shutdown until a complete
// plan, any report snapshot and any handoff have committed together.
export function languageWorker(db,{env,sendMessage,staffSettings,notify,agentKey,teacher=classifyRoute,understand=understandQuestion}) {
  let running=false;
  async function drain() {
    if (running || env.ASSISTANT_LANGUAGE_ENABLED!=='true') return;
    running=true;
    try {
      for (;;) {
        const job=db.prepare("SELECT * FROM assistant_language_jobs WHERE state='pending' ORDER BY rowid LIMIT 1").get();
        if (!job) break;
        const verified=internalIntent(job.original) || evidenceIntent(job.original);
        if(verified){
          db.prepare("UPDATE assistant_language_jobs SET state='ready',operations=?,extra_queries='[]',elapsed_ms=0 WHERE user_id=? AND request_key=? AND state='pending'")
            .run(JSON.stringify([verified]),job.user_id,job.request_key);
          notify(job.user_id);
          continue;
        }
        const history=db.prepare(`SELECT q.question FROM assistant_inbox q
          JOIN assistant_inbox current ON current.user_id=q.user_id AND q.rowid<current.rowid
          WHERE current.user_id=? AND current.request_key=? AND datetime(q.created_at)>=datetime(current.created_at,'-30 minutes')
          ORDER BY q.rowid DESC LIMIT 4`).all(job.user_id,job.request_key).reverse().map(row=>row.question);
        const start=Date.now();
        const key=agentKey?.();
        const shape=key && safeShape(job.original);
        let taught=null,teacherFailed=false,localPlan=null;
        if(shape && shape!=='#'){
          const ready=eligibleRoutes(db);
          if(ready.length){
            try {
              const proposed=await classifyRoute(shape,history.map(safeShape).filter(Boolean),{env,examples:trainingExamples(db,shape)});
              const candidate=ready.includes(proposed.primary) && proposed.secondary==='none' && bindRoute(proposed,job.original,history);
              if(candidate){
                const who=db.prepare("SELECT * FROM users WHERE id=? AND active=1 AND deleted_at IS NULL").get(job.user_id);
                const evidence=who && resolveAssistantQuery(db,who,candidate.queries[0]);
                const checked=evidence && referenceRoute(candidate.queries[0],evidence);
                if(checked && JSON.stringify(checked)===JSON.stringify(proposed)) localPlan=candidate;
              }
            }catch{ /* An unverified local interpretation goes to the primary model. */ }
          }
        }
        if(!localPlan && shape && shape!=='#'){
          try {
            taught=await teacher(shape,history.map(safeShape).filter(Boolean),{key});
            db.prepare('UPDATE assistant_shadow SET teacher=? WHERE user_id=? AND request_key=?').run(JSON.stringify(taught),job.user_id,job.request_key);
          }catch{teacherFailed=true;}
        }
        if(key && !localPlan){
          const readOnly=taught && !['task','report','knowledge','staff_attendance','metrics','distance'].includes(taught.primary) && taught.secondary==='none';
          const session=shape && (!taught || readOnly) && agentKey()===key && agentSession(db,{id:job.user_id},job.original,history);
          if(session){
            let result;
            try {
              result=await runDeepSeekAgent(session,key,fetch,()=>agentKey()===key);
            } catch {
              result={external:false,calls:[],steps:[],conclusion:'Доступ к данным изменился. Повторите запрос.',fingerprint:''};
            }
            db.exec('BEGIN IMMEDIATE');
            try {
              db.prepare('INSERT OR REPLACE INTO assistant_agent_results VALUES(?,?,?)').run(job.user_id,job.request_key,JSON.stringify({...result,context:history.slice(-1)}));
              db.prepare("UPDATE assistant_language_jobs SET state='ready',operations=?,elapsed_ms=? WHERE user_id=? AND request_key=?").run('["external_agent"]',Date.now()-start,job.user_id,job.request_key);
              db.exec('COMMIT');
            } catch(error){db.exec('ROLLBACK');throw error;}
            notify(job.user_id);
            continue;
          }
        }
        let plan=null,state='unknown';
        try {
          if(localPlan) plan=localPlan;
          else if(taught) plan=bindRoute(taught,job.original,history);
          else if(shape==='#') plan=null;
          else plan=await understand(job.original,history,env);
          if(teacherFailed && !plan) state='unavailable';
          if (plan) state='ready';
        } catch { state='unavailable'; }
        const user=db.prepare('SELECT * FROM users WHERE id=? AND active=1 AND deleted_at IS NULL').get(job.user_id);
        const queries=plan?.queries || [job.original];
        // Keep the existing task confirmation / report export as the primary action.
        const types=plan?.operations || [];
        const action=types.includes('task') ? types.indexOf('task') : types.indexOf('report');
        const primary=queries[action<0 ? 0 : action];
        const extra=queries.filter((_,i)=>i!==(action<0 ? 0 : action));
        db.exec('BEGIN IMMEDIATE');
        try {
          const updated=db.prepare(`UPDATE assistant_language_jobs SET state=?,operations=?,extra_queries=?,elapsed_ms=?
            WHERE user_id=? AND request_key=? AND state='pending'`).run(state,JSON.stringify(plan?.operations||[]),
              JSON.stringify(extra),Date.now()-start,job.user_id,job.request_key);
          if (updated.changes && user) {
            db.prepare('UPDATE assistant_inbox SET question=? WHERE user_id=? AND request_key=?').run(primary,job.user_id,job.request_key);
            finishAssistantQuestion(db,user,job.request_key,primary,env,sendMessage,staffSettings(),job.original);
            if (managesTasks(user) && types.includes('report') && types.includes('task')) {
              const snapshot=taskSnapshot(db,user,queries[types.indexOf('report')]);
              db.prepare('INSERT OR IGNORE INTO assistant_reports VALUES(?,?,?)').run(user.id,job.request_key,JSON.stringify(snapshot));
            }
          }
          db.exec('COMMIT');
        } catch(error) { db.exec('ROLLBACK'); throw error; }
        notify(job.user_id);
      }
    } finally { running=false; }
  }
  return () => { drain().catch(error=>console.error('Помощник: обработка очереди',error.message)); };
}

export function languageReply(db,user,id,question,calculation) {
  const job=db.prepare('SELECT state,extra_queries,operations,original FROM assistant_language_jobs WHERE user_id=? AND request_key=?').get(user.id,id);
  if(job && (internalIntent(job.original) || evidenceIntent(job.original))){
    const current=question.startsWith(job.original.replace(/[?!.,]+$/,'')) ? question : job.original;
    return {...assistantReply(db,user,id,current,calculation),languageRead:true};
  }
  if (job?.state==='pending') return {status:'processing',text:'Разбираю вопрос…'};
  if(job && staffShiftIntent(job.original) && !staffShiftIntent(question)){
    const recovered=staffShiftAnswer(db,user,job.original);
    if(recovered.status!=='clarify') return {...recovered,languageRead:true};
  }
  if(job?.operations==='["external_agent"]'){
    const row=db.prepare('SELECT result_json FROM assistant_agent_results WHERE user_id=? AND request_key=?').get(user.id,id);
    if(!row) return {status:'missing',text:'Ответ недоступен.'};
    const result=JSON.parse(row.result_json);
    return renderAgentResult(agentSession(db,user,job.original,result.context),result);
  }
  // Старые версии переписывали запрос о водителе в номер машины.
  // При наличии оригинала сверяем график самого водителя.
  const current=job?.operations==='["shift"]' && /пересмен\p{L}*\s+у\s+\p{L}/iu.test(job.original) ? job.original : question;
  const primary=assistantReply(db,user,id,current,calculation);
  if (!job) return primary;
  if (primary.status==='denied') return {...primary,languageRead:true};
  const extra=JSON.parse(job.extra_queries).map(query=>assistantReply(db,user,id,query,calculation));
  if (extra.some(r=>r.status==='denied')) return {status:'denied',text:'Недостаточно прав для составного запроса.'};
  if(job.state==='unknown' && primary.status==='missing'){
    return {...primary,languageRead:true,text:'Не удалось определить источник для ответа. Уточните, о каком сотруднике, машине или процессе идёт речь и за какой период нужны данные.'};
  }
  if (job.state==='unavailable' && primary.status==='missing') {
    return {...primary,languageRead:true,text:'Модель временно недоступна. '+primary.text};
  }
  let recipientId;
  if (primary.status==='task' && /(?:^|\s)(ему|ей)(?:\s|[.,?!]|$)/iu.test(job.original)) {
    const prior=db.prepare(`SELECT t.to_user_id FROM assistant_inbox q JOIN assistant_inbox current ON current.user_id=q.user_id
      LEFT JOIN assistant_task_links l ON l.user_id=q.user_id AND l.request_key=q.request_key
      LEFT JOIN arm_tasks t ON t.id=l.task_id
      WHERE current.user_id=? AND current.request_key=? AND q.rowid<current.rowid
      AND datetime(q.created_at)>=datetime(current.created_at,'-30 minutes') ORDER BY q.rowid DESC LIMIT 1`).get(user.id,id);
    recipientId=prior?.to_user_id;
  }
  const parts=[primary,...extra];
  return {...primary,analysis:parts.some(r=>r.analysis),recipientId,languageRead:true,hasReport:managesTasks(user) && JSON.parse(job.operations).includes('report'),text:[primary.text,...extra.map(r=>r.text)].join('\n')};
}
