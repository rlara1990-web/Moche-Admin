# Moche Verde — Invoice bot

Watches **every channel registered as an invoice channel**: one per festival (set
per event in the ERP, so each new festival's channel works the moment you paste its
ID in) plus one optional general channel for shared pre-season costs, which are saved
as shared costs of one season (default 2027).

When you or Zac post a photo (or PDF) of a supplier invoice in one of those channels,
the bot opens a thread, reads the invoice with Gemini (vendor, date, total, IVA by
rate, buyer NIF, line items) and posts a summary with buttons: **who paid** (Rodrigo,
Zac, Moche Verde), **category** (Ingredients, Festival fee, Staff, Truck, Transport,
Setup, Misc) and **Save / Discard**. Nothing is written until Save is pressed and both
choices are made. On Save it creates the invoice in the same Supabase database the ERP
uses (the database assigns the internal MV-YYYY-NNNN number), already assigned to the
festival of that channel, and keeps the raw line items for the later ingredient price
matching. Invoices are processed one at a time and Gemini calls are retried.

This needs to run 24/7, so it can't live on your computer — see "Deploy" below.

## 1. Create the bot in Discord

1. Go to https://discord.com/developers/applications → **New Application** → name
   it e.g. "Moche Verde Invoices".
2. Left sidebar → **Bot** → **Reset Token** → copy it. This is `DISCORD_BOT_TOKEN`.
   Keep it secret — anyone with it can control the bot.
3. Same **Bot** page → scroll to **Privileged Gateway Intents** → turn on
   **MESSAGE CONTENT INTENT**. (Required — without it the bot can't read the
   message or see the attached photo.)
4. Left sidebar → **OAuth2** → **URL Generator**:
   - Scopes: check **bot**.
   - Bot Permissions: check **View Channels**, **Send Messages**, **Create Public
     Threads**, **Send Messages in Threads**, **Add Reactions**, **Read Message
     History**.
   - Copy the generated URL at the bottom, open it in your browser, pick your
     Moche Verde server, and authorize it.
5. **Give the bot access to every invoice channel.** If your festival subgroup
   channels are private (restricted to certain roles), the bot won't see messages
   there just by being in the server — you need to add it (or its role) to each
   channel's permissions individually: right-click the channel → **Edit Channel →
   Permissions → Add members/roles** → add the bot. Do this for every festival's
   invoice channel and for the general one, and remember to do it again each time
   you create a new festival channel next season.

## 2. Register each festival's channel in the ERP

For every festival, open it in the ERP (Events → edit the event) and paste that
festival's Discord channel ID into **"Discord invoice channel ID"**. To get the
ID: **User Settings → Advanced → Developer Mode** → on, then right-click the
channel → **Copy Channel ID**. That's the only place per-festival channels are
configured — the bot looks this up from the database on every message, so a
channel you just registered works immediately, no redeploy needed.

If you also want a general channel for costs that aren't tied to any festival
(pre-season setup, etc.), copy its ID too — that one goes in the bot's own
`DISCORD_GENERAL_INVOICE_CHANNEL_ID` environment variable (next step), not in the
ERP, since it isn't a festival.

## 3. Get the other keys

- **Gemini API key**: https://aistudio.google.com/apikey (free tier, no card) —
  same key you already set up for the ERP's `ai-assist` function, or a new one,
  either works.
- **Supabase service role key**: Supabase dashboard → your project → **Project
  Settings → API** → copy the **`service_role`** key (not the `anon` one — the bot
  needs to bypass the login-required RLS rules since it isn't a signed-in browser
  session). Treat this like a master password: it has full access to your
  database. Never put it in `index.html` or anywhere public — only in Railway's
  environment variables (next step).

## 4. Deploy to Railway (recommended — free tier, always on)

1. Push this `discord-bot/` folder to its own GitHub repo (e.g.
   `moche-verde-invoice-bot`), or a subfolder of one.
2. https://railway.app → sign in with GitHub → **New Project** → **Deploy from
   GitHub repo** → pick the repo. If the bot is in a subfolder of a bigger repo,
   set the Railway service's **Root Directory** to that subfolder.
3. Once it's created: **Variables** tab → add these, matching `.env.example`:
   ```
   DISCORD_BOT_TOKEN=...
   DISCORD_GENERAL_INVOICE_CHANNEL_ID=...   (optional — leave unset if you don't have a general channel)
   GEMINI_API_KEY=...
   SUPABASE_URL=https://xxxxx.supabase.co
   SUPABASE_SERVICE_ROLE_KEY=...
   ```
   Optional: `GEMINI_MODEL` (main model, default `gemini-3.5-flash-lite`) and
   `GEMINI_FALLBACK_MODEL` (default `gemini-3.5-flash`). When Gemini answers 503
   (overloaded) or 429 (rate limit) the bot waits 5, 15, 45 and 90 seconds between
   attempts; if the main model is still overloaded after that, it tries the
   fallback model the same way before giving up. If reading still fails, the thread
   shows a **Retry** button to try again later without posting the photo again.
