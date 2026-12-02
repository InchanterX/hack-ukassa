'use strict';
const el = id => document.getElementById(id);
const state = { operator:false, candidate:null, active:null, basket:new Map(), order:null, last:null, cancelKey:null, busy:false };
const text = (tag, content) => {const node=document.createElement(tag);node.textContent=content;return node;};
const money = p => { const cents=BigInt(p.price_minor); return `${cents/100n}.${String(cents%100n).padStart(2,'0')} ${p.currency}`; };
async function api(path, body, headers={}) {
  const response = await fetch(path, {method:body===undefined?'GET':'POST', headers:{'Content-Type':'application/json','X-Demo-Action':'1',...headers}, ...(body===undefined?{}:{body:JSON.stringify(body)})});
  const data = await response.json();
  if (!response.ok) throw new Error(typeof data.detail==='string'?data.detail:JSON.stringify(data));
  return data;
}
function controls() {
  for(const id of ['login-button','search-button','kvass-button']) el(id).disabled=state.busy;
  for(const id of ['generate-button','journal-button']) el(id).disabled=state.busy||!state.operator;
  el('confirm-button').disabled=state.busy||!state.operator||!state.candidate;
  el('prepare-button').disabled=state.busy||!state.active||!state.basket.size;
  el('read-button').disabled=state.busy||!state.order;
  el('cancel-button').disabled=state.busy||!state.order||state.order.status!=='reserved';
  el('repeat-button').disabled=state.busy||!state.last;
}
async function work(task) {
  if(state.busy)return; state.busy=true;controls();el('error').hidden=true;
  try {await task();} catch(error){el('error').textContent=error.message;el('error').hidden=false;}
  finally {try {await refreshStatus();} catch(error) {el('error').textContent += ' Ошибка обновления статуса: '+error.message; el('error').hidden=false;} state.busy=false;controls();}
}
async function refreshStatus() {
  const status=await api('/status'); state.active=status.active_version;
  el('status').textContent=`Активная версия: ${status.active_version||'нет'} · API: ${status.variant||'не выбран'} · генераций ${status.generation_count}/${status.generation_limit||3}${status.generation_count >= (status.generation_limit||3) ? " · Лимит исчерпан" : ""}`;
}
function renderPlan(plan) {
  state.candidate=plan;el('plan-empty').hidden=true;el('plan-body').hidden=false;
  el('version').textContent=`Предложена версия ${plan.id}. Hash OpenAPI: ${plan.openapi_hash}. Digest: ${plan.plan_digest}.`;
  el('mappings').replaceChildren();
  for(const [name,cap] of Object.entries(plan.configuration.capabilities)) {
    const row=document.createElement('tr');
    row.append(text('td',name),text('td',cap.steps.map(s=>`${s.id}: ${s.operation} (${JSON.stringify(s.args)})`).join('\n→ ')),text('td',cap.mutates.join(', ')||'Нет'));el('mappings').append(row);
  }
  el('warnings').textContent=`Предупреждения: ${plan.configuration.warnings.join('; ')||'нет'}`;
  el('unsupported').textContent=`Не поддерживается: ${plan.configuration.unsupported.join(', ')||'нет'}`;
  el('configuration').textContent=JSON.stringify(plan,null,2);
}
async function call(tool, arguments_) {
  state.last={tool,arguments:arguments_}; const result=await api('/demo/call',state.last);
  if(['prepare_order','get_order','cancel_order'].includes(tool)){state.order=result;el('order').textContent=JSON.stringify(result,null,2);}
  if(state.operator) {const report=await api('/exports/report');el('journal').textContent=JSON.stringify(report.tool_calls,null,2);}
  else el('journal').textContent=JSON.stringify({tool,result},null,2);
  return result;
}
function renderBasket(){
  const box=el('basket');box.replaceChildren();if(!state.basket.size)box.append(text('p','Выберите товары из результатов поиска.'));
  for(const [key,item] of state.basket){const row=document.createElement('div');row.className='product';row.append(text('p',`${item.title}: ${item.quantity} × ${item.variant}`));const remove=text('button','Убрать');remove.type='button';remove.setAttribute('aria-label',`Убрать ${item.title}`);remove.onclick=()=>{state.basket.delete(key);renderBasket();controls();};row.append(remove);box.append(row);}
}
async function search(query){
  const result=await call('search_products',{query});const box=el('catalog');box.replaceChildren();
  if(!result.products.length)box.append(text('p','Ничего не найдено. Измените запрос.'));
  for(const product of result.products){
    const row=document.createElement('div');row.className='product';
    const description=text('p',`${product.title} · ${money(product)} · доступно ${product.available} `);
    const url=new URL(product.url,window.location.origin);
    if(url.origin===window.location.origin && url.pathname.startsWith('/products/')){const link=text('a','Страница товара');link.href=url.href;description.append(link);}
    row.append(description);
    const variants=document.createElement('select');variants.setAttribute('aria-label',`Вариант ${product.title}`);for(const v of product.variants){const option=text('option',v);option.value=v;variants.append(option);}
    const quantity=document.createElement('input');quantity.type='number';quantity.min='1';quantity.max=String(Math.min(product.available,20));quantity.value='1';quantity.setAttribute('aria-label',`Количество ${product.title}`);
    const add=text('button','Выбрать');add.disabled=product.available===0;add.onclick=()=>{const q=Number(quantity.value);if(!Number.isInteger(q)||q<1||q>Math.min(product.available,20)){quantity.reportValidity();return;}state.basket.set(product.id+variants.value,{product_id:product.id,title:product.title,variant:variants.value,quantity:q});renderBasket();controls();};
    const inspect=text('button','Подробнее');inspect.onclick=()=>work(async()=>{el('order').textContent=JSON.stringify(await call('get_product',{product_id:product.id}),null,2);});
    row.append(variants,quantity,add,inspect);box.append(row);
  }
}
el('operator-login').onsubmit=event=>{event.preventDefault();work(async()=>{
  const credential=el('operator-key').value;el('operator-key').value='';
  await api('/sessions/integrator',{}, {Authorization:`Bearer ${credential}`});
  state.operator=true;el('operator-status').textContent='Оператор авторизован. Доступны генерация, подтверждение и экспорт.';
});};
el('generate-button').onclick=()=>work(async()=>renderPlan(await api('/integrations/generate',{variant:el('variant').value,mode:el('mode').value})));
el('confirm-button').onclick=()=>work(async()=>{const p=state.candidate;await api(`/integrations/${p.id}/confirm`,{plan_digest:p.plan_digest,openapi_hash:p.openapi_hash});state.order=null;state.last=null;el('order').textContent='Версия подтверждена. Можно подготовить заказ.';});
el('search-button').onclick=()=>work(()=>search(el('query').value));el('kvass-button').onclick=()=>work(()=>{el('query').value='квас';return search('квас');});
el('prepare-button').onclick=()=>work(async()=>{state.cancelKey=crypto.randomUUID();await call('prepare_order',{items:[...state.basket.values()].map(({product_id,variant,quantity})=>({product_id,variant,quantity})),idempotency_key:crypto.randomUUID()});});
el('read-button').onclick=()=>work(()=>call('get_order',{order_id:state.order.id}));
el('cancel-button').onclick=()=>work(()=>call('cancel_order',{order_id:state.order.id,idempotency_key:state.cancelKey}));
el('repeat-button').onclick=()=>work(()=>call(state.last.tool,state.last.arguments));
el('journal-button').onclick=()=>work(async()=>{el('journal').textContent=JSON.stringify((await api('/exports/report')).tool_calls,null,2);});
async function initialize() {
  if (state.busy) return;
  el('retry-init').hidden=true; el('status').textContent='Подключение…';
  state.busy=true; controls(); el('error').hidden=true;
  try { await api('/sessions/buyer',{}); await refreshStatus(); }
  catch(error) { el('status').textContent='Не удалось подключиться.'; el('error').textContent=`Ошибка подключения: ${error.message}`; el('error').hidden=false; el('retry-init').hidden=false; }
  finally { state.busy=false; controls(); }
}
el('retry-init').onclick=initialize;
initialize();
