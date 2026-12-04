import { Money } from '../../domain/money.js';
import type { RequestPolicy } from '../orders/policy.js';
import { compile } from '../executor/runtime.js';
import type { Product } from '../../generated/store-tools.js';
import { exclusionContinuation } from './composition.js';

export class DialogueError extends Error { constructor(readonly reason: string, readonly target?: string) { super(reason); } }
export const normalize = (text: string) => text.normalize('NFKC').toLocaleLowerCase('ru').replaceAll('ё', 'е');
export interface RequestedItem { query: string; quantity: number; source: string }
export interface ShoppingProposal { items: RequestedItem[] }
export interface GroundedItem extends RequestedItem { required_terms: string[]; ingredient_terms: string[] }
export interface PendingCondition { text: string; field: 'fulfillment' | 'quantity' | 'budget' | 'composition' | 'scope'; target?: string }
export function pendingCondition(text: string, reason: string, target?: string): PendingCondition | undefined {
  const fields: Record<string, PendingCondition['field']> = { fulfillment_required: 'fulfillment', quantity_required: 'quantity', budget_required: 'budget', composition_required: 'composition', composition_ambiguous: 'scope' };
  const field = fields[reason];
  return field ? { text, field, ...(target ? { target } : {}) } : undefined;
}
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
const emptyComposition = () => /(?:без|without)(?=\s*[,.;!?]|\s*$|\s+(?:и|and)\s)/giu;
const cap = () => /(?:до|бюджет(?:ом)?|under|budget)\s*\d[\d \u00a0]*(?:[.,]\d{1,2})?\s*(?:₽|руб[\p{L}]*\.?|rub)/gu;
export interface ExtractedRequest {
  readonly text: string;
  readonly clauses: readonly string[];
  readonly excluded: readonly string[];
  readonly ambiguities: readonly string[];
  readonly incompleteComposition: boolean;
}
/** Extract a source ledger before inspecting any model proposal. Only explicit
 * exclusions and supported list grammar are removed from product clauses. An
 * uncounted continuation with uncertain scope stays in BOTH the clause ledger
 * and ambiguity ledger; no proposal may resolve or silently discard it.
 */
export function extractRequest(text: string): ExtractedRequest {
  const value = normalize(text);
  const content = value.replace(cap(), '')
    .replace(/(?:на|for)\s+(?:\d+|двоих|троих|двое|четверых|two|three)(?:\s+(?:человек|people))?/gu, '')
    .replace(/самовывоз[\p{L}]*|доставк[\p{L}]*|pickup|delivery/gu, '')
    .replace(/(?:собери|собрать|оформи)\s+заказ/gu, '');
  const clauses: string[] = [], excluded: string[] = [], ambiguities: string[] = [];
  let excluding = false, incompleteComposition = emptyComposition().test(value);
  for (const raw of content.split(/([.,;!?/]|\s+(?:и|and)\s+)/u)) {
    const part = raw.trim();
    if (/^[.;!?]$/u.test(part)) { excluding = false; continue; }
    if (!part || /^[,/]|^(?:и|and)$/u.test(part)) continue;
    const marker = /(?<![\p{L}])(?:без|without)(?![\p{L}])/u.exec(part);
    if (marker) {
      const product = part.slice(0, marker.index).trim(), ingredient = part.slice(marker.index + marker[0].length).trim();
      if (product) clauses.push(product);
      if (ingredient) excluded.push(ingredient); else incompleteComposition = true;
      excluding = true;
    } else {
      const first = words(part)[0];
      const explicitProduct = first !== undefined && (counts[first] !== undefined || /^\d+$/u.test(first)
        || /^(?:по|нужна|нужен|нужно|нужны|хочу|закажи|купи|добавь|мне|a|an|the)$/u.test(first));
      if (excluding && !explicitProduct && exclusionContinuation(part)) excluded.push(part);
      else {
        if (excluding && !explicitProduct) ambiguities.push(part);
        clauses.push(part);
        excluding = false;
      }
    }
  }
  return { text: value, clauses, excluded, ambiguities, incompleteComposition };
}
const words = (value: string) => value.match(/[\p{L}]+|\d+/gu) ?? [];
const itemWords = (value: string) => words(value).filter(word => counts[word] === undefined && !/^\d+$/.test(word)
  && !/^(?:нужна|нужен|нужно|нужны|хочу|закажи|купи|добавь|мне|пожалуйста|по|кажд[\p{L}]*|each|a|an|the|с|со|with)$/u.test(word));
