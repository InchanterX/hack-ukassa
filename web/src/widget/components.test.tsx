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
  }]} allowedHosts={['https://shop.example', 'https://cdn.shop.example']} />);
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
 it('enforces exact configured origins and paths, and fails closed without policy', () => {
  expect(safeUrl('https://shop.example/item', false, ['https://shop.example'])).toBe('https://shop.example/item');
  expect(safeUrl('https://cdn.shop.example/item.png', false, ['https://shop.example'])).toBeUndefined();
  expect(safeUrl('https://cdn.shop.example/item.png', false, ['https://cdn.shop.example'])).toBe('https://cdn.shop.example/item.png');
  expect(safeUrl('https://shop.example/else', false, ['https://shop.example/products'])).toBeUndefined();
  expect(safeUrl('https://shop.example/item')).toBeUndefined();
  expect(safeUrl('https://shop.example/item', false, [])).toBeUndefined();
  expect(safeUrl('https://evil.example/item', false, ['https://shop.example'])).toBeUndefined();
  const html = renderToStaticMarkup(<Products products={[{...product, image_url:'https://evil.example/p.png'}]} allowedHosts={['https://shop.example']} />);
  expect(html).toContain('Нет изображения');
  expect(html).not.toContain('evil.example');
 });
 it('keeps payment destinations restricted independently of product URLs', () => {
  expect(safeUrl('https://shop.example/product', false, ['https://shop.example'])).toBe('https://shop.example/product');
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
 it('requires dated same-currency history for a graph', () => {
  const history = {product_id:'p',points:[{date:'2026-01-01T00:00:00Z',price:{minor:'100',currency:'RUB'}}]};
  expect(renderToStaticMarkup(<HistoryView history={history} currency="RUB" />)).toContain('График истории цены');
  expect(renderToStaticMarkup(<HistoryView history={history} currency="USD" />)).toBe('');
  expect(renderToStaticMarkup(<HistoryView history={{...history,points:[{...history.points[0],date:'bad'}]}} currency="RUB" />)).toBe('');
 });
 it('shows review reason and only shows success for fulfilled committed', () => {
  const base = {...order, paid_version_id:'A',paid_snapshot:{...snapshot,version_id:'A'} as unknown as typeof order.snapshot};
  const ack = {event_id:'e',result:'processed' as const,fulfillment_outcome:'fulfilled' as const,reservation_status:'committed' as const};
  expect(renderOrder({...base,status:'paid_confirmed',business_ack:ack})).toContain('Заказ оформлен');
  expect(renderOrder({...base,status:'requires_review',business_ack:{...ack,fulfillment_outcome:'cannot_fulfill',reservation_status:'released',reason:'Нет товара'}})).toContain('Требуется сотрудник: Нет товара');
  expect(renderOrder({...base,status:'paid_pending_business',business_ack:ack})).not.toContain('Заказ оформлен');
 });
});
