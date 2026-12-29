// Moche Verde — Invoice-scanning Discord bot
//
// Watches every channel registered as an invoice channel: one per festival (set in the
// ERP's event form, "Discord invoice channel ID") plus one optional general channel for
// shared pre-season costs (saved as a shared cost of GENERAL_SEASON, category preselected
// to "setup").
//
// Flow for each photo/PDF of an invoice posted in one of those channels:
//   1. Opens a thread and reads the invoice with Gemini (vendor, date, total, IVA, buyer NIF, items).
//      If the photo has a readable fiscal QR code, its date, number, IVA and total win (qr.js).
//   2. Posts a summary with buttons: who paid, which category, then Save / Discard.
//      "IVA not deductible" is an optional on/off button for personal purchases.
//      Nothing is written until Save is pressed and both "paid by" and category are chosen.
//   3. On Save: creates a `receipts` row (source "discord", the DB trigger assigns the
//      internal MV-YYYY-NNNN id), one `receipt_lines` row per IVA rate, and the raw line
//      items in `purchase_items` (ingredient matching comes in a later stage).
//
// Invoices are processed one at a time (queue) and Gemini calls are retried.
// Pending confirmations live in memory: if the bot restarts, old buttons stop working
// and the photo has to be posted again.
//
// Deploy: see README.md in this folder.

import {
  Client, GatewayIntentBits, Partials, ActionRowBuilder, ButtonBuilder, ButtonStyle,
  ModalBuilder, TextInputBuilder, TextInputStyle, Status,
} from 'discord.js';
import { createClient } from '@supabase/supabase-js';
import { createHeartbeat } from './heartbeat.js';
import { readFiscalQr, applyQr } from './qr.js';
import { normalizeItems, itemsCheck, formatItemLine, priceOutliers, itemKey } from './items.js';

const {
  DISCORD_BOT_TOKEN,
  DISCORD_GENERAL_INVOICE_CHANNEL_ID, // optional: channel for shared costs not tied to a festival
  DISCORD_GENERAL_SEASON,             // season for those shared costs (default 2027)
  GEMINI_API_KEY,
  GEMINI_MODEL: GEMINI_MODEL_ENV,          // optional: main model (default below)
  GEMINI_FALLBACK_MODEL: GEMINI_FALLBACK_ENV, // optional: backup model when the main one is overloaded (503)
  SUPABASE_URL,
  SUPABASE_SERVICE_ROLE_KEY,
} = process.env;

for (const [name, val] of Object.entries({
  DISCORD_BOT_TOKEN, GEMINI_API_KEY, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY,
})) {
  if (!val) { console.error(`Missing required env var: ${name}`); process.exit(1); }
}

const GENERAL_SEASON = String(DISCORD_GENERAL_SEASON || '2027');
const sb = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);

