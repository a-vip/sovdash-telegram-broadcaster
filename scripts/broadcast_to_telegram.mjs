import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const STATE_FILE = join(ROOT, 'state', 'sent_events.json');

const API_URL = process.env.SOVDASH_EVENTS_URL || 'https://app.sovdash.com/api/events?timespan=7d';
const FALLBACK_SNAPSHOT_URL =
  'https://raw.githubusercontent.com/a-vip/Sovereign_Intelligence_Dashboard/main/data/liveSignalsSnapshot.json';

const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';
const DRY_RUN = process.env.DRY_RUN === '1' || !BOT_TOKEN || !CHAT_ID;
const MAX_PER_RUN = Math.max(1, Number(process.env.MAX_PER_RUN || 8));

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function severityCircle(severity) {
  const s = Number(severity) || 2;
  if (s >= 5) return '🔴';
  if (s === 4) return '🟠';
  if (s === 3) return '🟡';
  if (s === 2) return '🟢';
  return '🔵';
}

function formatTelegramMessage(ev) {
  const circle = severityCircle(ev.severity);
  const title = escapeHtml(String(ev.title || 'Sovereign Alert').trim());
  const rawSummary = String(ev.details?.summary || ev.summary || ev.description || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const desc = escapeHtml(rawSummary.length > 260 ? `${rawSummary.slice(0, 257)}...` : rawSummary);
  const loc = escapeHtml(String(ev.location || 'Global').trim());
  const cat = escapeHtml(String(ev.category || 'Political').trim());
  const sev = Number(ev.severity) || 2;
  const src = escapeHtml(String(ev.details?.source || ev.source || 'Sovereign Observatory').trim());
  const id = String(ev.id || '').replace(/^(db-|rss-)/, '');
  const viewUrl = `https://app.sovdash.com/?event=${encodeURIComponent(id)}`;

  const lines = [
    `${circle} <b>${title}</b>`,
    desc ? `${desc}\n` : '',
    `📍 ${loc}`,
    `${cat} · Severity S${sev}`,
    `Source: ${src}`,
    `<a href="${viewUrl}">View on Sovereign Dashboard</a>`
  ].filter(Boolean);

  return lines.join('\n');
}

function pickPrimaryMedia(ev) {
  const media = Array.isArray(ev.media) && ev.media.length > 0
    ? ev.media
    : Array.isArray(ev.details?.media) && ev.details.media.length > 0
      ? ev.details.media
      : null;
  if (media && media[0]?.url) return media[0];
  const fallbackImg = ev.imageUrl || ev.details?.imageUrl;
  if (fallbackImg) return { type: 'image', url: fallbackImg };
  return null;
}

async function telegramApiCall(method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(12000)
  });
  const json = await res.json();
  if (!res.ok || !json.ok) {
    throw new Error(`Telegram ${method} failed: ${json.description || res.status}`);
  }
  return json;
}

async function dispatchEventToTelegram(ev) {
  const text = formatTelegramMessage(ev);
  const media = pickPrimaryMedia(ev);

  if (DRY_RUN) {
    console.log('--- [DRY RUN] WOULD SEND ---');
    console.log('MEDIA:', media ? `${media.type}: ${media.url}` : 'none');
    console.log(text);
    return;
  }

  // Telegram captions for media top out at 1024 characters
  if (media && text.length <= 1000) {
    try {
      if (media.type === 'video') {
        await telegramApiCall('sendVideo', {
          chat_id: CHAT_ID,
          video: media.url,
          caption: text,
          parse_mode: 'HTML'
        });
        return;
      }
      if (media.type === 'gif') {
        await telegramApiCall('sendAnimation', {
          chat_id: CHAT_ID,
          animation: media.url,
          caption: text,
          parse_mode: 'HTML'
        });
        return;
      }
      await telegramApiCall('sendPhoto', {
        chat_id: CHAT_ID,
        photo: media.url,
        caption: text,
        parse_mode: 'HTML'
      });
      return;
    } catch (mediaErr) {
      console.warn(`[tg-broadcast] Media send failed for ${ev.id}, falling back to text:`, mediaErr.message);
    }
  }

  await telegramApiCall('sendMessage', {
    chat_id: CHAT_ID,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: false
  });
}

async function fetchLatestEvents() {
  for (const url of [API_URL, FALLBACK_SNAPSHOT_URL]) {
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'SovDash-Telegram-Broadcaster/1.0' },
        signal: AbortSignal.timeout(12000)
      });
      if (!res.ok) continue;
      const json = await res.json();
      const events = Array.isArray(json?.events) ? json.events : [];
      if (events.length > 0) return events;
    } catch {}
  }
  return [];
}

async function loadState() {
  try {
    const raw = await readFile(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.sentIds) ? parsed.sentIds : [];
  } catch {
    return [];
  }
}

async function saveState(sentIds) {
  await mkdir(join(ROOT, 'state'), { recursive: true });
  const trimmed = sentIds.slice(-2000);
  await writeFile(
    STATE_FILE,
    JSON.stringify({ updatedAt: new Date().toISOString(), count: trimmed.length, sentIds: trimmed }, null, 2) + '\n',
    'utf8'
  );
}

async function main() {
  const events = await fetchLatestEvents();
  if (events.length === 0) {
    console.log('[tg-broadcast] No events returned from Sovereign Dashboard.');
    return;
  }

  const prevSent = await loadState();
  const sentSet = new Set(prevSent.map((id) => String(id).replace(/^(db-|rss-)/, '')));

  // On initial seed with empty state file, mark historical items except latest 3 so group isn't flooded with backlog
  const isFirstSeed = prevSent.length === 0;
  const sortedNewestFirst = [...events].sort(
    (a, b) => Date.parse(b.original_post_time || b.timestamp || 0) - Date.parse(a.original_post_time || a.timestamp || 0)
  );

  const unseen = sortedNewestFirst.filter((ev) => {
    const key = String(ev.id || '').replace(/^(db-|rss-)/, '');
    return key && !sentSet.has(key);
  });

  const toSend = (isFirstSeed ? unseen.slice(0, 3) : unseen.slice(0, MAX_PER_RUN)).reverse();

  console.log(`[tg-broadcast] dryRun=${DRY_RUN}, fetched=${events.length}, unseen=${unseen.length}, sending=${toSend.length}`);

  let dispatched = 0;
  for (const ev of toSend) {
    try {
      await dispatchEventToTelegram(ev);
      dispatched += 1;
      await new Promise((r) => setTimeout(r, 900));
    } catch (err) {
      console.error(`[tg-broadcast] Failed event ${ev.id}:`, err.message);
    }
  }

  if (!DRY_RUN) {
    const newIds = sortedNewestFirst.map((ev) => String(ev.id || '').replace(/^(db-|rss-)/, '')).filter(Boolean);
    const merged = Array.from(new Set([...prevSent, ...newIds]));
    await saveState(merged);
  }
  console.log(`[tg-broadcast] Done. Dispatched=${dispatched}`);
}

main().catch((err) => {
  console.error('[tg-broadcast] Fatal:', err);
  process.exit(1);
});