// Conservative inflection matching for request terms, not semantic model guesses.
const stem = (word: string) => word.replace(/(?:ыми|ими|ого|его|ому|ему|ых|их|ая|яя|ое|ее|ые|ие|ой|ий|ый|ую|юю|ом|ем|ам|ям|ах|ях|ов|ев|а|я|ы|и|у|ю|е|о)$/u, '').slice(0, 4);
export function checkRequestedProduct(item: GroundedItem, product: Product): void {
  const attributes = words(normalize([product.name, ...(product.characteristics ?? []).filter(c => c.value_type === 'string').map(c => String(c.value))].join(' '))).map(stem);
  if (item.required_terms.some(term => !attributes.includes(stem(term)))) throw new DialogueError('attributes_unverified');
  if (item.ingredient_terms.length) {
    if (!Array.isArray(product.ingredients)) throw new DialogueError('composition_unknown');
    const ingredients = product.ingredients.flatMap(value => words(normalize(value))).map(stem);
    if (item.ingredient_terms.some(term => !ingredients.includes(stem(term)))) throw new DialogueError('attributes_unverified');
  }
}
/** Only the current request supplies conditions. Model arguments never set Money,
 * fulfillment or exclusions; quantity proposals require literal request evidence.
 */
export function conditions(source: string | ExtractedRequest): Omit<RequestPolicy, 'items'> {
  const request = typeof source === 'string' ? extractRequest(source) : source;
  const value = request.text;
  const pickup = /самовывоз|pickup|pick.up/u.test(value), delivery = /доставк|delivery/u.test(value);
  if (pickup === delivery) throw new DialogueError('fulfillment_required');
  if (request.incompleteComposition) throw new DialogueError('composition_required');
  if (request.ambiguities.length) throw new DialogueError('composition_ambiguous', request.ambiguities[0]);
  const excluded = [...request.excluded];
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
/** Verify the untrusted structured proposal against the independent source
 * ledger, including every product and its complete positive constraints.
 */
export function groundedItems(sourceRequest: string | ExtractedRequest, proposal: ShoppingProposal): GroundedItem[] {
  if (!validateProposal(proposal)) throw new DialogueError('items_required');
  const request = typeof sourceRequest === 'string' ? extractRequest(sourceRequest) : sourceRequest;
  if (request.incompleteComposition) throw new DialogueError('composition_required');
  if (request.ambiguities.length) throw new DialogueError('composition_ambiguous', request.ambiguities[0]);
  const value = request.text, clauses = request.clauses;
  const used = new Set<string>();
  const grounded = proposal.items.map(item => {
    const source = normalize(item.source), at = value.indexOf(source);
    if (at < 0 || value.indexOf(source, at + 1) >= 0) throw new DialogueError('items_required');
    const terms = normalize(item.query).match(/[\p{L}]+/gu) ?? [];
    if (!terms.length || terms.some(term => !source.includes(term.slice(0, Math.min(4, term.length))))) throw new DialogueError('items_required');
    const quoted = extractRequest(source).clauses;
    if (quoted.length !== 1) throw new DialogueError('items_required');
    const core = quoted[0];
    const matches = clauses.filter(clause => clause.includes(core) || core.includes(clause));
    if (matches.length !== 1 || used.has(matches[0])) throw new DialogueError('items_required');
    const clause = matches[0]; used.add(clause);
    // Include a preceding number even if the model omitted it from its quote.
    const phrase = clause;
    let quantity = count(phrase);
    if (/кажд|each/u.test(source)) {
      quantity = count(value.match(/(?:на|for)\s+(\S+)/u)?.[1] ?? '');
    }
    if (quantity === undefined && !(phrase.match(/[\p{L}]+|\d+/gu) ?? []).some(word => counts[word] !== undefined || /^\d+$/.test(word)) && /^(?:(?:нужна|нужен|нужно|хочу|закажи|купи|добавь|мне|пожалуйста|a)\s+)*(?:пицц[ау]|суп|морс|квас[ау]?|pizza|soup|drink)(?:$|[^\p{L}])/u.test(phrase.trim())) quantity = 1;
    if (quantity !== item.quantity) throw new DialogueError('quantity_required', clause);
    const [attributes, ingredients = ''] = clause.split(/\s+(?:с|со|with)\s+/u);
    return { ...item, quantity, required_terms: itemWords(attributes), ingredient_terms: itemWords(ingredients) };
  });
  // Every remaining product clause must be represented, even without a count or
  // a request prefix. An omitted uncounted bread is a missing quantity, not assent
  // to preparing just the soups. Unsupported clauses also fail closed.
  for (const clause of clauses) {
    if (!used.has(clause)) throw new DialogueError(count(clause) === undefined ? 'quantity_required' : 'items_required', clause);
  }
  return grounded;
}
export const reasonText: Record<string, string> = {
  fulfillment_required: 'Уточните способ получения: самовывоз или доставка.',
  budget_required: 'Уточните бюджет в рублях.', items_required: 'Уточните, какие товары нужны.',
  quantity_required: 'Уточните количество каждого товара.', composition_required: 'Уточните, какие ингредиенты нужно исключить.', composition_unknown: 'Магазин не подтвердил состав. Без проверки исключённых ингредиентов оформить заказ нельзя.',
  composition_ambiguous: 'Уточните, где заканчивается список исключённых ингредиентов и начинается следующий товар, и укажите его количество.',
  ingredient_excluded: 'Подходящих товаров без указанных ингредиентов не найдено.', no_basket: 'Подходящей корзины из доступных товаров не найдено.',
  attributes_unverified: 'Магазин не подтвердил запрошенный вид или характеристики товара. Подходящий товар не выбран.',
  over_budget: 'Подтверждённая стоимость превышает ваш бюджет. Уменьшите заказ или измените бюджет.',
  reservation_invalid: 'Резерв не действует. Подготовьте заказ заново.', store_changed: 'Данные магазина изменились. Нужна новая карточка и новое подтверждение.',
  stale_version: 'Карточка устарела. Проверьте текущий заказ и подтвердите его отдельно.',
  state_conflict: 'Операция с заказом ещё не завершена или карточка изменилась. Обновите состояние заказа.',
  integration_inactive: 'Интеграция магазина недоступна. Попробуйте позже.',
  confirmation_required: 'Для оплаты нужно отдельно подтвердить текущую карточку заказа.',
  reprepare_required: 'Заказ изменился. Подготовьте новую карточку перед подтверждением.',
};
export function failureText(reason: string, target?: string): string {
  return ((reason === 'composition_ambiguous' && target
    ? `Уточните смысл «${target}» после списка исключений: это отдельный товар? Если да, укажите количество, например «3 ${target}»; если это исключение, ответьте «без ${target}». Остальной запрос сохранён.`
    : reason === 'quantity_required' && target ? `Уточните количество товара «${target}».` : reasonText[reason]) ?? (/limit|session_tokens|session_cost/.test(reason)
    ? `Обработка остановлена: ${reason}. Новые действия не выполняются.`
    : 'Не удалось проверить результат операции. Обновите состояние заказа и попробуйте позже.')) + ' Оплата не запускалась.';
}

/** A short answer fills only the condition explicitly requested by the last turn. */
export function continueRequest(text: string, pending?: PendingCondition): string {
  const value = normalize(text).trim().replace(/[.!]+$/u, '').trim();
  if (!pending) return text;
  if (pending.field === 'fulfillment' && ['самовывоз', 'доставка', 'pickup', 'delivery'].includes(value)) {
    const previous = pending.text.replace(/самовывоз[\p{L}]*|доставк[\p{L}]*|pickup|delivery/giu, '');
    return `${previous}. ${text}`;
  }
  if ((pending.field === 'quantity' || pending.field === 'scope') && pending.target) {
    const previous = normalize(pending.text), at = previous.indexOf(pending.target);
    if (at < 0 || previous.indexOf(pending.target, at + 1) >= 0) return text;
    const matchesTarget = (answer: string) => {
      const actual = itemWords(answer).map(stem), expected = itemWords(pending.target!).map(stem);
      return actual.length === expected.length && actual.every((term, index) => term === expected[index]);
    };
    if (pending.field === 'scope' && /^(?:без|without)\s/u.test(value)) {
      const ingredient = value.replace(/^(?:без|without)\s+/u, '');
      if (!matchesTarget(ingredient)) return text;
      return `${previous.slice(0, at)}без ${ingredient}${previous.slice(at + pending.target.length)}`;
    }
    const quantity = count(value);
    const remainder = words(value).filter(word => counts[word] === undefined && !/^\d+$/.test(word) && !/^(?:штук[аи]?|шт|pieces?)$/u.test(word)).join(' ');
    if (quantity === undefined || quantity < 1 || quantity > 1000 || (remainder && !matchesTarget(remainder))) return text;
    const target = words(pending.target).filter(word => counts[word] === undefined && !/^\d+$/.test(word)).join(' ');
    return `${previous.slice(0, at)}${quantity} ${target}${previous.slice(at + pending.target.length)}`;
  }
  if (pending.field === 'budget' && /^(?:(?:до|бюджет|under|budget)\s*)?\d[\d \u00a0]*(?:[.,]\d{1,2})?\s*(?:₽|руб(?:лей|ля|ль)?\.?|rub)?$/u.test(value)) {
    const amount = value.match(/\d[\d \u00a0]*(?:[.,]\d{1,2})?/u)![0].trim();
    const previous = pending.text.replace(/(?<![\p{L}])(?:до|бюджет(?:ом)?|under|budget)(?![\p{L}])\s*(?:\d[\d \u00a0]*(?:[.,]\d+)?\s*(?:₽|(?!самовывоз|доставк|pickup|delivery)[\p{L}$€]+)?|[^\s,.;!?]*)/giu, '');
    return `${previous}. До ${amount} RUB`;
  }
  if (pending.field === 'composition') {
    const ingredients = value.replace(/^(?:без|without)\s+/u, '');
    // A compact ingredient answer cannot supply new products/actions or conditions.
    if (!/^[\p{L} -]{2,120}$/u.test(ingredients) || /самовывоз|доставк|pickup|delivery|подтвер|купи|закаж|нуж|бюджет|суп|пицц|морс|квас/u.test(ingredients)
      || words(ingredients).some(word => counts[word] !== undefined)) return text;
    return pending.text.replace(emptyComposition(), `без ${ingredients}`);
  }
  return text;
}
