import React, { useEffect, useState } from 'react';
import type { components } from '../../../server/src/generated/browser-api';
import type { Product, Money } from '../../../server/src/generated/store-tools';

type Order = components['schemas']['Order'];
export function money(value: Money) { return `${value.minor.replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} коп. ${value.currency}`; }
// Product destinations come from server-persisted structured store records, never
// model prose. When the server supplies its configured host policy, enforce it here
// too; this prevents a compromised/old result from turning into an arbitrary
// browser destination while still allowing a separately configured store CDN.
function hostAllowed(url: URL, allowedHosts?: readonly string[]): boolean {
  return Array.isArray(allowedHosts) && allowedHosts.some(raw => {
    try {
      if (typeof raw !== 'string' || /[\\\s]/.test(raw)) return false;
      const allowed = new URL(raw);
      if (allowed.protocol !== 'https:' || allowed.username || allowed.password || allowed.search || allowed.hash) return false;
      const prefix = allowed.pathname;
      return url.origin === allowed.origin && (url.pathname === prefix || url.pathname.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`));
    } catch { return false; }
  });
}
export function safeUrl(value: string | undefined, payment = false, allowedHosts?: readonly string[]): string | undefined {
  if (!value || !/^https:\/\//i.test(value) || /[\\\u0000-\u0020\u007f]/.test(value)) return;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || (!payment && !hostAllowed(url, allowedHosts))) return;
    if (payment && !['yookassa.ru', 'yoomoney.ru'].includes(url.hostname)) return;
    return url.href;
  } catch { /* malformed URL */ }
  return;
}
type History = { product_id: string; points: { date: string; price: Money }[] };
export function HistoryView({ history, currency }: { history: History; currency: string }) {
  if (!history.points.length || !history.points.every(p => p && typeof p.date === 'string' && p.price && typeof p.price.minor === 'string' && Number.isFinite(Date.parse(p.date)) && p.price.currency === currency && /^(0|[1-9][0-9]*)$/.test(p.price.minor))) return null;
  const values = history.points.map(p => Number(p.price.minor));
  if (!values.every(Number.isSafeInteger)) return null;
  const min = Math.min(...values), max = Math.max(...values);
  const points = values.map((value, i) => `${values.length === 1 ? 50 : i * 100 / (values.length - 1)},${90 - (value - min) * 80 / (max - min || 1)}`).join(' ');
  return <section><h5>История цены</h5><svg viewBox="0 0 100 100" role="img" aria-label="График истории цены"><polyline points={points} fill="none" stroke="currentColor" strokeWidth="2" /></svg><ul>{history.points.map((p, i) => <li key={i}>{p.date}: {money(p.price)}</li>)}</ul></section>;
}
function ProductHistory({ resultId, product }: { resultId: string; product: Product }) {
  const [history, setHistory] = useState<History>();
  useEffect(() => { const controller = new AbortController(); void fetch(`/api/results/${encodeURIComponent(resultId)}/products/${encodeURIComponent(product.product_id)}/price-history`, { credentials: 'same-origin', signal: controller.signal }).then(r => r.ok ? r.json() : undefined).then((value: History | undefined) => { if (value?.product_id === product.product_id && Array.isArray(value.points)) setHistory(value); }).catch(() => {}); return () => controller.abort(); }, [resultId, product.product_id]);
  return history ? <HistoryView history={history} currency={product.price.currency} /> : null;
}
export function Products({ products, resultId, historyEnabled = false, allowedHosts }: { products: Product[]; resultId?: string; historyEnabled?: boolean; allowedHosts?: readonly string[] }) {
  const comparable = products.length > 1 ? (products[0].characteristics ?? []).filter(c => products.slice(1).every(p => p.characteristics?.some(x => x.name === c.name && x.unit === c.unit && x.value_type === c.value_type))) : [];
  return <><div className="w-products">{products.map((p, i) => <article className="w-card" key={`${p.product_id}-${i}`}>
    {safeUrl(p.image_url, false, allowedHosts) ? <img src={safeUrl(p.image_url, false, allowedHosts)} alt={p.name} /> : <div className="w-placeholder" aria-label="Нет изображения">Нет изображения</div>}
    <h4>{p.name}</h4><strong>{money(p.price)}</strong>{p.discount && <p>Скидка: {money(p.discount)}</p>}{p.description && <p>{p.description}</p>}
    {historyEnabled && resultId && <ProductHistory resultId={resultId} product={p} />}
    {safeUrl(p.url, false, allowedHosts) && <a href={safeUrl(p.url, false, allowedHosts)} target="_blank" rel="noopener noreferrer">Открыть товар</a>}
  </article>)}</div>{comparable.length > 0 && <div className="w-table"><table><caption>Сравнение характеристик</caption><thead><tr><th>Характеристика</th>{products.map((p, i) => <th key={i}>{p.name}</th>)}</tr></thead><tbody>{comparable.map((c, i) => <tr key={i}><th>{c.name}{c.unit ? `, ${c.unit}` : ''}</th>{products.map((p, j) => <td key={j}>{String(p.characteristics?.find(x => x.name === c.name && x.unit === c.unit && x.value_type === c.value_type)?.value ?? '—')}</td>)}</tr>)}</tbody></table></div>}</>;
}
function Snapshot({ snapshot, title }: { snapshot: Order['snapshot']; title: string }) { return <div><h4>{title} — {snapshot.version_id}</h4><ul>{snapshot.lines.map((l, i) => <li key={i}>{l.name} × {l.quantity} — {money(l.line_total)}</li>)}</ul><p>Получение: {snapshot.fulfillment.method}; итого: {money(snapshot.total)}</p></div>; }
export function OrderCard({ order, busy, onConsent, onPayment }: { order: Order; busy: boolean; onConsent: (o: Order, d: 'confirm' | 'decline') => void; onPayment: (o: Order) => void }) {
  const ack = order.business_ack;
  const success = order.status === 'paid_confirmed' && ack?.fulfillment_outcome === 'fulfilled' && ack.reservation_status === 'committed';
  const review = order.status === 'requires_review' && ack?.fulfillment_outcome === 'cannot_fulfill' && (ack.reservation_status === 'released' || ack.reservation_status === 'expired') && !!ack.reason;
  const unknown = order.attempt?.status === 'unknown';
  const link = order.consent === 'confirmed' && order.attempt?.version_id === order.current_version_id && ['created', 'pending'].includes(order.attempt.status) ? safeUrl(order.attempt.payment_url, true) : undefined;
  return <article className="w-order"><Snapshot snapshot={order.snapshot} title="Текущая версия" />{order.paid_snapshot && <Snapshot snapshot={order.paid_snapshot} title="Оплаченная версия" />}
    {unknown ? <p>◌ Проверяем результат операции. Статус обновится после подтверждения</p> : success ? <p>✓ Заказ оформлен</p> : review ? <p>⚠ Оплата: succeeded; доставка уведомления: delivered. Требуется сотрудник: {ack?.reason}</p> : order.status === 'paid_pending_business' || order.status === 'paid_confirmed' || order.status === 'requires_review' ? <p>◷ Оплата получена, оформление заказа завершается</p> : order.status === 'canceled' ? <p>✕ Заказ отменён</p> : order.status === 'awaiting_payment' && order.attempt ? <p>◷ Ожидаем оплату</p> : null}
    {order.status === 'awaiting_confirmation' && order.consent === 'none' && order.snapshot.version_id === order.current_version_id && <div className="w-actions"><button disabled={busy} onClick={() => onConsent(order, 'confirm')}>Подтвердить</button><button disabled={busy} onClick={() => onConsent(order, 'decline')}>Не подтверждать</button></div>}
    {order.status === 'awaiting_payment' && order.consent === 'confirmed' && !order.attempt && <button disabled={busy} onClick={() => onPayment(order)}>Получить ссылку для оплаты</button>}
    {link && <a href={link} target="_blank" rel="noopener noreferrer">Оплатить в ЮKassa</a>}
    {order.refunds.map(r => <p key={r.id}>Возврат: {money(r.amount)} — {r.status === 'pending' ? 'в обработке' : r.status === 'succeeded' ? 'выполнен' : 'отменён'}</p>)}
  </article>;
}
