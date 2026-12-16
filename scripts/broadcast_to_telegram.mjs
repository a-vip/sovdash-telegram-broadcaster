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
const RAW_CHAT_ID = (process.env.TELEGRAM_CHAT_ID || '').trim();
const CHAT_ID = RAW_CHAT_ID && !RAW_CHAT_ID.startsWith('@') && !RAW_CHAT_ID.startsWith('-') && !/^\d+$/.test(RAW_CHAT_ID)
  ? `@${RAW_CHAT_ID}`
  : RAW_CHAT_ID;
const DRY_RUN = process.env.DRY_RUN === '1' || !BOT_TOKEN || !CHAT_ID;
const MAX_PER_RUN = Math.max(1, Number(process.env.MAX_PER_RUN || 8));
const FORCE_SEND_LATEST = Math.max(0, Number(process.env.FORCE_SEND_LATEST || 0));

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeAttrUrl(url = '') {
  return String(url || '')
    .trim()
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;');
}

function severityCircle(severity) {
  const s = Number(severity) || 2;
  if (s >= 5) return '🔴';
  if (s === 4) return '🟠';
  if (s === 3) return '🟡';
  if (s === 2) return '🟢';
  return '🔵';
}

function severityLabel(severity) {
  const s = Number(severity) || 2;
  if (s >= 5) return 'S5 - CRITICAL';
  if (s === 4) return 'S4 - SEVERE';
  if (s === 3) return 'S3 - SIGNIFICANT';
  if (s === 2) return 'S2 - NOTABLE';
  return 'S1 - ROUTINE';
}

function categoryEmoji(category = '') {
  const c = String(category || '').trim().toLowerCase();
  if (c === 'conflict' || c.includes('military')) return '⚔️';
  if (c === 'surveillance' || c.includes('cyber')) return '🕵️';
  if (c === 'political' || c.includes('regulat') || c.includes('policy')) return '🏛️';
  if (c === 'economic' || c.includes('compute') || c.includes('market')) return '💹';
  if (c === 'humanitarian' || c.includes('rights')) return '🤝';
  if (c === 'disaster' || c.includes('outage')) return '🚨';
  if (c.includes('legal') || c.includes('case')) return '⚖️';
  return '🌐';
}

function cleanSourceLabel(raw = '') {
  let s = String(raw || '')
    .replace(/\s*[—–-]\s*Authoritative X\s*\/\s*OSINT Wire/gi, '')
    .replace(/\(\s*Authoritative X\s*\/\s*OSINT Wire\s*\)/gi, '')
    .trim();
  // Collapse redundant handle+label wrappers like "@NOELreports (NOELREPORTS)" -> "@NOELreports"
  const handleParen = s.match(/^(@[A-Za-z0-9_]+)\s*\(([^)]+)\)$/);
  if (handleParen) {
    const hClean = handleParen[1].slice(1).toLowerCase();
    const labelClean = handleParen[2].toLowerCase().replace(/[^a-z0-9]/g, '');
    if (hClean === labelClean || labelClean.includes(hClean) || hClean.includes(labelClean)) {
      s = handleParen[1];
    } else {
      s = handleParen[1];
    }
  }
  return s || 'Sovereign Observatory';
}

function isBadMediaUrl(raw = '') {
  const u = String(raw || '').trim().toLowerCase();
  if (!u.startsWith('http://') && !u.startsWith('https://')) return true;
  if (/\.svg(\?|$)/i.test(u)) return true;
  return /(profile_images|default_profile|_normal\.|_mini\.|avatar|favicon|sprite|pixel|1x1|badge|logo_small|site-logo|brand-logo|twemoji|emoji|gravatar|doubleclick)/i.test(u);
}

