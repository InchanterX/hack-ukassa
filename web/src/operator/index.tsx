import React, { useEffect, useState } from 'react';
import type { UiModule } from '../ports';
import { activationTuple, call, lines, OperatorError, versionPath, type Candidate, type IntegrationList, type ReviewList, type Sources } from './api';
import './operator.css';

const emptySources = { store_api_url: '', openapi_url: '', docs_urls: '', allowed_api_urls: '', allowed_source_urls: '', allow_internal_addresses: false };
function Operator() {
  const [authenticated, setAuthenticated] = useState(false);
  const [checking, setChecking] = useState(true);
  const [password, setPassword] = useState('');
  const [list, setList] = useState<IntegrationList>({ versions: [] });
  const [selected, setSelected] = useState<Candidate | null>(null);
  const [plan, setPlan] = useState('');
  const [sources, setSources] = useState(emptySources);
  const [review, setReview] = useState<ReviewList | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  function fail(e: unknown) {
    if (e instanceof OperatorError && (e.status === 401 || e.status === 403)) { setAuthenticated(false); setSelected(null); setReview(null); setList({ versions: [] }); }
    setError(e instanceof OperatorError ? e.message : 'Не удалось выполнить запрос. Проверьте данные и повторите позже.');
  }
  async function refresh() { const data = await call<IntegrationList>('/api/operator/integration/versions'); setList(data); return data; }
  useEffect(() => { let mounted = true; call<IntegrationList>('/api/operator/integration/versions').then(data => { if (mounted) { setList(data); setAuthenticated(true); } }).catch(() => { /* An unauthenticated visitor sees only login. */ }).finally(() => { if (mounted) setChecking(false); }); return () => { mounted = false; }; }, []);
  async function run(action: () => Promise<void>) { setBusy(true); setError(''); setNotice(''); try { await action(); } catch (e) { fail(e); } finally { setBusy(false); } }
  function select(candidate: Candidate) { setSelected(candidate); setPlan(candidate.plan ? JSON.stringify(candidate.plan, null, 2) : ''); }
  async function loadVersion(id: string) { select(await call<Candidate>(versionPath(id))); }
  async function login(e: React.FormEvent) { e.preventDefault(); const value = password; setPassword(''); await run(async () => { await call('/api/operator/login', 'POST', { password: value }); await refresh(); setAuthenticated(true); setNotice('Вход выполнен.'); }); }
  async function logout() { await run(async () => { await call('/api/operator/logout', 'POST'); setAuthenticated(false); setSelected(null); setReview(null); setList({ versions: [] }); setSources(emptySources); setNotice('Вы вышли из кабинета.'); }); }
  async function saveSources(e: React.FormEvent) { e.preventDefault(); await run(async () => { const payload: Sources = { ...sources, docs_urls: lines(sources.docs_urls), allowed_api_urls: lines(sources.allowed_api_urls), allowed_source_urls: lines(sources.allowed_source_urls) }; await call('/api/operator/integration/sources', 'PUT', payload); setNotice('Источники сохранены. Активная версия не изменена.'); }); }
  async function generate() { await run(async () => { const candidate = await call<Candidate>('/api/operator/integration/candidates', 'POST', { action: 'generate' }); select(candidate); await refresh(); setNotice('Кандидат создан; проверьте его перед активацией.'); }); }
  async function edit() { if (!selected) return; let parsed: unknown; try { parsed = JSON.parse(plan); } catch { setError('План должен быть корректным JSON.'); return; } await run(async () => { const candidate = await call<Candidate>('/api/operator/integration/candidates', 'POST', { action: 'edit', base_version_id: selected.version_id, plan: parsed }); select(candidate); await refresh(); setNotice('Создана новая версия для проверки.'); }); }
  async function activate() { if (!selected) return; await run(async () => { const candidate = await call<Candidate>('/api/operator/integration/activate', 'POST', activationTuple(selected)); select(candidate); await refresh(); setNotice('Версия активирована.'); }); }
  async function reject() { if (!selected) return; await run(async () => { const candidate = await call<Candidate>(`${versionPath(selected.version_id)}/reject`, 'POST'); select(candidate); await refresh(); setNotice('Кандидат отклонён. Предыдущая активная версия сохранена.'); }); }
  return <div className="operator">
    {checking ? <p>Проверяем сессию оператора…</p> : !authenticated ? <form onSubmit={login}><p>Отдельный вход для сотрудников и интегратора.</p><label>Пароль оператора<input type="password" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)} /></label><button disabled={busy}>Войти</button></form> : <>
      <div className="operator-bar"><p>Сессия оператора активна</p><button type="button" disabled={busy} onClick={logout}>Выйти</button></div>
      <section><h3>Источники интеграции</h3><p>Укажите разрешённые адреса; сохранение не активирует интеграцию. Секреты в адресах не указывайте.</p><form onSubmit={saveSources}>
        <label>URL API магазина<input type="url" required value={sources.store_api_url} onChange={e => setSources({ ...sources, store_api_url: e.target.value })} /></label>
        <label>URL OpenAPI<input type="url" required value={sources.openapi_url} onChange={e => setSources({ ...sources, openapi_url: e.target.value })} /></label>
        {([['docs_urls', 'URL документации'], ['allowed_api_urls', 'Разрешённые URL API'], ['allowed_source_urls', 'Разрешённые URL источников']] as const).map(([key, title]) => <label key={key}>{title} (по одному на строку)<textarea required={key !== 'docs_urls'} value={sources[key]} onChange={e => setSources({ ...sources, [key]: e.target.value })} /></label>)}
        <label className="operator-check"><input type="checkbox" checked={sources.allow_internal_addresses} onChange={e => setSources({ ...sources, allow_internal_addresses: e.target.checked })} />Разрешить внутренние адреса</label><button disabled={busy}>Сохранить источники</button>
      </form></section>
      <section><h3>Версии интеграции</h3><p>Активная версия: <strong>{list.active_version_id ?? 'нет'}</strong></p><div className="operator-actions"><button type="button" disabled={busy} onClick={generate}>Создать кандидата</button><button type="button" disabled={busy} onClick={() => run(async () => { await refresh(); setNotice('Список обновлён.'); })}>Обновить список</button></div>
        {list.versions.length === 0 ? <p>Версий пока нет. Настройте источники и создайте кандидата.</p> : <ul>{list.versions.map(v => <li key={v.version_id}><button type="button" disabled={busy} onClick={() => run(() => loadVersion(v.version_id))}>Открыть {v.version_id}</button> — {v.state}{v.version_id === list.active_version_id ? ' (активная)' : ''}</li>)}</ul>}
      </section>
      {selected && <section><h3>Отчёт версии {selected.version_id}</h3><p>Состояние: {selected.state} · API: {selected.api_version ?? 'не указана'}</p><dl><dt>OpenAPI hash</dt><dd><code>{selected.openapi_hash}</code></dd><dt>Plan digest</dt><dd><code>{selected.plan_digest}</code></dd></dl>
        <h4>Возможности и состояние</h4>{selected.capabilities.length ? <ul>{selected.capabilities.map((c, i) => <li key={i}><strong>{c.name}</strong>: {c.status}{c.reason ? ` — ${c.reason}` : ''}{c.depends_on.length ? `; зависимости: ${c.depends_on.join(', ')}` : ''}</li>)}</ul> : <p>Возможности не указаны.</p>}
        <h4>Диагностика</h4>{selected.diagnostics.length ? <ul>{selected.diagnostics.map((d, i) => <li key={i}>{d.severity}: {d.code} — {d.message}{d.step_id ? `; шаг ${d.step_id}` : ''}{d.field ? `; поле ${d.field}` : ''}</li>)}</ul> : <p>Предупреждений и ошибок нет.</p>}
        <label>План сопоставлений (JSON)<textarea className="operator-plan" spellCheck={false} value={plan} onChange={e => setPlan(e.target.value)} /></label>{!selected.plan && <p>План недоступен. Введите исправленный JSON, чтобы создать новую версию.</p>}
        <div className="operator-actions"><button type="button" disabled={busy || !plan.trim()} onClick={edit}>Создать исправленную версию</button><button type="button" disabled={busy || selected.state !== 'candidate'} onClick={reject}>Отклонить кандидата</button><button type="button" disabled={busy || selected.state !== 'candidate' || !selected.plan} onClick={activate}>Активировать эту версию</button></div><p>Активация отправляет указанные выше ID, hash и digest. При конфликте обновите отчёт.</p>
      </section>}
      <section><h3>Оплаченные заказы для проверки</h3><p>Случаи требуют решения сотрудника; автоматический возврат не выполняется.</p><button type="button" disabled={busy} onClick={() => run(async () => { setReview(await call<ReviewList>('/api/operator/review')); })}>Загрузить случаи</button>{review && (review.cases.length ? <ul>{review.cases.map(c => <li key={c.order_id}>Заказ {c.order_id}; логический заказ {c.logical_order_id}; оплаченная версия {c.paid_version_id}; сумма {c.amount.minor} {c.amount.currency}; причина: {c.reason}</li>)}</ul> : <p>Случаев для проверки нет.</p>)}</section>
    </>}
    <div aria-live="polite">{error && <p className="operator-error" role="alert">{error}</p>}{notice && <p>{notice}</p>}</div>
  </div>;
}
const module: UiModule = { id: 'operator', title: 'Кабинет оператора', component: Operator };
export default module;
