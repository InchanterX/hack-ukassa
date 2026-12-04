import { describe, expect, it } from 'vitest';
import { conditions, groundedItems } from './request.js';
export const pizzaRequest = 'Собери заказ на двоих до 1 200 ₽. Нужна пицца без грибов и по квасу каждому. Самовывоз.';
export const soupRequest = 'Два овощных супа без сельдерея и три морса, доставка, до 1800 ₽';
export const pizzaProposal = { items: [{ query: 'пицца', source: 'пицца без грибов', quantity: 1 }, { query: 'квас', source: 'по квасу каждому', quantity: 2 }] };
export const soupProposal = { items: [{ query: 'суп', source: 'Два овощных супа', quantity: 2 }, { query: 'морс', source: 'три морса', quantity: 3 }] };

describe('current-request grounding without historical defaults', () => {
  it('independently extracts both changed fixture policies and grounds quantities', () => {
    expect(conditions(pizzaRequest)).toEqual({ excluded_ingredients: ['грибов'], fulfillment: { method: 'pickup' }, budget: { minor: '120000', currency: 'RUB' } });
    expect(conditions(soupRequest)).toEqual({ excluded_ingredients: ['сельдерея'], fulfillment: { method: 'delivery' }, budget: { minor: '180000', currency: 'RUB' } });
    expect(groundedItems(pizzaRequest, pizzaProposal).map(i => i.quantity)).toEqual([1, 2]);
    expect(groundedItems(soupRequest, soupProposal).map(i => i.quantity)).toEqual([2, 3]);
  });
  it('does not silently inherit fulfillment, budget, quantities, composition or products', () => {
    expect(() => conditions('Два супа')).toThrow('fulfillment_required');
    expect(conditions('Два супа, самовывоз')).toEqual({ excluded_ingredients: [], fulfillment: { method: 'pickup' } });
    expect(() => conditions('Два супа, самовывоз, до 12 USD')).toThrow('budget_required');
    expect(() => conditions('Два супа, самовывоз или доставка')).toThrow('fulfillment_required');
    expect(() => groundedItems(soupRequest, pizzaProposal)).toThrow('items_required');
    expect(() => groundedItems(soupRequest, { items: [{ query: 'суп', source: 'супа', quantity: 1 }] })).toThrow('quantity_required');
    expect(() => groundedItems('Супы, самовывоз', { items: [{ query: 'суп', source: 'Супы', quantity: 1 }] })).toThrow('quantity_required');
  });
  it('keeps Money exact including decimal and grouped caps', () => {
    expect(conditions('Один суп, самовывоз, до 1 800,05 руб.').budget).toEqual({ minor: '180005', currency: 'RUB' });
    expect(() => conditions('Один суп, самовывоз, до 999999999999999999999 ₽')).toThrow();
  });
});