const GEMINI_MODEL = GEMINI_MODEL_ENV || 'gemini-3.5-flash-lite';
const GEMINI_FALLBACK_MODEL = GEMINI_FALLBACK_ENV || 'gemini-3.5-flash';
const geminiUrl = (model) => `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
// Waits between Gemini attempts. Overload (503) and rate limit (429) get long, growing
// pauses; other transient failures (network, other 5xx, empty/invalid answer) keep short ones.
const GEMINI_OVERLOAD_WAITS_MS = [5000, 15000, 45000, 90000];
const GEMINI_SHORT_WAITS_MS = [1500, 3000];

const PAID_BY = [
  { key: 'rodrigo', label: 'Paid by Rodrigo' },
  { key: 'zac', label: 'Paid by Zac' },
  { key: 'moche', label: 'Paid by Moche Verde' },
];
const CATEGORIES = [
  { key: 'produce', label: 'Ingredients' },
  { key: 'fee', label: 'Festival fee' },
  { key: 'staff', label: 'Staff' },
  { key: 'truck', label: 'Truck' },
  { key: 'transport', label: 'Transport' },
  { key: 'setup', label: 'Setup' },
  { key: 'misc', label: 'Misc' },
];
const BUYER_NIFS = { '316800678': 'Rodrigo', '294747150': 'Zac' };
const DECISION_TIMEOUT_MS = 24 * 60 * 60 * 1000;

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
  partials: [Partials.Message, Partials.Channel],
});

// Hourly sign of life in `bot_status`, sent only while every gateway shard is connected.
const heartbeat = createHeartbeat(sb, () =>
  client.isReady() && client.ws.shards.every(shard => shard.status === Status.Ready));

client.once('clientReady', () => {
  heartbeat.start();
  console.log(`Logged in as ${client.user.tag}. Festival channels are looked up in events.discord_channel_id on each message; general channel: ${DISCORD_GENERAL_INVOICE_CHANNEL_ID || '(none configured)'} (season ${GENERAL_SEASON}).`);
  catchUp().catch(console.error);
});

// ---- small utilities -------------------------------------------------------

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Retry transient failures (network, 429, 5xx) with growing waits.
async function withRetry(fn, { tries = 3, baseMs = 1500 } = {}) {
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try { return await fn(); }
    catch (err) {
      lastErr = err;
      if (err.retryable === false || i === tries - 1) break;
      await sleep(baseMs * (i + 1));
    }
  }
  throw lastErr;
}

// One-at-a-time queue so two photos posted back to back never run in parallel.
let chain = Promise.resolve();
function enqueue(fn) {
  const next = chain.then(fn);
  chain = next.catch(() => {});
  return next;
}

const money = (n) => `€${Number(n).toFixed(2)}`;

// ---- which festival does this channel belong to? ---------------------------

async function resolveChannelContext(channelId) {
  if (DISCORD_GENERAL_INVOICE_CHANNEL_ID && channelId === DISCORD_GENERAL_INVOICE_CHANNEL_ID) {
    return { eventId: null, eventName: null, season: GENERAL_SEASON, defaultCategory: 'setup' };
  }
  const { data, error } = await sb.from('events').select('id,name,season,discord_channel_id').eq('discord_channel_id', channelId).limit(1);
  if (error) { console.error('resolveChannelContext error:', error); return null; }
  if (data && data[0]) return { eventId: data[0].id, eventName: data[0].name, season: data[0].season || null, defaultCategory: null };
  return null;
}

// ---- message handling ------------------------------------------------------

// photo/PDF attachments of a message
const invoiceAttachmentsOf = (message) => [...message.attachments.values()].filter(a =>
  (a.contentType || '').startsWith('image/') || (a.contentType || '') === 'application/pdf');

// messages (message:attachment) being handled right now, so the live handler and the
// catch-up never process the same photo twice at the same time
const inflight = new Set();

// A thread the bot already finished (saved, discarded, unreadable, expired) must not be redone.
const DONE_RE = /Discarded\.|Saved as \*\*|Saved \d+ price lines|already saved as|I could not read the invoice|I could not find a total|Not confirmed in time/;
async function threadAlreadyHandled(thread) {
  const msgs = await thread.messages.fetch({ limit: 30 });
  return [...msgs.values()].some(m => m.author.id === client.user.id && DONE_RE.test(m.content));
}

const MAX_PAGES = 8;

// All photos/PDFs inside one message are the pages of ONE invoice.
function sourceKeyOf(message, attachments) {
  return attachments.length === 1
    ? `${message.id}:${attachments[0].id}`
    : `${message.id}:${attachments.map(a => a.id).join('+')}`;
}

async function handleMessage(message, ctx, { catchUp = false } = {}) {
  const attachments = invoiceAttachmentsOf(message);
  if (!attachments.length) return;
  const key = sourceKeyOf(message, attachments);
  if (inflight.has(key)) return;
  inflight.add(key);

  let thread = null;
  try {
    if (catchUp) {
      thread = await message.channel.threads.fetch(message.id).catch(() => null);
      if (thread && await threadAlreadyHandled(thread)) { inflight.delete(key); return; }
    }
    if (thread) {
      if (thread.archived) await thread.setArchived(false).catch(() => {});
      await thread.send('Picking this invoice up again (it was posted while I was offline or not finished).');
    } else {
      const label = `${attachments[0].name || 'no name'}${attachments.length > 1 ? ` +${attachments.length - 1} pages` : ''}`;
      try {
        thread = await message.startThread({ name: `Invoice — ${label}`.slice(0, 90), autoArchiveDuration: 1440 });
      } catch (err) {
        // Another copy of the bot (e.g. the old one during a Railway redeploy) already opened
        // the thread and is handling this invoice: stay quiet instead of posting an error.
        if (err.code === 'MessageExistingThread' || err.code === 160004) {
          console.log(`Message ${message.id} already has a thread (another copy of the bot is handling it); skipping.`);
          inflight.delete(key);
          return;
        }
        throw err;
      }
      if (catchUp) await thread.send('This invoice was posted while I was offline.');
    }
  } catch (err) {
    inflight.delete(key);
    throw err;
  }

  await processInThread(thread, message, attachments, ctx, key);
}

// Reads the invoice inside its thread and asks for the decision. The caller has already
// added `key` to inflight; it is removed here when done.
async function processInThread(thread, message, attachments, ctx, key) {
  let prepared = null;
  try {
    prepared = await enqueue(() => prepareInvoice(thread, message, attachments, ctx, key));
  } catch (err) {
    console.error('prepare error:', err);
    try { await thread.send(`Something went wrong processing this invoice: ${err.message}`); } catch {}
  }
  if (!prepared) { inflight.delete(key); return; }
  askForDecision(thread, prepared)
    .catch(err => console.error('decision error:', err))
    .finally(() => inflight.delete(key)); // runs in the background
}

client.on('messageCreate', async (message) => {
  try {
    if (message.author.bot) return;
    if (!invoiceAttachmentsOf(message).length) return;
    const ctx = await resolveChannelContext(message.channelId);
    if (!ctx) return; // not a registered invoice channel
    await handleMessage(message, ctx);
  } catch (err) {
    console.error('messageCreate handler error:', err);
    heartbeat.failed('processing invoice', err);
    try { await message.reply(`Something went wrong processing the invoice: ${err.message}`); } catch {}
  }
});

// ---- catch-up: pick up invoices posted while the bot was offline ------------

const CATCHUP_DAYS = Number(process.env.CATCHUP_DAYS || 14);
let catchingUp = false;

async function catchUp() {
  if (catchingUp) return;
  catchingUp = true;
  try {
    const channelIds = new Set();
    if (DISCORD_GENERAL_INVOICE_CHANNEL_ID) channelIds.add(DISCORD_GENERAL_INVOICE_CHANNEL_ID);
    const { data, error } = await sb.from('events').select('discord_channel_id').not('discord_channel_id', 'is', null);
    if (error) console.error('catch-up: could not read events:', error);
    (data || []).forEach(e => e.discord_channel_id && channelIds.add(e.discord_channel_id));

    const since = Date.now() - CATCHUP_DAYS * 24 * 60 * 60 * 1000;
    let found = 0;
    for (const channelId of channelIds) {
      const channel = await client.channels.fetch(channelId).catch(() => null);
      if (!channel || !channel.messages) { console.warn(`catch-up: cannot see channel ${channelId} (is the bot in it?)`); continue; }
      const ctx = await resolveChannelContext(channelId);
      if (!ctx) continue;
      const msgs = await channel.messages.fetch({ limit: 100 });
      const pending = [...msgs.values()]
        .filter(m => !m.author.bot && m.createdTimestamp >= since && invoiceAttachmentsOf(m).length)
        .sort((x, y) => x.createdTimestamp - y.createdTimestamp);
      for (const m of pending) {
        try { await handleMessage(m, ctx, { catchUp: true }); found++; }
        catch (err) { console.error('catch-up message error:', err); }
      }
    }
    console.log(`Catch-up finished (last ${CATCHUP_DAYS} days, ${channelIds.size} channel(s), ${found} message(s) checked).`);
  } catch (err) {
    console.error('catch-up error:', err);
    heartbeat.failed('catch-up', err);
  } finally {
    catchingUp = false;
  }
}

client.on('shardResume', () => { catchUp().catch(console.error); }); // after a dropped connection

// Read the invoice (all its pages) and build the summary (runs inside the queue).
// The AI could not read the invoice: say so and offer a Retry button. The button carries the
// original message id, so it keeps working after a restart (handled in interactionCreate below).
async function sendReadFailure(thread, message, reason) {
  await thread.send({
    content: `I could not read the invoice: ${reason}. Press Retry to try again, or enter it manually in the ERP (Finance).`,
    components: [new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`retry:${message.id}`).setLabel('Retry').setStyle(ButtonStyle.Primary))],
  });
}

client.on('interactionCreate', async (i) => {
  if (!i.isButton() || !i.customId.startsWith('retry:')) return; // other buttons are handled by their collectors
  const tell = (content) => i.followUp({ content, ephemeral: true }).catch(() => {});
  try {
    await i.deferUpdate(); // acknowledge within Discord's 3 s limit; the work below can take longer
    const messageId = i.customId.slice('retry:'.length);
    const thread = i.channel;
    const parent = thread && thread.parentId ? await client.channels.fetch(thread.parentId).catch(() => null) : null;
    const message = parent ? await parent.messages.fetch(messageId).catch(() => null) : null;
    const attachments = message ? invoiceAttachmentsOf(message) : [];
    if (!message || !attachments.length) { await tell('I cannot find the original photo any more (was it deleted?). Please post it again.'); return; }
    const ctx = await resolveChannelContext(parent.id);
    if (!ctx) { await tell('This channel is no longer linked to a festival, so I cannot read the invoice here.'); return; }
    const key = sourceKeyOf(message, attachments);
    if (inflight.has(key)) { await tell('I am already working on this invoice.'); return; }
    inflight.add(key);
    // Rewrite the failure message so the catch-up no longer treats this thread as finished.
    const previous = i.message.content.replace(/^I could not read the invoice: /, '').replace(/\. Press Retry[\s\S]*$/, '');
    try {
      await i.editReply({ content: `Previous attempt failed (${previous}). Retrying…`, components: [] });
    } catch (err) { inflight.delete(key); throw err; }
    await processInThread(thread, message, attachments, ctx, key);
  } catch (err) {
    console.error('retry error:', err);
    await tell(`Retry failed: ${err.message}`);
  }
});

async function prepareInvoice(thread, message, attachments, ctx, sourceKey) {
  const { data: dup } = await sb.from('receipts').select('invoice_number').eq('discord_message_id', sourceKey).limit(1);
  if (dup && dup[0]) {
    await thread.send(`This photo was already saved as ${dup[0].invoice_number || 'an invoice'}. Ignoring it.`);
    return null;
  }

  if (attachments.length > MAX_PAGES) {
    await thread.send(`I could not read the invoice: it has ${attachments.length} files and my limit is ${MAX_PAGES} pages per invoice. Please enter it manually in the ERP (Finance).`);
    return null;
  }

  await thread.send(attachments.length > 1
    ? `Reading ${attachments.length} pages as one invoice with AI…`
    : `Reading ${attachments[0].name || 'the invoice'} with AI…`);

  let extracted;
  const files = [];
  let qrResult = {};
  let usedModel = GEMINI_MODEL;
  const readStart = Date.now();
  try {
    for (const att of attachments) {
      const buf = await withRetry(async () => {
        const r = await fetch(att.url);
        if (!r.ok) { const e = new Error(`could not download the file (${r.status})`); e.retryable = r.status >= 500; throw e; }
        return Buffer.from(await r.arrayBuffer());
      });
      files.push({ buffer: buf, mimeType: att.contentType || 'image/jpeg', name: att.name || '' });
    }
    qrResult = await readFiscalQr(files);
    // retries and model fallback happen inside geminiJson; tell the thread when we switch models
    extracted = await extractInvoice(files, {
      onFallback: () => {
        usedModel = GEMINI_FALLBACK_MODEL;
        return thread.send('The AI is very busy right now. Trying a backup model; this can take a few more minutes…')
          .catch(err => console.error('could not post fallback notice:', err));
      },
    });
  } catch (err) {
    console.error('extract error:', err);
    heartbeat.failed('reading invoice', err);
    await sendReadFailure(thread, message, err.message);
    return null;
  }

  if (!extracted || typeof extracted !== 'object') {
    await sendReadFailure(thread, message, 'the AI returned nothing usable');
    return null;
  }
  heartbeat.readOk();
  console.log(`Read invoice ${attachments[0].name || message.id}${attachments.length > 1 ? ` (+${attachments.length - 1} pages)` : ''} with ${usedModel} in ${((Date.now() - readStart) / 1000).toFixed(1)}s (${(extracted.items || []).length} items, fiscal QR: ${qrResult.qr ? 'yes' : qrResult.several ? `${qrResult.several} different` : 'no'})`);
  applyQr(extracted, qrResult); // before the item checks, which compare against the totals
  // drop "carried forward" lines that sometimes slip through as items
  extracted.items = (extracted.items || []).filter(it => it && it.name &&
    !/^\s*transporte\s*$|a\s+transportar|transporte\s+anterior|transp\.?\s+anterior|soma\s+e\s+segue|transporte\s+da\s+p[aá]gina/i.test(it.name));

  extracted.items = normalizeItems(extracted.items, { pricesIncludeIva: extracted.line_prices_include_iva === true });
  extracted.itemsMismatch = itemsCheck(extracted.items, extracted);

  if (extracted.final_total_visible === false) {
    await thread.send('I could not find a total amount: this looks like a partial page (no final invoice total). ' +
      'If the invoice has several pages, post ALL the pages together in one message. Nothing was saved.');
    return null;
  }
  if (!extracted || !Number(extracted.total_gross)) {
    await thread.send('I could not find a total amount on the invoice. Please enter it manually in the ERP (Finance).');
    return null;
  }

  const { data: vendors } = await sb.from('vendors').select('*');
  let vendorMatch = await matchVendor(extracted.vendor_name, vendors || []);
  if (!vendorMatch.id && extracted.vendor_legal_name) vendorMatch = await matchVendor(extracted.vendor_legal_name, vendors || []);

  // price check: compare each line with what this vendor charged before for the same item text
  extracted.priceAlerts = [];
  if (vendorMatch.id && (extracted.items || []).length) {
    try {
      const { data: hist } = await sb.from('purchase_items')
        .select('item_name,unit_price_net,base_unit,purchase_date')
        .eq('vendor_id', vendorMatch.id).not('unit_price_net', 'is', null)
        .order('purchase_date', { ascending: false }).limit(2000);
      const latest = new Map();
      for (const h of hist || []) {
        const k = itemKey(h.item_name);
        if (k && !latest.has(k)) latest.set(k, { price: Number(h.unit_price_net), base_unit: h.base_unit, date: h.purchase_date });
      }
      extracted.priceAlerts = priceOutliers(extracted.items, latest);
    } catch (err) { console.error('price check error:', err.message); }
  }

  const duplicates = await findDuplicates(extracted, vendorMatch.id);

  return { thread, message, ctx, extracted, vendorMatch, sourceKey, files, pages: attachments.length, duplicates,
           flags: reviewFlags(extracted, duplicates) };
}

// Reasons to flag an invoice "Needs review" in the ERP (it is still saved).
function reviewFlags(x, duplicates) {
  const flags = [];
  const iva = x.iva_lines || [];
  if (!iva.length) flags.push('IVA not itemized (saved as 0%)');
  else {
    const sum = iva.reduce((t, l) => t + Number(l.base || 0) + Number(l.iva_amount || 0), 0);
    if (Math.abs(sum - Number(x.total_gross)) > 0.05) flags.push('IVA breakdown does not add up to the total');
  }
  if (!x.date) flags.push('date not detected');
  flags.push(...(x.qrNotes || []));
  if (x.itemsMismatch) flags.push(`the item lines add up to ${x.itemsMismatch.sum.toFixed(2)}, the invoice says ${x.itemsMismatch.target.toFixed(2)}`);
  if (duplicates && duplicates.length) flags.push(`possible duplicate of ${duplicates.map(d => d.invoice_number || 'an invoice').join(', ')}`);
  return flags;
}

// ---- duplicate detection ---------------------------------------------------

const cleanRef = (r) => String(r || '').replace(/[%_\\\[\]]/g, '').trim().slice(0, 40);

// Looks for invoices already saved with the same ATCUD or supplier invoice number, or with the
// same vendor + date + total. Only used to warn; never blocks saving.
async function findDuplicates(extracted, vendorId) {
  const found = new Map();
  try {
    const total = Number(extracted.total_gross);
    const select = 'id,invoice_number,expense_date,amount_gross,vendor_id';

    // the ATCUD identifies one single document in Portugal, whatever the supplier is called here
    if (extracted.atcud) {
      const { data } = await sb.from('receipts').select(`${select},note`).ilike('note', `%${extracted.atcud}%`).limit(50);
      const exact = new RegExp(`(^|[^A-Z0-9])${extracted.atcud}(?![0-9])`, 'i'); // "...-93" must not match "...-931"
      (data || []).filter(r => exact.test(r.note || '')).slice(0, 5).forEach(r => found.set(r.id, { ...r, why: 'same invoice code (ATCUD)' }));
    }
    for (const ref of new Set([cleanRef(extracted.invoice_ref), cleanRef(extracted.ai_invoice_ref)])) {
      if (!vendorId || !ref) continue;
      const { data } = await sb.from('receipts').select(select).eq('vendor_id', vendorId).ilike('note', `%[ref:${ref}]%`).limit(5);
      (data || []).forEach(r => { if (!found.has(r.id)) found.set(r.id, { ...r, why: 'same supplier invoice number' }); });
    }
    if (extracted.date && total) {
      let q = sb.from('receipts').select(select).eq('expense_date', extracted.date)
        .gte('amount_gross', total - 0.01).lte('amount_gross', total + 0.01);
      if (vendorId) q = q.eq('vendor_id', vendorId);
      const { data } = await q.limit(5);
      (data || []).forEach(r => { if (!found.has(r.id)) found.set(r.id, { ...r, why: vendorId ? 'same supplier, date and total' : 'same date and total' }); });
    }
  } catch (err) { console.error('duplicate check failed:', err); }
  return [...found.values()];
}

// ---- summary + buttons -----------------------------------------------------

// Dates more than this many days old, or in the future, get a warning in the summary.
const DATE_WARN_DAYS = 60;
function unusualDate(date, now = Date.now()) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  if (!m) return null;
  const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  if (Number.isNaN(t)) return null;
  const today = new Date(now); const t0 = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  const days = Math.round((t0 - t) / 86400000);
  if (days < -1) return 'is in the future';
  if (days > DATE_WARN_DAYS) return `is ${days} days ago`;
  return null;
}

function summaryText(p, state, note) {
  const { extracted: x, vendorMatch, ctx } = p;
  const lines = [];
  lines.push(`**Festival:** ${ctx.eventName || `(shared cost, season ${ctx.season})`}`);
  lines.push(`**Supplier:** ${x.vendor_name || '(not detected)'} ${vendorMatch.id ? `→ matches **${vendorMatch.name}**` : '→ **NEW supplier** (will be created)'}`);
  lines.push(`**Date:** ${x.date || '(not detected)'}`);
  const dateWarn = unusualDate(x.date);
  if (dateWarn) lines.push(`⚠️ Check the date: ${x.date} ${dateWarn}. ${x.fromQr ? 'It comes from the QR code, so check that this is the invoice you meant to post.' : 'It may be misread; fix it in the ERP after saving if needed.'}`);
  if (p.pages > 1) lines.push(`**Pages read:** ${p.pages}`);
  if (p.duplicates && p.duplicates.length) {
    lines.push('', '⚠️ **Possible duplicate.** Already saved: ' + p.duplicates.map(d =>
      `${d.invoice_number || 'an invoice'} (${d.expense_date || 'no date'}, ${money(d.amount_gross ?? 0)}; ${d.why})`).join('; ') +
      '. Press Discard if it is the same invoice.', '');
  }
  lines.push(`**Total:** ${money(x.total_gross)}`);
  if (x.fromQr) lines.push('_Date, total and IVA taken from the invoice QR code._');
  for (const n of x.qrNotes || []) lines.push(`⚠️ Check: ${n}.`);

  const ivaLines = x.iva_lines || [];
  if (ivaLines.length) {
    lines.push(`**IVA:** ` + ivaLines.map(l => `${l.rate}% → ${money(l.iva_amount || 0)}`).join(', '));
    const sum = ivaLines.reduce((t, l) => t + Number(l.base || 0) + Number(l.iva_amount || 0), 0);
    if (Math.abs(sum - Number(x.total_gross)) > 0.05) {
      lines.push(`⚠️ The IVA breakdown adds up to ${money(sum)}, not ${money(x.total_gross)}. Check it in the ERP after saving.`);
    }
  } else {
    lines.push('⚠️ IVA is not itemized on this invoice. It will be saved with IVA 0%. Fix it in the ERP if needed.');
  }
  const nifDigits = x.buyer_nif ? String(x.buyer_nif).replace(/\D/g, '') : '';
  if (nifDigits) lines.push(`**Buyer NIF:** ${nifDigits}${BUYER_NIFS[nifDigits] ? ` (${BUYER_NIFS[nifDigits]})` : ''}`);

  const items = x.items || [];
  if (items.length) {
    lines.push('', `**Items (${items.length}):**`);
    let used = lines.join('\n').length;
    let shown = 0;
    for (const it of items) {
      const l = formatItemLine(it, money);
      if (used + l.length > 1400) break;
      lines.push(l); used += l.length + 1; shown++;
    }
    if (shown < items.length) lines.push(`… and ${items.length - shown} more (all saved).`);
    if (items.cancelledPairs) lines.push(`_${items.cancelledPairs} cancelled line${items.cancelledPairs === 1 ? '' : 's'} (the item and its "Anulação") left out._`);
    if (x.itemsMismatch) lines.push(`⚠️ The item lines add up to ${money(x.itemsMismatch.sum)} but the invoice says ${money(x.itemsMismatch.target)} (before IVA). Some lines may be missing or misread.`);
    if (x.priceAlerts && x.priceAlerts.length) {
      lines.push('', '⚠️ **Price check** (more than 50% away from the last price from this supplier):');
      for (const a of x.priceAlerts.slice(0, 6)) {
        lines.push(`• ${a.name}: ${money(a.now)}/${a.unit} now, ${money(a.before)}/${a.unit} on ${String(a.date || '').slice(0, 10)} (${a.change > 0 ? '+' : ''}${Math.round(a.change * 100)}%). Check the quantity, size and price on the invoice.`);
      }
      if (x.priceAlerts.length > 6) lines.push(`… and ${x.priceAlerts.length - 6} more.`);
    }
    if (state.category && state.category !== 'produce') lines.push('_The item lines are only kept when the category is Ingredients; for this category only the expense is saved._');
    const noWeight = items.filter(i => i.packUnconfirmed);
    if (noWeight.length) lines.push(`_${noWeight.length} line${noWeight.length === 1 ? '' : 's'} with a size that is not printed in the item name (for example "COENTROS 500"): the price stays per unit. After saving, enter the weight in Ingredients > Items to match._`);
    if (items.some(i => i.qtyFixed)) lines.push('_(qty fixed) = the quantity read did not match price × quantity, so it was recalculated from the line amount._');
  } else {
    lines.push('', '_No line items detected. Only the total will be saved._');
  }

  lines.push('', `**Who paid:** ${state.paidBy ? PAID_BY.find(b => b.key === state.paidBy).label : 'not chosen'}`);
  lines.push(`**Category:** ${state.category ? CATEGORIES.find(c => c.key === state.category).label : 'not chosen'}`);
  if (state.notDeductible) lines.push('**IVA:** not deductible (applies to the whole invoice)');
  if (note) lines.push('', note);
  else lines.push('', 'Choose who paid and the category, then press Save.');
  const text = lines.join('\n');
  return text.length <= 1990 ? text : text.slice(0, 1960) + '\n… (message shortened)';
}

const p_items = (state) => state.itemCount ? new Array(state.itemCount) : [];
function buttonRows(state, disabled = false) {
  const btn = (id, label, selected, style) => new ButtonBuilder()
    .setCustomId(id).setLabel(label)
    .setStyle(style || (selected ? ButtonStyle.Success : ButtonStyle.Secondary))
    .setDisabled(disabled);

  const paid = new ActionRowBuilder().addComponents(
    PAID_BY.map(b => btn(`paid:${b.key}`, b.label, state.paidBy === b.key)));
  const cat1 = new ActionRowBuilder().addComponents(
    CATEGORIES.slice(0, 4).map(c => btn(`cat:${c.key}`, c.label, state.category === c.key)));
  const cat2 = new ActionRowBuilder().addComponents(
    ...CATEGORIES.slice(4).map(c => btn(`cat:${c.key}`, c.label, state.category === c.key)),
    btn('nodeduct', 'IVA not deductible', state.notDeductible)); // on/off, for personal purchases
  const ready = !!(state.paidBy && state.category);
  const actions = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('save').setLabel(state.warn ? 'Save anyway' : 'Save').setStyle(ButtonStyle.Primary).setDisabled(disabled || !ready),
    new ButtonBuilder().setCustomId('saveflag').setLabel('Save & flag for review').setStyle(ButtonStyle.Secondary).setDisabled(disabled || !ready),
    new ButtonBuilder().setCustomId('pricesonly').setLabel('Save prices only').setStyle(ButtonStyle.Secondary)
      .setDisabled(disabled || !(p_items(state).length)),
    new ButtonBuilder().setCustomId('discard').setLabel('Discard').setStyle(ButtonStyle.Danger).setDisabled(disabled),
  );
  return [paid, cat1, cat2, actions];
}

// Waits for button presses (runs outside the queue, so it never blocks other invoices).
async function askForDecision(thread, p) {
  const state = { paidBy: null, category: p.ctx.defaultCategory, warn: !!(p.duplicates && p.duplicates.length), itemCount: (p.extracted.items || []).filter(it => !it.negative).length };
  const baseFlags = [...(p.flags || [])];
  const msg = await thread.send({ content: summaryText(p, state), components: buttonRows(state) });

  const collector = msg.createMessageComponentCollector({ time: DECISION_TIMEOUT_MS });
  let saving = false;

  collector.on('collect', async (i) => {
    try {
      if (saving) { await i.deferUpdate(); return; }
      const [kind, value] = i.customId.split(':');

      if (kind === 'paid') { state.paidBy = value; }
      else if (kind === 'cat') { state.category = value; }
      else if (i.customId === 'nodeduct') { state.notDeductible = !state.notDeductible; }
      else if (i.customId === 'discard') {
        saving = true;
        await i.update({ content: summaryText(p, state, 'Discarded. Nothing was saved.'), components: buttonRows(state, true) });
        collector.stop('discarded');
        return;
      } else if (i.customId === 'pricesonly') {
        if (p.duplicates && p.duplicates.length) {
          // only refuse when that expense already has item lines; an imported expense (from the spreadsheet) has none
          const { data: have } = await sb.from('purchase_items').select('id').in('receipt_id', p.duplicates.map(d => d.id)).limit(1);
          if (have && have.length) {
            await i.reply({ content: 'This invoice is already saved with its item lines, so its prices are already stored. Press Discard.', ephemeral: true });
            return;
          }
        }
        saving = true;
        await i.update({ content: summaryText(p, state, 'Saving prices…'), components: buttonRows(state, true) });
        try {
          const n = await savePricesOnly(p);
          await msg.edit({ content: summaryText(p, state, `Saved ${n} price lines from this invoice. No expense was created, so no totals change.`), components: buttonRows(state, true) });
          collector.stop('saved');
        } catch (err) {
          console.error('prices-only error:', err);
          heartbeat.failed('saving prices', err);
          saving = false;
          await msg.edit({ content: summaryText(p, state, `I could not save the prices: ${err.message}. You can try again.`), components: buttonRows(state) });
        }
        return;
      } else if (i.customId === 'save' || i.customId === 'saveflag') {
        if (!state.paidBy || !state.category) {
          await i.reply({ content: 'Choose who paid and the category first.', ephemeral: true });
          return;
        }
        let respond = i;   // the interaction we answer (the button, or the note pop-up)
        p.flags = [...baseFlags];
        if (i.customId === 'saveflag') {
          const modal = new ModalBuilder().setCustomId('flagnote').setTitle('Flag for review').addComponents(
            new ActionRowBuilder().addComponents(
              new TextInputBuilder().setCustomId('reason').setLabel('What looks wrong? (optional)')
                .setStyle(TextInputStyle.Short).setRequired(false).setMaxLength(150)));
          await i.showModal(modal);
          const sub = await i.awaitModalSubmit({
            time: 5 * 60 * 1000,
            filter: (x) => x.customId === 'flagnote' && x.user.id === i.user.id,
          }).catch(() => null);
          if (!sub) return;   // pop-up closed without sending: nothing happens
          const reason = sub.fields.getTextInputValue('reason').replace(/[\[\]]/g, '').trim();
          p.flags.push(`flagged for review by ${i.user.username}${reason ? `: ${reason}` : ''}`);
          respond = sub;
        }
        if (saving) { await respond.deferUpdate().catch(() => {}); return; }
        saving = true;
        await respond.update({ content: summaryText(p, state, 'Saving…'), components: buttonRows(state, true) });
        try {
          const invoiceNumber = await saveInvoice(p, state);
          const where = p.ctx.eventName ? `festival **${p.ctx.eventName}**` : `shared costs, season ${p.ctx.season}`;
          const flagNote = p.flags && p.flags.length ? `\nMarked **Needs review** in the app: ${p.flags.join('; ')}.` : '';
          await msg.edit({ content: summaryText(p, state, `Saved as **${invoiceNumber}** in ${where}.${flagNote}`), components: buttonRows(state, true) });
          collector.stop('saved');
        } catch (err) {
          console.error('save error:', err);
          heartbeat.failed('saving invoice', err);
          saving = false;
          await msg.edit({ content: summaryText(p, state, `I could not save it: ${err.message}. You can press Save to try again.`), components: buttonRows(state) });
        }
        return;
      } else { await i.deferUpdate(); return; }

      await i.update({ content: summaryText(p, state), components: buttonRows(state) });
    } catch (err) {
      console.error('button error:', err);
    }
  });

  collector.on('end', async (_c, reason) => {
    if (reason === 'time') {
      try { await msg.edit({ content: summaryText(p, state, 'Not confirmed in time. Nothing was saved. Post the photo again when you want to retry.'), components: buttonRows(state, true) }); } catch {}
    }
  });
}

// ---- Gemini ----------------------------------------------------------------

async function extractInvoice(files, { onFallback } = {}) {
  const prompt = `You are reading ${files.length > 1 ? `${files.length} images that are the PAGES of ONE supplier invoice (combine them into a single invoice)` : 'a photo or PDF of a supplier invoice'} for a small food business in Portugal.
