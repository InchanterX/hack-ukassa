import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Products, OrderCard, safeUrl, HistoryView } from './components';
import type { Product } from '../../../server/src/generated/store-tools';
import type { components } from '../../../server/src/generated/browser-api';
const product: Product = { product_id:'p', name:'<script>bad</script>', price:{minor:'12300',currency:'RUB'}, availability:'available', url:'javascript:alert(1)' };
const snapshot = { version_id:'B', lines:[], fulfillment:{method:'pickup'}, total:{minor:'100',currency:'RUB'} };
const order = { id:'o', current_version_id:'B', snapshot, paid_version_id:null, status:'awaiting_confirmation', consent:'none', refunds:[] } as unknown as components['schemas']['Order'];
const renderOrder = (o: typeof order) => renderToStaticMarkup(<OrderCard order={o} busy={false} onConsent={() => {}} onPayment={() => {}} />);
describe('widget display contracts', () => {
 it('renders server-normalized HTTPS store links and CDN images across origins', () => {
  const html = renderToStaticMarkup(<Products products={[{...product,
   url:'https://shop.example/products/p?variant=1&size=2',
   image_url:'https://cdn.shop.example/images/p.png',
   description:'Описание товара', discount:{minor:'500',currency:'RUB'}
  }]} />);
  expect(html).toContain('href="https://shop.example/products/p?variant=1&amp;size=2"');
  expect(html).toContain('src="https://cdn.shop.example/images/p.png"');
  expect(html).toContain('rel="noopener noreferrer"');
  expect(html).toContain('12 300 коп. RUB');
  expect(html).toContain('Скидка: 500 коп. RUB');
  expect(html).toContain('Описание товара');
  expect(html).not.toContain('Нет изображения');
 });
 it.each([
  'javascript:alert(1)', 'data:image/svg+xml,<svg onload="alert(1)"/>',
  'http://shop.example/product', '//shop.example/product', '/product',
  'https://user:password@shop.example/product', 'https://user@shop.example/product',
  'https://[invalid', 'https:\\shop.example/product', 'https://shop.example/\nproduct'
 ])('rejects unsafe product links and media: %s', value => {
  const html = renderToStaticMarkup(<Products products={[{...product,url:value,image_url:value}]} />);
  expect(html).not.toContain('<a ');
  expect(html).not.toContain('<img ');
  expect(html).toContain('Нет изображения');
  expect(safeUrl(value)).toBeUndefined();
 });
 it('accepts absolute HTTPS store and CDN records without a browser-side allowlist', () => {
  expect(safeUrl('https://shop.example/item')).toBe('https://shop.example/item');
  expect(safeUrl('https://cdn.shop.example/item.png')).toBe('https://cdn.shop.example/item.png');
  const html = renderToStaticMarkup(<Products products={[{...product, image_url:'https://cdn.shop.example/p.png'}]} />);
  expect(html).toContain('cdn.shop.example');
  expect(html).not.toContain('Нет изображения');
 });
 it('keeps payment destinations restricted independently of product URLs', () => {
  expect(safeUrl('https://shop.example/product')).toBe('https://shop.example/product');
  expect(safeUrl('https://yookassa.ru/checkout', true)).toBe('https://yookassa.ru/checkout');
  expect(safeUrl('https://yoomoney.ru/checkout', true)).toBe('https://yoomoney.ru/checkout');
  for (const value of ['https://shop.example/pay', 'https://yookassa.ru.evil.example/pay', 'https://yoomoney.ru@evil.example/pay', 'http://yookassa.ru/pay']) {
   expect(safeUrl(value, true)).toBeUndefined();
  }
 });
 it('escapes external content and rejects unsafe URLs and missing media', () => { const html = renderToStaticMarkup(<Products products={[product]} />); expect(html).toContain('&lt;script&gt;'); expect(html).not.toContain('javascript:'); expect(html).toContain('Нет изображения'); expect(safeUrl('https://evil.example/x', true)).toBeUndefined(); });
 it('compares only shared typed characteristics', () => { const p = {...product, characteristics:[{name:'Вес',value:1,value_type:'number' as const,unit:'г'}]}; expect(renderToStaticMarkup(<Products products={[p,p]} />)).toContain('Сравнение характеристик'); expect(renderToStaticMarkup(<Products products={[p,product]} />)).not.toContain('Сравнение характеристик'); });
 it('guards consent and never treats an acknowledgement alone as fulfillment', () => { expect(renderOrder(order)).toContain('Не подтверждать'); const html = renderOrder({...order,status:'paid_confirmed',paid_version_id:'A',paid_snapshot:{...snapshot,version_id:'A'} as unknown as typeof order.snapshot}); expect(html).toContain('Оплаченная версия'); expect(html).toContain('оформление заказа завершается'); expect(html).not.toContain('Заказ оформлен'); });
});

describe('history and paid business outcomes', () => {
 const history = {product_id:'p',points:[{date:'2026-01-01T00:00:00Z',price:{minor:'100',currency:'RUB'}}]};
 it('gates history data and graph through Products, including the flag-off case', () => {
  const available = renderToStaticMarkup(<Products products={[product]} resultId="result" historyEnabled historyByProduct={{p: history}} />);
  const unavailable = renderToStaticMarkup(<Products products={[product]} resultId="result" historyEnabled historyByProduct={{p: null}} />);
  const disabled = renderToStaticMarkup(<Products products={[product]} resultId="result" historyEnabled={false} historyByProduct={{p: history}} />);
  expect(available).toContain('График истории цены');
  expect(unavailable).not.toContain('График истории цены');
  expect(disabled).not.toContain('График истории цены');
  expect(disabled).not.toContain('История цены');
 });
 it('requires dated same-currency history for a graph', () => {
  expect(renderToStaticMarkup(<HistoryView history={history} currency="RUB" />)).toContain('График истории цены');
  expect(renderToStaticMarkup(<HistoryView history={history} currency="USD" />)).toBe('');
  expect(renderToStaticMarkup(<HistoryView history={{...history,points:[{...history.points[0],date:'bad'}]}} currency="RUB" />)).toBe('');
 });
 it('shows review reason and only shows success for fulfilled committed', () => {
  const base = {...order, paid_version_id:'A',paid_snapshot:{...snapshot,version_id:'A'} as unknown as typeof order.snapshot};
  const ack = {event_id:'e',result:'processed' as const,fulfillment_outcome:'fulfilled' as const,reservation_status:'committed' as const};
  const success = renderOrder({...base,status:'paid_confirmed',business_ack:ack});
  expect(success).toContain('Текущая версия — B');
  expect(success).toContain('Оплаченная версия — A');
  expect(success).toContain('Заказ оформлен');
  for (const reservation_status of ['released', 'expired'] as const) {
   const review = renderOrder({...base,status:'requires_review',business_ack:{...ack,fulfillment_outcome:'cannot_fulfill',reservation_status,reason:'Нет товара'}});
   expect(review).toContain('Оплата: succeeded; доставка уведомления: delivered');
   expect(review).toContain('Требуется сотрудник: Нет товара');
   expect(review).not.toContain('Заказ оформлен');
  }
  const outage = renderOrder({...base,status:'paid_pending_business',business_ack:ack});
  expect(outage).toContain('Оплата получена, оформление заказа завершается');
  expect(outage).not.toContain('Заказ оформлен');
 });
});