4. Railway auto-detects `package.json` and runs `npm install && npm start`. Check
   the **Deployments** tab logs — you should see `Logged in as ...`. If it
   doesn't, the logs will say why (usually a missing/wrong env var).
5. From then on: any push to that GitHub repo redeploys the bot automatically, and
   any festival channel you register in the ERP works without touching Railway at
   all.

## Heartbeat (is the bot alive?)

Run `sql_bot_status.sql` once in the Supabase SQL editor. From then on the bot updates one
row in `bot_status` every hour while it is connected to Discord (`last_seen_at`), plus the
last invoice read and the last error. If `last_seen_at` is more than 2 hours old, the bot
is down: check Deploy Logs in Railway. Without the table the bot works as usual.

## One message = one invoice (multi-page invoices)

All photos or PDFs inside the SAME Discord message are read together as the pages of
ONE invoice (up to 8 pages): one thread, one summary, one saved invoice. Post different
invoices in different messages. Page-to-page "carried forward" lines (Transporte,
A transportar...) are ignored. If the images look like a partial page (a subtotal but
no final total), the bot says so and saves nothing, so you can repost all the pages
together.

## Fiscal QR code

Portuguese invoices carry a QR code with the exact date, number, IVA by rate and total. When
a photo has a readable one, the bot uses those values instead of the AI's; the supplier name
and the products still come from the AI, because the QR does not include them. If the two
totals differ, the summary says so and the invoice is flagged "Needs review". Without a
readable QR the bot works from the AI alone. QR codes inside PDF files are not read yet.

## IVA not deductible

For personal purchases, press **IVA not deductible** before Save (press it again to undo).
It applies to the whole invoice, so pay personal items on a separate receipt. By default
the IVA is saved as deductible.

## Duplicate warning

Before showing the buttons the bot looks for invoices already saved with the same
supplier invoice number (read from the photo and stored in the invoice note as
`[ref:...]`), the same ATCUD (the unique document code in the QR, stored as
`[atcud:...]`) or with the same vendor, date and total. If it finds one, the summary shows
"Possible duplicate" with the existing invoice number and the Save button becomes
"Save anyway". It only warns: it never blocks, because two real purchases can
coincide. Press Discard if it is the same invoice.

## Catch-up: invoices posted while the bot was off

The bot only sees messages live, but when it starts (and after a dropped connection)
it also checks the last 100 messages of every registered invoice channel, within the
last `CATCHUP_DAYS` days (default 14, optional env var). For each photo or PDF that
has no thread yet, it opens one, writes "This invoice was posted while I was offline"
and shows the usual summary and buttons. Photos that were already saved, discarded,
unreadable or expired are skipped. A photo whose old buttons stopped working (the bot
restarted while it was waiting) is re-asked in its existing thread. Photos older than
the window or beyond the last 100 messages are not picked up; enter those manually.

So the bot does not have to run all the time: post invoices whenever you want, start
the bot when you want them processed, and press the buttons then.

## Testing it

Post a clear photo of a real invoice in a registered channel. The bot should:
1. Open a thread on your message and say it's reading it.
2. Post a summary (festival or shared cost, vendor, date, total, IVA, buyer NIF,
   items) with the buttons. A vendor it doesn't know is flagged as NEW and gets
   created on Save.
3. Save only after you choose who paid and the category and press Save.

If you post in a channel that isn't registered (not a festival's channel, not the
general one), the bot silently ignores it. If it reads something wrong (total, IVA),
press Discard and enter it manually in the ERP, or Save and correct it there.

Limits to know: pending confirmations live in the bot's memory, so if the bot
restarts, old buttons stop working and the photo has to be posted again. The same
photo cannot be saved twice (the bot checks).

## What it does NOT do

- It only watches registered invoice channels; every other channel is ignored.
- It never edits or deletes existing invoices. It only inserts new ones, after Save
  (if saving fails halfway, it removes the partial invoice).
- It does not create ingredients or fill the Ingredients price matrix yet. That is
  the next stage (name matching across vendors, unit normalization, net prices).

## Invoice files (photos / PDF pages)

Before using this version, run `sql_invoice_files.sql` (in the Moche Admin folder) once in the Supabase SQL editor. It adds the `receipt_files` column and a private Storage bucket called `invoices`.
When you press Save, the bot uploads every page of the invoice to that bucket (`<year>/<invoice number>/page-N`) and stores the list on the invoice. In the ERP, the paperclip opens all pages together in one tab. If the upload fails, nothing is saved.

## Save prices only

The summary has a "Save prices only" button. It stores just the item lines and the photo pages (no expense, no payer or category needed), so old invoices that are already in the books can feed the price comparison without changing any total. Run `sql_prices_only.sql` once before using it.
