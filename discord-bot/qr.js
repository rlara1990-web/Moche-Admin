// Portuguese fiscal QR code: reads it from the photo and turns it into exact invoice data
// (date, number, ATCUD, IVA by rate, total). It has no supplier name and no product lines,
// so it complements Gemini, never replaces it. Nothing here throws: without a readable QR
// the bot works from Gemini alone. PDF files are not supported yet.

import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';

let tools; // loaded on first use, so a broken install can never stop the bot from starting
function loadTools() {
  tools ??= (async () => {
    const [{ default: sharp }, zxing] = await Promise.all([import('sharp'), import('zxing-wasm/reader')]);
    // use the .wasm shipped in node_modules (by default the library downloads it from a CDN)
    const wasm = readFileSync(createRequire(import.meta.url).resolve('zxing-wasm/reader/zxing_reader.wasm'));
    await zxing.prepareZXingModule({
      overrides: { wasmBinary: wasm.buffer.slice(wasm.byteOffset, wasm.byteOffset + wasm.byteLength) },
      fireImmediately: true,
    });
    return { sharp, readBarcodes: zxing.readBarcodes };
  })();
  return tools;
}

// Decoding blocks the process, so try a cheap reduced copy first and the full photo only if needed.
const WIDTHS = [1500, 3000];

async function qrTexts(buffer) {
  const { sharp, readBarcodes } = await loadTools();
  let texts = [];
  for (const width of WIDTHS) {
    const { data, info } = await sharp(buffer).rotate().resize({ width, withoutEnlargement: true })
      .ensureAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true });
    const image = { data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.length), width: info.width, height: info.height };
    const found = await readBarcodes(image, { formats: ['QRCode'], tryHarder: true, tryInvert: false, maxNumberOfSymbols: 6 });
    texts = found.filter(r => r.isValid && r.text).map(r => r.text);
    if (texts.some(t => parseFiscalQr(t))) break;
  }
  return texts;
}

const round2 = (n) => Math.round(n * 100) / 100;

// "A:500...*B:...*F:20260526*..." -> data, or null when it is not a fiscal QR (adverts, payment links...).
export function parseFiscalQr(text) {
  const f = {};
  for (const part of String(text || '').trim().split('*')) {
    const m = /^([A-Z]\d?):(.*)$/s.exec(part.trim());
    if (m) f[m[1]] = m[2].trim();
  }
  const day = /^(\d{4})(\d{2})(\d{2})$/.exec(f.F || '');
  const total = Number(f.O);
  if (!f.A || !f.D || !f.G || !day || !f.O || !Number.isFinite(total)) return null;

  const iva = [];
  let known = true;
  const add = (rate, baseKey, ivaKey) => {
    if (f[baseKey] === undefined && f[ivaKey] === undefined) return;
    const base = Number(f[baseKey] || 0), amount = Number(f[ivaKey] || 0);
    if (!Number.isFinite(base) || !Number.isFinite(amount)) { known = false; return; }
    if (base || amount) iva.push({ rate: rate ?? (base ? Math.round(amount / base * 100) : 0), base, iva_amount: amount });
  };
  // I = mainland (6, 13, 23 %); J = Azores and K = Madeira have other rates, taken from the amounts
  for (const [zone, rates] of [['I', [6, 13, 23]], ['J', []], ['K', []]]) {
    add(rates[0], `${zone}3`, `${zone}4`);
    add(rates[1], `${zone}5`, `${zone}6`);
    add(rates[2], `${zone}7`, `${zone}8`);
  }
  // What is left of the total has no IVA. Suppliers print it as exempt (I2), as not subject (L)
  // or as both at once, so take it from the total and accept it only if it matches one of those.
  const num = (k) => Number(f[k] || 0) || 0;
  const rest = round2(total - iva.reduce((t, l) => t + l.base + l.iva_amount, 0));
  const exempt = num('I2') + num('J2') + num('K2');
  const options = [0, exempt, num('L'), exempt + num('L')].map(v => v + num('M'));
  if (![0, ...options].some(v => Math.abs(v - rest) <= 0.05)) known = false;
  else if (rest > 0.05) iva.push({ rate: 0, base: rest, iva_amount: 0 });

  const atcud = String(f.H || '').replace(/^ATCUD:/i, '');
  return {
    issuer_nif: f.A,
    buyer_nif: /^\d{9}$/.test(f.B || '') && f.B !== '999999990' ? f.B : null, // 999999990 = no buyer NIF given
    doc_type: f.D,
    cancelled: f.E === 'A',
    date: `${day[1]}-${day[2]}-${day[3]}`,
    invoice_ref: f.G,
    atcud: /^[A-Z0-9]{8,}-\d+$/i.test(atcud) ? atcud : null,
    total_gross: total,
    iva_lines: known ? iva : null, // null: the QR amounts do not add up, keep what the AI read
  };
}

// Reads all the pages. Returns { qr } with one invoice, { several: n } when the photos hold
// different invoices, or {} when there is no readable fiscal QR.
export async function readFiscalQr(files) {
  const found = new Map();
  for (const f of files || []) {
    if (!/^image\//.test(f.mimeType || '')) continue;
    try {
      for (const t of await qrTexts(f.buffer)) {
        const qr = parseFiscalQr(t);
        if (qr) found.set(`${qr.issuer_nif}|${qr.invoice_ref}`, qr); // same QR on several pages counts once
      }
    } catch (err) { console.error('QR read error:', err.message); }
  }
  if (found.size > 1) return { several: found.size };
  return found.size ? { qr: [...found.values()][0] } : {};
}

const NOT_AN_INVOICE = {
  NC: 'a credit note (money back)', RC: 'a payment receipt', RG: 'a payment receipt',
  GR: 'a delivery note', GT: 'a delivery note', GA: 'a delivery note', GC: 'a delivery note', GD: 'a return note',
  PF: 'a proforma', OR: 'a quote', NE: 'an order', CM: 'a table bill, not the invoice', FO: 'a work sheet',
};

// The QR wins on date, number, buyer, IVA and total. Differences with the AI are kept in
// `qrNotes` (shown in the summary and used to flag the invoice for review).
export function applyQr(extracted, { qr, several } = {}) {
  extracted.qrNotes = [];
  if (several) {
    extracted.qrNotes.push(`the photos contain ${several} different invoices (by their QR codes); post each invoice in its own message`);
    return extracted;
  }
  if (!qr) return extracted;
  const aiTotal = Number(extracted.total_gross) || null;
  if (aiTotal !== null && Math.abs(aiTotal - qr.total_gross) > 0.02) {
    extracted.qrNotes.push(`the AI read a total of ${aiTotal.toFixed(2)}, the QR code says ${qr.total_gross.toFixed(2)} (QR used)`);
  }
  if (qr.cancelled) extracted.qrNotes.push('the QR code says this document was cancelled');
  if (NOT_AN_INVOICE[qr.doc_type]) extracted.qrNotes.push(`this is ${NOT_AN_INVOICE[qr.doc_type]}, but Save would record it as a normal cost`);

  extracted.ai_invoice_ref = extracted.invoice_ref; // older invoices were saved with the number as the AI read it
  extracted.date = qr.date;
  extracted.invoice_ref = qr.invoice_ref;
  extracted.atcud = qr.atcud;
  extracted.buyer_nif = qr.buyer_nif;
  extracted.total_gross = qr.total_gross;
  if (qr.iva_lines) extracted.iva_lines = qr.iva_lines;
  extracted.fromQr = true;
  return extracted;
}
