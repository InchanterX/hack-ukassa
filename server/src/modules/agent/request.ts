import { Money } from '../../domain/money.js';
import type { RequestPolicy } from '../orders/policy.js';
import { compile } from '../executor/runtime.js';

export class DialogueError extends Error { constructor(readonly reason: string) { super(reason); } }
export const normalize = (text: string) => text.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё', 'е');
export interface RequestedItem { query: string; quantity: number; source: string }
export interface ShoppingProposal { items: RequestedItem[] }
export const proposalSchema = { type: 'object', additionalProperties: false, required: ['items'], properties: {
  items: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'object', additionalProperties: false,
    required: ['query', 'quantity', 'source'], properties: {
      query: { type: 'string', minLength: 2, maxLength: 120 }, source: { type: 'string', minLength: 2, maxLength: 300 },
      quantity: { type: 'integer', minimum: 1, maximum: 1000 },
    } } },
} };
export const validateProposal = compile(proposalSchema);
const counts: Record<string, number> = { один: 1, одна: 1, одну: 1, одно: 1, два: 2, две: 2, двоих: 2, двое: 2,
  три: 3, троих: 3, четыре: 4, пятеро: 5, пять: 5, шесть: 6, семь: 7, восемь: 8, девять: 9, десять: 10, six: 6, one: 1, two: 2, three: 3, four: 4, five: 5 };
function count(text: string): number | undefined {
  const words = text.match(/[\p{L}]+|\d+/gu) ?? [];
  const values = words.map(word => counts[word] ?? (/^\d+$/.test(word) ? Number(word) : undefined)).filter((v): v is number => v !== undefined);
  return values.length === 1 ? values[0] : undefined;
}
/** Only the current request supplies conditions. Model arguments never set Money,
 * fulfillment or exclusions; quantity proposals require literal request evidence.
 */