Extract the following as JSON, with EXACTLY these keys:
{
  "vendor_name": string,                 // the name the supplier is commonly known by: the brand or logo on the document (e.g. "Intermarché", "Recheio", "Continente"), even when the legal company is named differently
  "vendor_legal_name": string | null,    // the legal company name as printed (e.g. "INTERVIANA SUPERMERCADOS LDA"), else null
  "invoice_ref": string | null,          // the supplier's own invoice/document number as printed (e.g. "FT 2026/1234"), else null
  "date": string | null,                 // invoice date, as YYYY-MM-DD
  "total_gross": number,                 // FINAL total of the whole invoice, including IVA (VAT)
  "final_total_visible": boolean,        // true if the final invoice total / IVA summary is visible; false if the images look like a partial page (only a subtotal such as "a transportar" and no final total)
  "buyer_nif": string | null,            // the customer's NIF/VAT number if printed (9 digits, no spaces or country prefix), else null
  "iva_lines": [ { "rate": number, "base": number, "iva_amount": number } ],  // one per distinct IVA rate on the invoice (Portuguese rates are usually 23, 13, or 6); empty array if not itemized by rate
  "line_prices_include_iva": boolean,    // true only if the unit prices and line amounts printed on the lines already include IVA (typical of retail receipts); false when they are before IVA (typical of wholesale invoices that show a separate IVA % column)
  "items": [ {
      "name": string,                    // description as printed
      "qty": number,                     // TOTAL quantity bought on that line (see the rules below)
      "unit": string,                    // unit that qty and unit_price are expressed in: "kg" if sold by weight, "l" if by volume, "un" if counted units
      "pack_size": number | null,        // only when unit is "un": the size of ONE unit as printed in the description (5 for "5 KG", 1 for "1L", 4.6 for "4.600KG"); else null
      "pack_unit": string | null,        // "kg", "g", "l", "ml", or "un" (for a box or pack of N units, e.g. "100UN") for pack_size; else null
      "unit_price": number,              // price per unit of "unit", as printed (the "Preço Uni." column, before IVA when the invoice shows IVA separately)
      "amount": number,                  // line total as printed (the "Valor Mercadoria" / "Total" column)
      "iva_rate": number | null,         // IVA % of that line if printed (6, 13, 23), else null
      "cancellation": boolean            // true if the line is a cancellation or return (under a heading such as "Anulação", "Devolução", "Estorno", or printed with a minus sign); such a line cancels an earlier line
  } ]  // one per purchased product line across ALL pages; empty array if the invoice doesn't itemize
}
Rules for the items:
- "qty" is the total quantity of the line: the column called "Qt.Total", "Quantidade" or "Qtd". Some invoices also have columns like "Vol." (number of boxes or volumes) and "Qt./Vol." (quantity per volume) BEFORE the total quantity: those are NOT the quantity, and you must never join digits from two columns into one number. The check is that qty x unit_price must equal amount.
- If qty has decimals (for example 5,220) the line is sold by weight or volume: unit "kg" or "l", pack_size null. Wording in the name such as "SACO 4 UNID." then just describes the packaging.
- If qty is a whole number of units and the description has a size ("ARROZ 5 KG", "SUMO 1L"), use unit "un" with that pack_size and pack_unit.
- If the same page appears more than once among the files (for example two copies of "Folha 1 de 2", or a page marked "Duplicado" or "Cópia"), read it only once: never list the same product line twice because of a repeated page.
- Many wholesale invoices print the unit of each line in a column (UNI, KG, L, CX): use it as "unit" ("UNI" means "un"). Product codes such as "BFO75" are references, not quantities.
- Weighed products on receipts are sometimes printed on two lines (the name, then "0,532 kg x 3,99"); return ONE item with the weight as qty and unit "kg".
- Discount lines ("Desconto", "Poupança") are items with a negative amount. If an item has "pack_size" written as a multipack (for example "6x1L"), pack_size is the TOTAL content of one unit (6 for 6 x 1 L).
- Numbers use a dot as the decimal separator in your answer (the invoice may print commas).
IMPORTANT: multi-page invoices print "carried forward" subtotals at the bottom or top of pages (e.g. "Transporte", "A transportar", "Transporte anterior", "Soma e segue"). These are running subtotals, NOT purchased items: do NOT include them in "items" and do NOT use them as the total. A real delivery or freight charge that is billed as its own product line (e.g. "Portes", "Taxa de entrega") IS an item.
Respond with ONLY the JSON object, no other text. Use null for anything you can't read confidently rather than guessing.`;

  const parts = [{ text: prompt }];
  for (const f of files) parts.push({ inline_data: { mime_type: f.mimeType, data: f.buffer.toString('base64') } });
  return geminiJson({
    contents: [{ parts }],
    generationConfig: { responseMimeType: 'application/json', temperature: 0 },
  }, { onFallback });
}

