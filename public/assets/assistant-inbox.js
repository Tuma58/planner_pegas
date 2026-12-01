import { api } from './api.js';
async function request(path = '', payload) {
  const response = await fetch('/api/assistant/inbox' + path, payload ? {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload)
  } : { cache: 'no-store' });
  if (!response.ok) throw new Error('Помощник временно недоступен.');
  return response.json();
}

async function mount() {
  let history = await request();
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'icon-button assistant-trigger';
  button.title = 'Помощник';
  button.setAttribute('aria-label', 'Помощник');
  button.innerHTML = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="4" y="7" width="16" height="13" rx="3"/><path d="M12 4v3M10 4h4M2 12v4m20-4v4M8 12h2m4 0h2M9 16h6"/></svg>';
  document.querySelector('.topbar .profile').prepend(button);

  const dialog = document.createElement('dialog');
  dialog.className = 'assistant-dialog';
  dialog.setAttribute('aria-label', 'Помощник');
  dialog.innerHTML = '<div class="assistant-heading"><strong>Помощник</strong><button type="button" class="icon-button" aria-label="Свернуть помощника" title="Свернуть помощника">×</button></div><form><label for="assistant-question">Вопрос по Планеру</label><textarea id="assistant-question" required maxlength="500" rows="3"></textarea><button class="button" type="submit">Отправить</button></form><p role="status"></p><div class="assistant-answer"></div><details><summary>История</summary><ul></ul></details>';
  document.body.append(dialog);
  const form = dialog.querySelector('form');
  const field = dialog.querySelector('textarea');
  const submit = form.querySelector('button');
  const status = dialog.querySelector('[role=status]');
  const result = dialog.querySelector('.assistant-answer');
  const list = dialog.querySelector('ul');
  const notice = document.createElement('button');
  notice.type = 'button';
  notice.className = 'button assistant-notice';
  notice.hidden = true;
  document.body.append(notice);

  let selected;
  let attempt;
  let renderedReply;
  const started=new Map();
  const announced = new Set();
  function renderHistory() {
    list.replaceChildren(...history.items.map(item => {
      const li = document.createElement('li');
      const entry = document.createElement('button');
      entry.type = 'button';
      entry.className = 'button ghost';
      entry.textContent = item.question + ((item.unread || item.languageUnread) ? ' · Новый ответ' : '');
      entry.addEventListener('click', () => openResult(item.id));
      li.append(entry);
      return li;
    }));
  }

  function open() {
    if (!dialog.open) dialog.showModal();
    notice.hidden = true;
    button.classList.toggle('has-result', history.items.some(item => item.unread || item.languageUnread));
    if (renderedReply?.id === selected) markRead(renderedReply);
    field.focus();
  }

  async function openResult(id, announce = false) {
    selected = id;
    renderedReply = null;
    status.textContent = 'Ищу ответ…';
    result.textContent = '';
    try {
      const reply = await request('/' + id);
      if (selected !== id) return;
      status.textContent = '';
      result.textContent = [reply.text, reply.source].filter(Boolean).join('\n');
      if (reply.status === 'processing') {
        setTimeout(() => { if (selected===id) openResult(id,announce); },1500);
        return;
      }
      if(reply.tripId){
        const link=document.createElement('a');
        link.href='/planner?trip='+encodeURIComponent(reply.tripId);
        link.textContent='Открыть рейс';
        result.append(document.createElement('br'),link);
      }
      if (reply.status==='sent') {
        const link=document.createElement('a');
        link.href='/planner?dm='+encodeURIComponent(reply.recipientId);
        link.textContent='Открыть диалог';
        result.append(document.createElement('br'),link);
      }
      if (reply.status==='message') {
        const {items}=await api('/api/chat/users');
        if (selected!==id) return;
        const draft=document.createElement('form');
        draft.innerHTML='<label>Получатель<select required name="recipient"><option value="">Выберите сотрудника</option></select></label><label>Сообщение<textarea required maxlength="500" name="text"></textarea></label><button type="submit" class="button">Отправить сообщение</button>';
        const words=reply.person.toLowerCase().replaceAll('ё','е').split(/\s+/);
        const matches=items.filter(p=>words.every(w=>p.full_name.toLowerCase().replaceAll('ё','е').split(/\s+/).some(n=>w===n || w.replace(/(?:овой|евой|иной)$/u,ending=>ending.slice(0,-2)+'а')===n || w.replace(/[ую]$/u,'')===n || w.replace(/е$/u,'а')===n)));
        for(const p of (matches.length?matches:items)) draft.elements.recipient.add(new Option(p.full_name,p.id));
        if(matches.length===1) draft.elements.recipient.value=matches[0].id;
        draft.elements.text.value=reply.body;
        draft.onsubmit=async event=>{
          event.preventDefault();
          const confirm=draft.querySelector('button');
          confirm.disabled=true;
          try {
            await request('/'+id,{confirmMessage:true,recipientId:draft.elements.recipient.value,text:draft.elements.text.value});
            if(selected===id) await openResult(id);
          } catch(error){status.textContent=error.message;confirm.disabled=false;}
        };
        result.append(draft);
      }
      if (reply.status === 'clarify') {
        const clarification = document.createElement('form');
        clarification.innerHTML = '<label>Уточнение<input required maxlength="300"></label><button type="submit" class="button">Уточнить</button>';
        const original = history.items.find(item=>item.id===id)?.question;
        clarification.onsubmit = async event => {
          event.preventDefault();
          const submit = clarification.querySelector('button');
          submit.disabled=true;
          try {
            await request('/'+id,{original,detail:clarification.querySelector('input').value});
            await refresh();
            if (selected===id) await openResult(id);
          } catch(error) { status.textContent=error.message; submit.disabled=false; }
        };
        result.append(clarification);
      }
      if (reply.status === 'report' || reply.hasReport) {
        for (const format of ['xlsx','pptx']) {
          const link = document.createElement('a');
          link.className = 'button ghost small';
          link.href = '/api/assistant/inbox/' + id + '.' + format;
          link.textContent = format.toUpperCase();
          result.append(document.createTextNode(' '), link);
        }
      }
      if (reply.status === 'task') {
        const { people } = await api('/api/arm/people');
        if (selected !== id) return;
        const draft = document.createElement('form');
        draft.innerHTML = '<label>Исполнитель<select name="toUserId" required><option value="">Выберите сотрудника</option></select></label><label>Что сделать<input name="title" maxlength="300" required></label><label>Срок<input type="datetime-local" name="due" required></label><label>Критерий выполнения<textarea name="criterion" required maxlength="2000"></textarea></label><button class="button" type="submit">Подтвердить постановку задачи</button>';
        const question = history.items.find(item => item.id === id)?.question || '';
        draft.elements.title.value = question.replace(/^.*?задачу\s*/iu,'').slice(0,300) || question;
        const matches = [];
        for (const person of people.filter(person => !person.driver)) {
          draft.elements.toUserId.add(new Option(person.name,person.id));
          if (question.toLowerCase().includes(person.name.toLowerCase())) matches.push(person.id);
        }
        if (matches.length === 1) draft.elements.toUserId.value = matches[0];
        else if (!matches.length && people.some(person=>person.id===reply.recipientId && !person.driver)) {
          draft.elements.toUserId.value=reply.recipientId;
        }
        draft.onsubmit = async event => {
          event.preventDefault();
          const confirm = draft.querySelector('button');
          confirm.disabled = true;
          try {
            await api('/api/arm/tasks',{method:'POST',body:JSON.stringify({
              assistantRequestId:id,title:draft.elements.title.value,toUserId:draft.elements.toUserId.value,
              dueAt:new Date(draft.elements.due.value).toISOString(),body:draft.elements.criterion.value
            })});
            if (selected === id) await openResult(id);
          } catch (error) {
            status.textContent = error.message;
            confirm.disabled = false;
          }
        };
        result.append(draft);
      }
      if(['answered','clarify','missing'].includes(reply.status)){
        const feedback=document.createElement('details');
        feedback.innerHTML='<summary>Сообщить об ошибке</summary><label>Что исправить <select><option value="object">Объект</option><option value="period">Период</option><option value="source">Источник факта</option><option value="action">Рекомендацию</option><option value="clarification">Лишнее уточнение</option></select></label><button type="button">Сохранить замечание</button>';
        const save=feedback.querySelector('button');
        save.onclick=async()=>{
          save.disabled=true;
          try{await request('/'+id,{feedback:feedback.querySelector('select').value});feedback.textContent='Замечание сохранено.';}
          catch(error){save.disabled=false;status.textContent=error.message;}
        };
        result.append(feedback);
      }
      if (started.has(id)) {
        const start=started.get(id);
        started.delete(id);
        requestAnimationFrame(()=>requestAnimationFrame(()=>{
          if (selected===id && dialog.open) request('/'+id,{displayMs:Math.round(performance.now()-start)}).catch(()=>{});
        }));
      }
      if (reply.messageId || reply.languageRead) {
        renderedReply = { id, messageId: reply.messageId, languageRead: reply.languageRead };
        if (dialog.open) markRead(renderedReply);
      }
      if (announce && !dialog.open) {
        notice.textContent = reply.status === 'clarify' ? 'Помощник просит уточнение' : 'Помощник обработал вопрос';
        notice.hidden = false;
        button.classList.add('has-result');
      }
    } catch (error) {
      if (selected !== id) return;
      status.textContent = error.message;
      if (announce && !dialog.open) {
        notice.textContent = 'Не удалось получить ответ';
        notice.hidden = false;
      }
    }
  }

  button.addEventListener('click', open);
  notice.addEventListener('click', () => {
    const unread = history.items.find(item => item.unread || item.languageUnread);
    open();
    if (unread) openResult(unread.id);
  });
  dialog.querySelector('.assistant-heading button').addEventListener('click', () => dialog.close());
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const question = field.value.trim();
    if (!question || submit.disabled) return;
    if (attempt?.question !== question) attempt = { id: crypto.randomUUID(), question };
    submit.disabled = true;
    started.set(attempt.id,performance.now());
    status.textContent = 'Отправляю…';
    try {
      const { id } = await request('', attempt);
      attempt = null;
      field.value = '';
      history.items = [{ id, question }, ...history.items.filter(item => item.id !== id)].slice(0, 30);
      renderHistory();
      await openResult(id, true);
    } catch (error) {
      status.textContent = error.message;
    } finally {
      submit.disabled = false;
    }
  });
  async function markRead(reply) {
    try {
      await request('/' + reply.id, { messageId: reply.messageId, languageRead:reply.languageRead });
      await refresh();
    } catch { /* сохранённый ответ можно открыть повторно */ }
  }

  async function refresh() {
    history = await request();
    renderHistory();
    const unread = history.items.filter(item => item.unread || item.languageUnread);
    if (unread.length) button.classList.add('has-result');
    else if (notice.hidden) button.classList.remove('has-result');
    const unseen = unread.filter(item => !announced.has(item.id));
    if (!dialog.open && unseen.length) {
      notice.textContent = 'Новый ответ в помощнике';
      notice.hidden = false;
      unseen.forEach(item => announced.add(item.id));
    }
  }

  const refreshVisible = () => {
    if (!document.hidden) refresh().catch(() => {});
  };
  renderHistory();
  if (history.items.some(item => item.unread || item.languageUnread)) refreshVisible();
  const events = new EventSource('/api/assistant/events');
  events.onmessage = refreshVisible;
  events.onopen = refreshVisible;
  setInterval(() => {
    if (events.readyState !== EventSource.OPEN) refreshVisible();
  }, 15_000);
  document.addEventListener('visibilitychange', refreshVisible);
}

mount().catch(() => {});