function formatTelegramMessage(ev, maxDescLen = 280) {
  const circle = severityCircle(ev.severity);
  let rawTitle = String(ev.title || 'Sovereign Alert').replace(/\s+/g, ' ').trim();
  let rawSummary = String(ev.details?.summary || ev.summary || ev.description || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  // Reconstruct previously truncated OSINT/tweet headlines from summary so full titles always render
  if (rawTitle.endsWith('...') && rawSummary) {
    const prefix = rawTitle.slice(0, -3).trim().toLowerCase();
    if (prefix.length >= 25 && rawSummary.toLowerCase().startsWith(prefix)) {
      const sentenceSplit = rawSummary.match(/^(.{35,240}?[.!?])\s+(.+)$/);
      if (sentenceSplit) {
        rawTitle = sentenceSplit[1].trim();
        rawSummary = sentenceSplit[2].trim();
      } else if (rawSummary.length <= 260) {
        rawTitle = rawSummary;
        rawSummary = '';
      } else {
        rawTitle = rawSummary;
      }
    }
  }

  const title = escapeHtml(rawTitle);

  const isDuplicateText =
    !rawSummary ||
    rawSummary.toLowerCase() === rawTitle.toLowerCase() ||
    (rawTitle.length > 40 && rawSummary.toLowerCase() === rawTitle.replace(/\.\.\.$/, '').toLowerCase());

  const clippedDesc = isDuplicateText
    ? ''
    : rawSummary.length > maxDescLen
      ? `${rawSummary.slice(0, Math.max(40, maxDescLen - 3)).trim()}...`
      : rawSummary;
  const desc = clippedDesc ? escapeHtml(clippedDesc) : '';

  const loc = escapeHtml(String(ev.location || 'Global').trim());
  const cat = escapeHtml(String(ev.category || 'Political').trim());
  const catIcon = categoryEmoji(ev.category);
  const sevText = severityLabel(ev.severity);

  const rawSource = cleanSourceLabel(ev.details?.socialHandle || ev.details?.source || ev.source || 'Sovereign Observatory');
  const srcText = escapeHtml(rawSource);
  const exactUrl = String(ev.url || ev.details?.url || '').trim();
  const sourceLine = /^https?:\/\//i.test(exactUrl)
    ? `🔗 <a href="${escapeAttrUrl(exactUrl)}">${srcText}</a>`
    : `🔗 ${srcText}`;

  const id = String(ev.id || '').replace(/^(db-|rss-)/, '');
  const viewUrl = `https://app.sovdash.com/?event=${encodeURIComponent(id)}`;

  const parts = [`${circle} <b>${title}</b>`];
  if (desc) parts.push('', desc);
  parts.push('', `📍 ${loc}`, `${catIcon} ${cat} · ${sevText}`, sourceLine, '', `<a href="${escapeAttrUrl(viewUrl)}">View on Sovereign Dashboard</a>`);

  return parts.join('\n');
}

function pickPrimaryMedia(ev) {
  const candidates = [];
  if (Array.isArray(ev.media)) candidates.push(...ev.media);
  if (Array.isArray(ev.details?.media)) candidates.push(...ev.details.media);
  const fallbackImg = ev.imageUrl || ev.details?.imageUrl;
  if (fallbackImg) candidates.push({ type: 'image', url: fallbackImg });

  for (const item of candidates) {
    if (item?.url && !isBadMediaUrl(item.url)) return item;
  }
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
  let text = formatTelegramMessage(ev, 280);
  const media = pickPrimaryMedia(ev);

  if (media && text.length > 980) {
    text = formatTelegramMessage(ev, 130);
  }
  if (media && text.length > 980) {
    text = formatTelegramMessage(ev, 0);
  }

  if (DRY_RUN) {
    console.log('--- [DRY RUN] WOULD SEND ---');
    console.log('MEDIA:', media ? `${media.type}: ${media.url}` : 'none');
    console.log(text);
    return;
  }

  // Telegram captions for media top out at 1024 characters
  if (media && text.replace(/<[^>]+>/g, '').length <= 1000) {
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

async function fetchJsonEvents(url) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'SovDash-Telegram-Broadcaster/1.1' },
      signal: AbortSignal.timeout(12000)
    });
    if (!res.ok) return [];
    const json = await res.json();
    return Array.isArray(json?.events) ? json.events : [];
  } catch {
    return [];
  }
}

async function fetchLatestEvents() {
  const [apiEvents, snapshotEvents] = await Promise.all([
    fetchJsonEvents(API_URL),
    fetchJsonEvents(FALLBACK_SNAPSHOT_URL)
  ]);

  const byKey = new Map();
  // Prefer snapshot items first when freshly pushed, or merge media/clean fields across both feeds
  for (const ev of [...snapshotEvents, ...apiEvents]) {
    if (!ev) continue;
    const idKey = String(ev.id || '').replace(/^(db-|rss-)/, '');
    const urlKey = String(ev.url || '').toLowerCase().split('?')[0].replace(/\/+$/, '');
    const key = idKey || urlKey;
    if (!key) continue;

    const prev = byKey.get(key) || (urlKey && byKey.get(`u:${urlKey}`));
    if (!prev) {
      byKey.set(key, ev);
      if (urlKey) byKey.set(`u:${urlKey}`, ev);
    } else {
      const prevHasMedia = Boolean(pickPrimaryMedia(prev));
      const curHasMedia = Boolean(pickPrimaryMedia(ev));
      if (!prevHasMedia && curHasMedia) {
        prev.media = ev.media || ev.details?.media;
        prev.details = { ...(prev.details || {}), media: prev.media };
      }
      if (!prev.details?.socialHandle && ev.details?.socialHandle) {
        prev.details = { ...(prev.details || {}), socialHandle: ev.details.socialHandle };
      }
    }
  }

  return Array.from(new Set(byKey.values()));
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

  const toSend = unseen.length > 0
    ? (isFirstSeed ? unseen.slice(0, 3) : unseen.slice(0, MAX_PER_RUN)).reverse()
    : (FORCE_SEND_LATEST > 0 ? sortedNewestFirst.slice(0, FORCE_SEND_LATEST).reverse() : []);

  console.log(`[tg-broadcast] dryRun=${DRY_RUN}, fetched=${events.length}, unseen=${unseen.length}, force=${FORCE_SEND_LATEST}, sending=${toSend.length}`);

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