// Calls the main model with retries; if it is still overloaded (503) after all the
// long waits, tries the fallback model with the same retries. Throws the last error.
// onFallback (optional) is called once, just before switching to the fallback model.
async function geminiJson(body, { onFallback } = {}) {
  try {
    return await geminiWithRetries(GEMINI_MODEL, body);
  } catch (err) {
    if (err.status !== 503 || !GEMINI_FALLBACK_MODEL || GEMINI_FALLBACK_MODEL === GEMINI_MODEL) throw err;
    console.warn(`Gemini ${GEMINI_MODEL} still overloaded (503); trying fallback model ${GEMINI_FALLBACK_MODEL}`);
    if (onFallback) await onFallback();
    return await geminiWithRetries(GEMINI_FALLBACK_MODEL, body);
  }
}

async function geminiWithRetries(model, body) {
  let overload = 0, short = 0;
  for (;;) {
    try { return await geminiOnce(model, body); }
    catch (err) {
      let wait;
      if ((err.status === 503 || err.status === 429) && overload < GEMINI_OVERLOAD_WAITS_MS.length) {
        wait = GEMINI_OVERLOAD_WAITS_MS[overload++];
      } else if (err.status !== 503 && err.status !== 429 && err.retryable !== false && short < GEMINI_SHORT_WAITS_MS.length) {
        wait = GEMINI_SHORT_WAITS_MS[short++];
      } else {
        throw err;
      }
      console.warn(`Gemini ${model}: ${err.message}; retrying in ${wait / 1000}s`);
      await sleep(wait);
    }
  }
}

