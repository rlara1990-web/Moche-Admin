// Heartbeat: keeps one row in `bot_status` (see sql_bot_status.sql) so a scheduled check can
// tell from outside whether the bot is alive. If the table is missing or Supabase fails, it
// only logs: the heartbeat must never affect the invoices.

const ROW_ID = 'discord-bot';
const HEARTBEAT_MS = 60 * 60 * 1000;

export function createHeartbeat(sb, isConnected, { intervalMs = HEARTBEAT_MS } = {}) {
  let timer = null;

  // Only the given columns are updated, so the last read and last error survive a restart.
  async function write(fields) {
    try {
      const { error } = await sb.from('bot_status').upsert({ id: ROW_ID, ...fields });
      if (error) console.error('heartbeat error:', error.message);
    } catch (err) { console.error('heartbeat error:', err.message); }
  }

  const now = () => new Date().toISOString();

  async function beat(extra = {}) {
    if (!isConnected()) { console.warn('heartbeat skipped: not connected to Discord'); return; }
    await write({ last_seen_at: now(), ...extra });
  }

  return {
    async start() {
      if (timer) return;
      timer = setInterval(beat, intervalMs);
      await beat({ started_at: now() });
    },
    stop() { clearInterval(timer); timer = null; },
    readOk: () => write({ last_seen_at: now(), last_read_at: now() }),
    failed: (where, err) => write({
      last_seen_at: now(), last_error_at: now(),
      last_error: `${where}: ${(err && err.message) || err}`.slice(0, 300),
    }),
  };
}
