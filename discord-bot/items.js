// Cleans and checks the invoice lines that Gemini reads: fixes the quantity when it does not match
// price x quantity = amount, converts the unit of sale to a base unit (kg, l, un) and computes the NET
// price per base unit. Pure functions, no network, so they can be tested on their own.

const UNITS = {
  kg: ['kg', 1], kgs: ['kg', 1], quilo: ['kg', 1], quilos: ['kg', 1], kilo: ['kg', 1],
  g: ['kg', 0.001], gr: ['kg', 0.001], grs: ['kg', 0.001],
  l: ['l', 1], lt: ['l', 1], lts: ['l', 1], litro: ['l', 1], litros: ['l', 1],
  ml: ['l', 0.001], cl: ['l', 0.01], dl: ['l', 0.1],
  un: ['un', 1], und: ['un', 1], unid: ['un', 1], ud: ['un', 1], uni: ['un', 1], unidade: ['un', 1], unidades: ['un', 1], unit: ['un', 1], units: ['un', 1],
};

export function toNum(v) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).trim().replace(/\s/g, '').replace(/€/g, '');
  // "1.234,56" -> 1234.56 ; "5,220" -> 5.220 ; "5.22" stays
  const t = s.includes(',') ? s.replace(/\./g, '').replace(',', '.') : s;
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}
const round = (n, d) => { const f = 10 ** d; return Math.round(n * f) / f; };
const unitInfo = (u) => (u ? UNITS[String(u).toLowerCase().replace(/[.\s]/g, '')] : null) || null;

// A pack size with a weight or volume unit is trusted only when the item name prints it ("1KG", "2,55KG",
// "500ML", "4,6 KGS"). A bare number in the name ("MALAGUETA VERMELHA 1", "COENTROS 500") is not a size:
// the price is then left per unit of sale and the weight is asked later in Ingredients > Items to match.
const NAME_SIZE_RE = /(\d+(?:[.,]\d+)?)\s*(kgs?|grs?|g|lts?|l|ml|cl|dl)(?![a-z])/gi;
export function packPrintedInName(name, packSize, packInfo) {
  if (!(packSize > 0) || !packInfo) return false;
  const want = packSize * packInfo[1];
  for (const m of String(name || '').matchAll(NAME_SIZE_RE)) {
    const info = unitInfo(m[2]);
    const n = toNum(m[1]);
    if (!info || info[0] !== packInfo[0] || !(n > 0)) continue;
    if (Math.abs(n * info[1] - want) <= want * 0.01) return true;
  }
  return false;
}

export function normalizeItem(it, { pricesIncludeIva = false } = {}) {
  const name = String(it.name || '').trim();
  let qty = toNum(it.qty);
  const printedPrice = toNum(it.unit_price);
  const printedAmount = toNum(it.amount);
  const rate = toNum(it.iva_rate) || 0;
  const factor = pricesIncludeIva && rate ? 1 + rate / 100 : 1;

  let price = printedPrice !== null ? Math.abs(printedPrice) / factor : null;       // net per unit of sale
  let amount = printedAmount !== null ? printedAmount / factor : null;              // net line total
  // cancellations ("Anulação", returns, discounts): negative lines
  const negative = it.cancellation === true || (printedAmount !== null && printedAmount < 0) || (qty !== null && qty < 0);
  if (qty !== null) qty = Math.abs(qty);
  if (amount !== null) amount = negative ? -Math.abs(amount) : amount;
  if (price === null && qty && amount !== null) price = amount / qty;
  if (amount === null && qty !== null && price !== null) amount = qty * price;

  // the quantity must satisfy qty x price = amount; otherwise derive it from amount / price
  let qtyFixed = false;
  const absAmount = amount === null ? null : Math.abs(amount);
  if (price > 0 && absAmount > 0) {
    const tol = Math.max(0.03, absAmount * 0.01);
    if (qty === null || !(qty > 0) || Math.abs(qty * price - absAmount) > tol) {
      qty = round(absAmount / price, 2); qtyFixed = true;
    }
  }

  const sale = unitInfo(it.unit);
  const packSize = toNum(it.pack_size);
  let pack = unitInfo(it.pack_unit);
  let packUnconfirmed = false;
  if (pack && pack[0] !== 'un' && packSize > 0 && !packPrintedInName(name, packSize, pack)) {
    packUnconfirmed = true; pack = null;   // size not printed in the name: do not trust it
  }
  let saleUnit = sale ? (it.unit ? String(it.unit).toLowerCase().replace(/[.\s]/g, '') : null) : null;
  let baseUnit = null, priceBase = null;

  if (price > 0 && !negative) {
    if (pack && pack[0] !== 'un' && packSize > 0) {        // counted containers with a printed size (3 x 5 kg, 4 x 5 l): the price is per container
      baseUnit = pack[0]; priceBase = price / (packSize * pack[1]); saleUnit = 'un';
    } else if (sale && sale[0] !== 'un') {                  // sold by weight or volume
      baseUnit = sale[0]; priceBase = price / sale[1];
    } else if (pack && pack[0] === 'un' && packSize > 1) { // a box of N units ("LUVAS 100UN"): price per single unit
      baseUnit = 'un'; priceBase = price / packSize; saleUnit = saleUnit || 'un';
    } else if (sale || !it.unit) {                         // plain units
      baseUnit = 'un'; priceBase = price; saleUnit = saleUnit || 'un';
    }
  }

  return {
    name, qty, unit: saleUnit,
    unit_price: price !== null ? round(price, 4) : null,   // net per unit of sale
    amount: amount !== null ? round(amount, 2) : null,     // net line total
    pack_size: packSize > 0 && pack ? packSize : null,
    pack_unit: packSize > 0 && pack ? pack[0] === 'kg' && /^g/i.test(String(it.pack_unit)) ? 'g' : String(it.pack_unit).toLowerCase() : null,
    iva_rate: rate || null,
    base_unit: baseUnit,
    price_base: priceBase !== null ? round(priceBase, 4) : null, // net per kg / l / un
    qtyFixed, negative, packUnconfirmed,
  };
}