export function conditions(text: string): Omit<RequestPolicy, 'items'> {
  const value = normalize(text);
  const pickup = /самовывоз|pickup|pick.up/u.test(value), delivery = /доставк|delivery/u.test(value);
  if (pickup === delivery) throw new DialogueError('fulfillment_required');
  const excluded = [...value.matchAll(/(?:без\s+|without\s+)([^.;!?]+?)(?=\s+(?:и|and)\s+(?:по\s|\d|один|одна|одну|два|две|три|четыре|пять|one|two|three|нуж)|,\s*(?:самовывоз|доставк|pickup|delivery|до|бюджет|\d|один|одна|два|две|три|one|two|three)|[.;!?]|$)/gu)]
    .flatMap(match => match[1].split(/\s+(?:и|and)\s+|\s*[,/]\s*/)).map(term => term.trim()).filter(Boolean);
  if (/(?:^|[^\p{L}])(?:без|without)(?=[^\p{L}]|$)/u.test(value) && !excluded.length) throw new DialogueError('composition_required');
  const budgets = [...value.matchAll(/(?:до|бюджет(?:ом)?|under|budget)\s*(\d[\d \u00a0]*(?:[.,]\d{1,2})?)\s*(₽|руб(?:лей|ля|ль)?\.?|rub)/gu)];
  if (budgets.length > 1) throw new DialogueError('budget_required');
  // An unrecognized stated cap must not silently become an unlimited request.
  if (!budgets.length && /(?:^|[^\p{L}])(?:до|бюджет[\p{L}]*|under|budget)(?=[^\p{L}]|$)/u.test(value)) throw new DialogueError('budget_required');
  let budget: RequestPolicy['budget'];
  if (budgets.length) {
    const [whole, fraction = ''] = budgets[0][1].replace(/[ \u00a0]/g, '').replace(',', '.').split('.');
    budget = { minor: (BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'))).toString(), currency: 'RUB' };
    Money.fromJSON(budget);
  }
  return { excluded_ingredients: excluded, fulfillment: { method: pickup ? 'pickup' : 'delivery' }, ...(budget ? { budget } : {}) };
}
export function groundedItems(text: string, proposal: ShoppingProposal): RequestedItem[] {
  if (!validateProposal(proposal)) throw new DialogueError('items_required');
  const value = normalize(text);
  const grounded = proposal.items.map(item => {
    const source = normalize(item.source), at = value.indexOf(source);
    if (at < 0 || value.indexOf(source, at + 1) >= 0) throw new DialogueError('items_required');
    const terms = normalize(item.query).match(/[\p{L}]+/gu) ?? [];
    if (!terms.length || terms.some(term => !source.includes(term.slice(0, Math.min(4, term.length))))) throw new DialogueError('items_required');
    // Include a preceding number even if the model omitted it from its quote.
    const prefix = value.slice(0, at).split(/[.,;!?]|\sи\s|\sand\s/u).at(-1) ?? '';
    const phrase = prefix + source;
    let quantity = count(phrase);
    if (/кажд|each/u.test(source)) {
      quantity = count(value.match(/(?:на|for)\s+(\S+)/u)?.[1] ?? '');
    }
    if (quantity === undefined && !(phrase.match(/[\p{L}]+|\d+/gu) ?? []).some(word => counts[word] !== undefined || /^\d+$/.test(word)) && /^(?:(?:нужна|нужен|нужно|хочу|закажи|купи|добавь|мне|пожалуйста|a)\s+)*(?:пицц[ау]|суп|морс|квас[ау]?|pizza|soup|drink)(?:$|[^\p{L}])/u.test(phrase.trim())) quantity = 1;
    if (quantity !== item.quantity) throw new DialogueError('quantity_required');
    return { ...item, quantity };
  });
  // Counted product clauses cannot disappear from a cheaper model proposal.
  // Remove request-wide caps/headcount before checking item evidence coverage.
  const productText = value.replace(/(?:до|бюджет(?:ом)?|under|budget)\s*\d[\d \u00a0]*(?:[.,]\d{1,2})?\s*(?:₽|руб[\p{L}]*|rub)/gu, '')
    .replace(/(?:на|for)\s+(?:\d+|двоих|троих|двое|четверых|two|three)(?:\s+(?:человек|people))?/gu, '');
  for (const clause of productText.split(/[.,;!?]|\sи\s|\sand\s/u).map(part => part.trim()).filter(Boolean)) {
    const needsItem = count(clause) !== undefined || /^(?:нужн[аоы]?|по\s|кажд|each)/u.test(clause);
    if (needsItem && !grounded.some(item => {
      const source = normalize(item.source);
      return source.includes(clause) || clause.includes(source);
    })) throw new DialogueError('items_required');
  }
  return grounded;
}
export const reasonText: Record<string, string> = {
  fulfillment_required: 'Уточните способ получения: самовывоз или доставка.',
  budget_required: 'Уточните бюджет в рублях.', items_required: 'Уточните, какие товары нужны.',
  quantity_required: 'Уточните количество каждого товара.', composition_required: 'Уточните, какие ингредиенты нужно исключить.', composition_unknown: 'Магазин не подтвердил состав. Без проверки исключённых ингредиентов оформить заказ нельзя.',
  ingredient_excluded: 'Подходящих товаров без указанных ингредиентов не найдено.', no_basket: 'Подходящей корзины из доступных товаров не найдено.',
  over_budget: 'Подтверждённая стоимость превышает ваш бюджет. Уменьшите заказ или измените бюджет.',
  reservation_invalid: 'Резерв не действует. Подготовьте заказ заново.', store_changed: 'Данные магазина изменились. Нужна новая карточка и новое подтверждение.',
  stale_version: 'Карточка устарела. Проверьте текущий заказ и подтвердите его отдельно.',
  state_conflict: 'Операция с заказом ещё не завершена или карточка изменилась. Обновите состояние заказа.',
  integration_inactive: 'Интеграция магазина недоступна. Попробуйте позже.',
  confirmation_required: 'Для оплаты нужно отдельно подтвердить текущую карточку заказа.',
  reprepare_required: 'Заказ изменился. Подготовьте новую карточку перед подтверждением.',
};
export function failureText(reason: string): string {
  return (reasonText[reason] ?? (/limit|session_tokens|session_cost/.test(reason)
    ? `Обработка остановлена: ${reason}. Новые действия не выполняются.`
    : 'Не удалось проверить результат операции. Обновите состояние заказа и попробуйте позже.')) + ' Оплата не запускалась.';
}

/** A short answer fills only the condition explicitly requested by the last turn. */
export function continueRequest(text: string, pending?: { text: string; field: 'fulfillment' }): string {
  const value = normalize(text).trim().replace(/[.!]+$/u, '').trim();
  if (!pending || !['самовывоз', 'доставка', 'pickup', 'delivery'].includes(value)) return text;
  const previous = pending.text.replace(/самовывоз[\p{L}]*|доставк[\p{L}]*|pickup|delivery/giu, '');
  return `${previous}. ${text}`;
}
