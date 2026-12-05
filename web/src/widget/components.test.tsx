import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Products, OrderCard, safeUrl } from './components';
import type { Product } from '../../../server/src/generated/store-tools';
import type { components } from '../../../server/src/generated/browser-api';
const product: Product = { product_id:'p', name:'<script>bad</script>', price:{minor:'12300',currency:'RUB'}, availability:'available', url:'javascript:alert(1)' };
const snapshot = { version_id:'B', lines:[], fulfillment:{method:'pickup'}, total:{minor:'100',currency:'RUB'} };
const order = { id:'o', current_version_id:'B', snapshot, paid_version_id:null, status:'awaiting_confirmation', consent:'none', refunds:[] } as unknown as components['schemas']['Order'];
const renderOrder = (o: typeof order) => renderToStaticMarkup(<OrderCard order={o} busy={false} onConsent={() => {}} onPayment={() => {}} />);
describe('widget display contracts', () => {
 it('escapes external content and rejects unsafe URLs and missing media', () => { const html = renderToStaticMarkup(<Products products={[product]} />); expect(html).toContain('&lt;script&gt;'); expect(html).not.toContain('javascript:'); expect(html).toContain('Нет изображения'); expect(safeUrl('https://evil.example/x', true)).toBeUndefined(); });
 it('compares only shared typed characteristics', () => { const p = {...product, characteristics:[{name:'Вес',value:1,value_type:'number' as const,unit:'г'}]}; expect(renderToStaticMarkup(<Products products={[p,p]} />)).toContain('Сравнение характеристик'); expect(renderToStaticMarkup(<Products products={[p,product]} />)).not.toContain('Сравнение характеристик'); });
 it('guards consent and never treats an acknowledgement alone as fulfillment', () => { expect(renderOrder(order)).toContain('Не подтверждать'); const html = renderOrder({...order,status:'paid_confirmed',paid_version_id:'A',paid_snapshot:{...snapshot,version_id:'A'} as unknown as typeof order.snapshot}); expect(html).toContain('Оплаченная версия'); expect(html).toContain('оформление заказа завершается'); expect(html).not.toContain('Заказ оформлен'); });
});