const key = (n) => String(n || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/^anula\w*\s*/, '').replace(/[^a-z0-9]+/g, ' ').trim();

// A cancellation line cancels the earlier line with the same name and amount: both are dropped.
// Other negative lines (discounts, returns) stay so the sum check is right, but they never reach the price matrix.
export function normalizeItems(items, opts) {
  const out = (items || []).filter(it => it && it.name).map(it => {
    const isCancelName = /^\s*anula[cç][aã]o/i.test(String(it.name));
    return normalizeItem(isCancelName ? { ...it, cancellation: true } : it, opts);
  });
  const dropped = new Set();
  out.forEach((it, i) => {
    if (!it.negative || dropped.has(i)) return;
    const j = out.findIndex((o, k) => k !== i && !dropped.has(k) && !o.negative && key(o.name) === key(it.name) && Math.abs(o.amount + it.amount) <= 0.02);
    if (j >= 0) { dropped.add(i); dropped.add(j); }
  });
  const kept = out.filter((_, i) => !dropped.has(i));
  kept.cancelledPairs = dropped.size / 2;
  return kept;
}

// Do the lines add up to the invoice? Returns a message when they clearly do not.
export function itemsCheck(items, extracted) {
  if (!items.length) return null;
  const sum = items.reduce((t, i) => t + (Number(i.amount) || 0), 0);
  const iva = extracted.iva_lines || [];
  const net = iva.length ? iva.reduce((t, l) => t + Number(l.base || 0), 0) : null;
  const gross = Number(extracted.total_gross) || null;
  const near = (a, b) => b !== null && Math.abs(a - b) <= Math.max(0.05, b * 0.002);
  if (near(sum, net) || near(sum, gross)) return null;
  const target = net !== null ? net : gross;
  return { sum: round(sum, 2), target: round(target, 2) };
}

export function formatItemLine(i, money) {
  const q = i.qty === null ? '?' : (i.negative ? '−' : '') + String(round(i.qty, 3));
  const packTxt = i.unit === 'un' && i.pack_size && !(i.pack_unit === 'un' && i.pack_size === 1) ? ` (${i.pack_size} ${i.pack_unit} each)` : '';
  const left = `${q} ${i.unit || ''}${packTxt}`.replace(/\s+/g, ' ').trim();
  const per = i.price_base !== null ? ` → ${money(i.price_base)}/${i.base_unit}` : '';
  return `• ${i.name} — ${left} × ${i.unit_price === null ? '?' : money(i.unit_price)} = ${i.amount === null ? '?' : (i.amount < 0 ? '−' + money(-i.amount) : money(i.amount))}${per}${i.negative ? ' (cancellation or discount, not used for prices)' : ''}${i.qtyFixed ? ' (qty fixed)' : ''}${i.packUnconfirmed ? ' (weight not printed: set it in Ingredients)' : ''}`;
}

// Price check against what this vendor charged before for the same item text.
// history: Map(itemKey -> { price, base_unit, date }) with the most recent price per base unit.
export const itemKey = key;
export function priceOutliers(items, history, threshold = 0.5) {
  const out = [];
  for (const it of items || []) {
    if (it.negative || it.price_base === null || it.price_base === undefined) continue;
    const h = history.get(key(it.name));
    if (!h || h.base_unit !== it.base_unit || !(h.price > 0)) continue;
    const change = it.price_base / h.price - 1;
    if (Math.abs(change) > threshold) out.push({ name: it.name, now: it.price_base, before: h.price, unit: it.base_unit, date: h.date, change });
  }
  return out;
}