async function geminiOnce(model, body) {
  let res;
  try {
    res = await fetch(`${geminiUrl(model)}?key=${GEMINI_API_KEY}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
  } catch (err) { throw err; } // network error: retryable
  if (!res.ok) {
    const e = new Error(`Gemini API error (${res.status})`);
    e.status = res.status;
    e.retryable = res.status === 429 || res.status >= 500;
    console.error('Gemini error body:', await res.text());
    throw e;
  }
  const data = await res.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) throw new Error('Gemini returned no content');
  try { return JSON.parse(text); }
  catch { throw new Error('Gemini returned something that is not valid JSON'); }
}

async function callGeminiJson(prompt) {
  return geminiJson({
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: { responseMimeType: 'application/json', temperature: 0 },
  });
}

// ---- vendor matching -------------------------------------------------------

function normalize(s) { return String(s || '').toLowerCase().trim(); }

async function matchVendor(name, vendors) {
  if (!name) return { id: null, name: null };
  const n = normalize(name);
  for (const v of vendors) {
    const candidates = [v.name, ...(v.aliases || [])].map(normalize).filter(Boolean);
    if (candidates.some(c => c === n || c.includes(n) || n.includes(c))) return { id: v.id, name: v.name };
  }
  if (vendors.length) {
    try {
      const ai = await callGeminiJson(`A user is adding a purchase invoice from a vendor named "${name}".
Here is the list of vendors already in the system:
${JSON.stringify(vendors.map(v => ({ id: v.id, name: v.name, aliases: v.aliases })))}

Decide if "${name}" is very likely the SAME real-world vendor as one already in the list (typo/abbreviation/formatting difference), as opposed to a genuinely different vendor.
Respond with ONLY JSON: { "matchId": "<id or null>", "confidence": "high" | "medium" | "low" }. Only return a matchId for "high" or "medium" confidence.`);
      if (ai && ai.matchId && (ai.confidence === 'high' || ai.confidence === 'medium')) {
        const v = vendors.find(x => x.id === ai.matchId);
        if (v) return { id: v.id, name: v.name };
      }
    } catch (err) { console.error('vendor AI match failed:', err); }
  }
  return { id: null, name: null };
}

// ---- saving ----------------------------------------------------------------

function extensionOf(f) {
  const m = /\.([A-Za-z0-9]{2,5})$/.exec(f.name || '');
  if (m) return '.' + m[1].toLowerCase();
  if (/pdf/i.test(f.mimeType)) return '.pdf';
  if (/png/i.test(f.mimeType)) return '.png';
  if (/webp/i.test(f.mimeType)) return '.webp';
  return '.jpg';
}
async function ensureVendor(p) {
  const { extracted, vendorMatch } = p;
  let vendorId = vendorMatch.id;
  if (!vendorId && extracted.vendor_name) {
    const { data, error } = await sb.from('vendors').insert({ name: extracted.vendor_name }).select();
    if (error) throw error;
    vendorId = data[0].id;
    p.vendorMatch = { id: vendorId, name: extracted.vendor_name }; // so a retry does not create it twice
  }
  return vendorId;
}

// Saves only the price lines (no receipt, no costs): used for old invoices that already count in the books.
async function savePricesOnly(p) {
  const { extracted, sourceKey } = p;
  const items = (extracted.items || []).filter(it => it && it.name && !it.negative);
  if (!items.length) throw new Error('there are no item lines to save');

  const { data: already } = await sb.from('purchase_items').select('id').eq('source_key', sourceKey).limit(1);
  if (already && already.length) throw new Error('the prices of this message were already saved');
  const vendorId = await ensureVendor(p);
  if (vendorId && extracted.date) {
    const first = items[0];
    const { data: same } = await sb.from('purchase_items').select('id,amount')
      .eq('vendor_id', vendorId).eq('purchase_date', extracted.date).eq('item_name', first.name).not('source_key', 'is', null).limit(5);
    if ((same || []).some(r => Math.abs(Number(r.amount) - Number(first.amount)) < 0.02)) throw new Error('prices from this supplier, date and items are already saved');
  }
  await rememberVendorNames(vendorId, extracted);

  const uploaded = [];
  try {
    const folder = `prices/${String(extracted.date || 'undated').slice(0, 10)}-${String(sourceKey).replace(/[^A-Za-z0-9_-]/g, '_')}`;
    for (let i = 0; i < (p.files || []).length; i++) {
      const f = p.files[i];
      const path = `${folder}/page-${i + 1}${extensionOf(f)}`;
      const { error: upErr } = await sb.storage.from('invoices').upload(path, f.buffer, { contentType: f.mimeType, upsert: true });
      if (upErr) throw new Error(`could not store the invoice file (${upErr.message})`);
      uploaded.push(path);
    }
    const rows = items.map(item => ({
      receipt_id: null,
      vendor_id: vendorId,
      ingredient_id: null,
      item_name: item.name,
      qty: item.qty || null,
      unit: item.unit || null,
      unit_price: item.unit_price || null,
      amount: item.amount || null,
      pack_size: item.pack_size || null,
      pack_unit: item.pack_unit || null,
      iva_rate: item.iva_rate || null,
      base_unit: item.base_unit || null,
      unit_price_net: item.price_base ?? null,
      purchase_date: extracted.date || null,
      source_key: sourceKey,
      source_files: uploaded,
    }));
    const { error } = await sb.from('purchase_items').insert(rows);
    if (error) throw error;
  } catch (err) {
    if (uploaded.length) await sb.storage.from('invoices').remove(uploaded).catch(() => {});
    throw err;
  }
  return items.length;
}

// remember the printed names as aliases so the next invoice matches at once
async function rememberVendorNames(vendorId, extracted) {
  if (!vendorId) return;
  try {
    const { data: v } = await sb.from('vendors').select('name,aliases').eq('id', vendorId).single();
    const known = new Set([v.name, ...(v.aliases || [])].map(x => normalize(x)));
    const add = [extracted.vendor_name, extracted.vendor_legal_name].filter(n => n && !known.has(normalize(n)));
    if (add.length) await sb.from('vendors').update({ aliases: [...(v.aliases || []), ...add] }).eq('id', vendorId);
  } catch (err) { console.error('vendor alias update failed:', err); }
}

async function saveInvoice(p, state) {
  const { extracted, vendorMatch, ctx, message, sourceKey } = p;

  const vendorId = await ensureVendor(p);

  await rememberVendorNames(vendorId, extracted);

  const total = Number(extracted.total_gross);
  let ivaLines = extracted.iva_lines && extracted.iva_lines.length
    ? extracted.iva_lines
    : [{ rate: 0, base: total, iva_amount: 0 }];
  // Not deductible: same as the ERP form, the IVA becomes part of the cost (amount = gross, IVA 0).
  if (state.notDeductible) {
    ivaLines = ivaLines.map(l => ({ ...l, base: Number(l.base ?? (total - (l.iva_amount || 0))) + Number(l.iva_amount || 0), iva_amount: 0 }));
  }
  const totalIva = ivaLines.reduce((s, l) => s + Number(l.iva_amount || 0), 0);
  const amountNet = total - totalIva;

  const shared = !ctx.eventId;
  const buyerNif = extracted.buyer_nif ? String(extracted.buyer_nif).replace(/\D/g, '') || null : null;

  const { data: receiptRows, error: receiptErr } = await sb.from('receipts').insert({
    event_id: ctx.eventId,
    vendor_id: vendorId,
    expense_date: extracted.date || null,
    amount_net: amountNet,
    iva_total: totalIva,
    amount_gross: total,
    status: p.flags && p.flags.length ? 'needs_review' : 'confirmed',
    discord_message_id: sourceKey,
    paid_by: state.paidBy,
    source: 'discord',
    is_shared: shared,
    season: shared ? ctx.season : null,
    buyer_nif: buyerNif,
    note: `Scanned from Discord (${ctx.eventName ? `${ctx.eventName} invoice channel` : 'general invoice channel'}) — posted by ${message.author.username}` +
      (cleanRef(extracted.invoice_ref) ? ` [ref:${cleanRef(extracted.invoice_ref)}]` : '') +
      (extracted.atcud ? ` [atcud:${extracted.atcud}]` : '') +
      (p.flags && p.flags.length ? ` [review: ${p.flags.join('; ').replace(/[\[\]]/g, '')}]` : ''),
  }).select();
  if (receiptErr) throw receiptErr;
  const receipt = receiptRows[0];

  const uploaded = [];
  try {
    // keep the original photos / PDF pages in the private "invoices" bucket
    const folder = String(receipt.invoice_number || receipt.id).replace(/[^A-Za-z0-9_-]/g, '_');
    const year = (extracted.date || '').slice(0, 4) || 'undated';
    for (let i = 0; i < (p.files || []).length; i++) {
      const f = p.files[i];
      const path = `${year}/${folder}/page-${i + 1}${extensionOf(f)}`;
      const { error: upErr } = await sb.storage.from('invoices').upload(path, f.buffer, { contentType: f.mimeType, upsert: true });
      if (upErr) throw new Error(`could not store the invoice file (${upErr.message})`);
      uploaded.push(path);
    }
    if (uploaded.length) {
      const { error: rfErr } = await sb.from('receipts').update({ receipt_files: uploaded }).eq('id', receipt.id);
      if (rfErr) throw rfErr;
    }

    const lineInserts = ivaLines.map(l => ({
      receipt_id: receipt.id,
      category: state.category,
      amount: Number(l.base ?? (total - (l.iva_amount || 0))),
      amount_gross: Number(l.base ?? total) + Number(l.iva_amount || 0),
      iva_rate: l.rate || 0,
      iva_amount: l.iva_amount || 0,
      iva_deductible: !state.notDeductible,
    }));
    const { error: linesErr } = await sb.from('receipt_lines').insert(lineInserts);
    if (linesErr) throw linesErr;

    // product lines feed the ingredient price matrix, so keep them only for the Ingredients category
    const items = state.category === 'produce' ? (extracted.items || []).filter(it => it && it.name && !it.negative) : [];
    if (items.length) {
      const rows = items.map(item => ({
        receipt_id: receipt.id,
        vendor_id: vendorId,
        ingredient_id: null, // ingredient matching is a later stage
        item_name: item.name,
        qty: item.qty || null,
        unit: item.unit || null,
        unit_price: item.unit_price || null,           // net, per unit of sale
        amount: item.amount || null,                   // net line total
        pack_size: item.pack_size || null,
        pack_unit: item.pack_unit || null,
        iva_rate: item.iva_rate || null,
        base_unit: item.base_unit || null,             // kg, l or un
        unit_price_net: item.price_base ?? null,       // net price per base unit
        purchase_date: extracted.date || null,
      }));
      const { error: piErr } = await sb.from('purchase_items').insert(rows);
      if (piErr) throw piErr;
    }
  } catch (err) {
    // do not leave a half-saved invoice behind (lines and items cascade with the receipt)
    await sb.from('receipts').delete().eq('id', receipt.id);
    if (uploaded.length) await sb.storage.from('invoices').remove(uploaded).catch(() => {});
    throw err;
  }

  return receipt.invoice_number || 'the invoice';
}

client.login(DISCORD_BOT_TOKEN);
