import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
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

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function stripInlineUrls(raw = '') {
  if (!raw) return '';
  return String(raw)
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/\bwww\.[a-z0-9-]+(?:\.[a-z0-9-]+)+\S*/gi, ' ')
    .replace(
      /\b(?:reut\.rs|apne\.ws|apnews\.com|reuters\.com|bbc\.in|bbc\.co\.uk|nyti\.ms|wapo\.st|econ\.st|bit\.ly|buff\.ly|trib\.al|ow\.ly|t\.co|tinyurl\.com|fxtwitter\.com|vxtwitter\.com|bsky\.app|x\.com|twitter\.com|bellingcat\.com)\/\S*/gi,
      ' '
    )
    .replace(
      /\b(?:[a-z0-9-]+\.)+(?:com|org|net|gov|edu|io|co|uk|rs|ws|ly|in|ms|st|al|eu|de|fr|ca|au|news|media|press|info|tv)\/\S*/gi,
      ' '
    )
    .replace(/\(\s*\)/g, ' ')
    .replace(/\[\s*\]/g, ' ')
    .replace(/\s+([,.;:!?])/g, '$1')
    .replace(/[ \t\r\n]+/g, ' ')
    .replace(/\s*[—–\-|:]+\s*$/g, '')
    .trim();
}

function normalizeMediaUrl(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^https:\/\/cdn\.bsky\.app\/img\/(feed_thumbnail|feed_fullsize)\/plain\//i.test(s)) {
    let out = s.replace('/img/feed_thumbnail/plain/', '/img/feed_fullsize/plain/');
    if (!/@(jpeg|jpg|png|webp)(\?|$)/i.test(out)) {
      out = out.includes('?') ? out.replace(/\?/, '@jpeg?') : `${out}@jpeg`;
    }
    return out;
  }
  return s;
}

function isBadMediaUrl(raw = '') {
  const u = String(raw || '').trim().toLowerCase();
  if (!u.startsWith('http://') && !u.startsWith('https://')) return true;
  if (/\.svg(\?|$)/i.test(u)) return true;
  return /(profile_images|default_profile|_normal\.|_mini\.|_bigger\.|avatar|favicon|sprite|pixel|1x1|badge|logo|arxiv-logo|reuters_default|reuters-default|reuters-social|ap-logo|ap_logo|apnews-logo|default_image|default-image|default-og|default_og|og-default|share-default|fallback-image|\/brand\/|brand_|static\/browse|newsletter|wordmark|masthead|icon-\d+|apple-touch-icon|placeholder|fallback|twemoji|emoji|gravatar|author-|headshot|byline|doubleclick|googlesyndication|_ads_|\/ads\/|starter-pack|banner-ad|resize=96%2c96|resize=96,96|96x96)/i.test(
    u
  );
}

function formatTelegramMessage(ev, maxDescLen = 280) {
  const circle = severityCircle(ev.severity);
  const rawLoc = String(ev.location || 'Global').trim();
  const rawCat = String(ev.category || 'Political').trim();
  const dpRaw = String(ev.details?.domainPillar || '').trim();
  const rawPillar = (dpRaw && dpRaw.toLowerCase() !== 'none') ? dpRaw : `${rawCat} Intelligence`;
  const rawSource = cleanSourceLabel(ev.details?.socialHandle || ev.details?.source || ev.source || 'Sovereign Observatory');

  let rawTitle = stripInlineUrls(
    String(ev.title || 'Sovereign Alert')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );
  let rawSummary = stripInlineUrls(
    String(ev.details?.summary || ev.summary || ev.description || '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
  );

  // Reconstruct truncated titles from full summary when applicable
  if (rawTitle.endsWith('...') && rawSummary) {
    const prefix = rawTitle.slice(0, -3).trim().toLowerCase();
    if (prefix.length >= 25 && rawSummary.toLowerCase().startsWith(prefix)) {
      const sentenceSplit = rawSummary.match(/^(.{35,235}?[.!?])\s+(.{20,})$/);
      if (sentenceSplit) {
        rawTitle = sentenceSplit[1].trim();
        rawSummary = sentenceSplit[2].trim();
      } else {
        rawTitle = rawSummary;
        rawSummary = `${rawPillar} development monitored in ${rawLoc} (${rawSource}).`;
      }
    }
  }

  // Ensure description is always populated and distinct from the title
  const isDuplicateText =
    !rawSummary ||
    rawSummary.toLowerCase() === rawTitle.toLowerCase() ||
    (rawTitle.length > 35 && rawSummary.toLowerCase() === rawTitle.replace(/\.\.\.$/, '').toLowerCase());

  if (isDuplicateText) {
    const splitTwoSentences = rawTitle.match(/^(.{30,220}?[.!?])\s+(.{25,})$/);
    if (splitTwoSentences) {
      rawTitle = splitTwoSentences[1].trim();
      rawSummary = splitTwoSentences[2].trim();
    } else {
      rawSummary = `${rawPillar} development reported in ${rawLoc} (${rawSource}).`;
    }
  }

  const title = escapeHtml(rawTitle);
  const descCap = Math.max(80, maxDescLen);
  const clippedDesc = rawSummary.length > descCap
    ? `${rawSummary.slice(0, descCap - 3).trim()}...`
    : rawSummary;
  const desc = escapeHtml(clippedDesc);

  const loc = escapeHtml(rawLoc);
  const cat = escapeHtml(rawCat);
  const catIcon = categoryEmoji(ev.category);
  const sevText = severityLabel(ev.severity);
  const srcText = escapeHtml(rawSource);

  const exactUrl = String(ev.url || ev.details?.url || '').trim();
  const sourceLine = /^https?:\/\//i.test(exactUrl)
    ? `🔗 <a href="${escapeAttrUrl(exactUrl)}">${srcText}</a>`
    : `🔗 ${srcText}`;

  const id = String(ev.id || '').replace(/^(db-|rss-)/, '');
  const viewUrl = `https://app.sovdash.com/?event=${encodeURIComponent(id)}`;

  const parts = [
    `${circle} <b>${title}</b>`,
    '',
    desc,
    '',
    `📍 ${loc}`,
    `${catIcon} ${cat} · ${sevText}`,
    sourceLine,
    '',
    `<a href="${escapeAttrUrl(viewUrl)}">View on Sovereign Dashboard</a>`
  ];

  return parts.join('\n');
}

function collectMediaCandidates(ev) {
  const raw = [];
  if (Array.isArray(ev.media)) raw.push(...ev.media);
  if (Array.isArray(ev.details?.media)) raw.push(...ev.details.media);
  const fallbackImg = ev.imageUrl || ev.details?.imageUrl;
  if (fallbackImg) raw.push({ type: 'image', url: fallbackImg });

  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!item?.url) continue;
    // Bluesky HLS .m3u8 playlists cannot be fetched by Telegram sendVideo -> promote poster thumbnail as sendPhoto
    if (item.type === 'video' && /\.m3u8(\?|$)/i.test(item.url)) {
      const poster = normalizeMediaUrl(item.thumbnailUrl || '');
      if (poster && !isBadMediaUrl(poster) && !seen.has(poster)) {
        seen.add(poster);
        out.push({ type: 'image', url: poster });
      }
      continue;
    }
    const norm = normalizeMediaUrl(item.url);
    if (!norm || isBadMediaUrl(norm) || seen.has(norm)) continue;
    seen.add(norm);
    out.push({ type: item.type || 'image', url: norm });
  }
  return out;
}

function pickPrimaryMedia(ev) {
  const candidates = collectMediaCandidates(ev);
  return candidates.length > 0 ? candidates[0] : null;
}

async function extractFallbackHeroMediaUrl(articleUrl = '') {
  const target = String(articleUrl || '').trim();
  if (!/^https?:\/\//i.test(target)) return [];
  if (/news\.google\.com|federalregister\.gov|bsky\.app|x\.com|twitter\.com/i.test(target)) return [];
  try {
    const res = await fetch(target, {
      headers: { 'User-Agent': BROWSER_UA, Accept: 'text/html,application/xhtml+xml' },
      redirect: 'follow',
      signal: AbortSignal.timeout(5500)
    });
    if (!res.ok) return [];
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (!ct.includes('text/html') && !ct.includes('application/xhtml')) return [];
    const html = (await res.text()).slice(0, 90000);
    const urls = [];
    const pushUrl = (raw) => {
      try {
        const abs = normalizeMediaUrl(new URL(raw, res.url || target).href);
        if (abs && !isBadMediaUrl(abs) && !urls.includes(abs)) urls.push(abs);
      } catch {}
    };
    for (const rx of [
      /<meta[^>]+(?:property|name)=["'](?:og:image(?::secure_url|:url)?|twitter:image(?::src)?)["'][^>]+content=["']([^"']+)["']/gi,
      /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:og:image(?::secure_url|:url)?|twitter:image(?::src)?)["']/gi
    ]) {
      for (const m of html.matchAll(rx)) pushUrl(m[1]);
    }
    return urls.slice(0, 3).map((url) => ({ type: 'image', url }));
  } catch {
    return [];
  }
}

async function downloadAndVerifyMedia(candidate, seenHashes) {
  const url = normalizeMediaUrl(candidate?.url || '');
  if (!url || isBadMediaUrl(url)) return null;
  if (/\.m3u8(\?|$)/i.test(url)) return null;

  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'image/jpeg,image/png,image/webp,image/gif,video/mp4,*/*'
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(10000)
    });
    if (!res.ok) return null;
    const ct = (res.headers.get('content-type') || '').toLowerCase().split(';')[0].trim();
    const isVideo = ct === 'video/mp4' || candidate.type === 'video';
    const isGif = ct === 'image/gif' || candidate.type === 'gif';
    const isImage = ['image/jpeg', 'image/jpg', 'image/png', 'image/webp', 'image/gif'].includes(ct);
    if (!isImage && !isVideo) return null;

    const buf = Buffer.from(await res.arrayBuffer());
    const bytes = buf.length;
    const minBytes = isVideo ? 20000 : (ct === 'image/webp' || isGif) ? 11000 : 14000;
    if (bytes < minBytes || bytes > 15 * 1024 * 1024) {
      return null;
    }

    const md5 = createHash('md5').update(buf).digest('hex');
    if (seenHashes.has(md5)) {
      console.warn(`[tg-broadcast] Rejected duplicate publisher logo/image hash (${md5.slice(0, 8)}) for ${url}`);
      return null;
    }

    const ext = ct === 'image/png' ? 'png' : ct === 'image/webp' ? 'webp' : ct === 'image/gif' ? 'gif' : ct === 'video/mp4' ? 'mp4' : 'jpg';
    const kind = isVideo ? 'video' : isGif ? 'animation' : 'photo';
    return {
      kind,
      method: isVideo ? 'sendVideo' : isGif ? 'sendAnimation' : 'sendPhoto',
      field: isVideo ? 'video' : isGif ? 'animation' : 'photo',
      filename: `signal-media.${ext}`,
      contentType: ct || 'image/jpeg',
      buffer: buf,
      bytes,
      md5,
      sourceUrl: url
    };
  } catch {
    return null;
  }
}

async function resolveVerifiedMedia(ev, seenHashes) {
  let candidates = collectMediaCandidates(ev);
  for (const cand of candidates) {
    const verified = await downloadAndVerifyMedia(cand, seenHashes);
    if (verified) return verified;
  }
  const articleUrl = ev.details?.articleUrl || ev.url || '';
  if (articleUrl) {
    const heroCands = await extractFallbackHeroMediaUrl(articleUrl);
    for (const cand of heroCands) {
      const verified = await downloadAndVerifyMedia(cand, seenHashes);
      if (verified) return verified;
    }
  }
  return null;
}

async function telegramUploadMedia(verifiedMedia, captionHtml) {
  const form = new FormData();
  form.append('chat_id', CHAT_ID);
  form.append('caption', captionHtml);
  form.append('parse_mode', 'HTML');
  form.append(
    verifiedMedia.field,
    new Blob([verifiedMedia.buffer], { type: verifiedMedia.contentType }),
    verifiedMedia.filename
  );

  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${verifiedMedia.method}`, {
    method: 'POST',
    body: form,
    signal: AbortSignal.timeout(20000)
  });
  const json = await res.json();
  if (!res.ok || !json.ok) {
    throw new Error(`Telegram ${verifiedMedia.method} upload failed: ${json.description || res.status}`);
  }
  return json;
}

async function dispatchEventToTelegram(ev, seenHashes) {
  let text = formatTelegramMessage(ev, 280);
  if (text.replace(/<[^>]+>/g, '').length > 980) {
    text = formatTelegramMessage(ev, 140);
  }
  if (text.replace(/<[^>]+>/g, '').length > 980) {
    text = formatTelegramMessage(ev, 85);
  }

  const verifiedMedia = await resolveVerifiedMedia(ev, seenHashes);
  if (!verifiedMedia) {
    console.log(`[tg-broadcast] Skipping ${ev.id} (${ev.source}): no verified non-logo relevant media.`);
    return false;
  }

  if (DRY_RUN) {
    seenHashes.add(verifiedMedia.md5);
    console.log('--- [DRY RUN] WOULD SEND ---');
    console.log(`MEDIA UPLOAD: ${verifiedMedia.method} (${verifiedMedia.contentType}, ${verifiedMedia.bytes} bytes, md5=${verifiedMedia.md5.slice(0, 8)}) from ${verifiedMedia.sourceUrl}`);
    console.log(text);
    return true;
  }

  await telegramUploadMedia(verifiedMedia, text);
  seenHashes.add(verifiedMedia.md5);
  return true;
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

  const targetLimit = unseen.length > 0
    ? (isFirstSeed ? 3 : MAX_PER_RUN)
    : (FORCE_SEND_LATEST > 0 ? FORCE_SEND_LATEST : 0);

  const pool = unseen.length > 0
    ? unseen.slice(0, Math.max(targetLimit * 4, 24))
    : (FORCE_SEND_LATEST > 0 ? sortedNewestFirst.slice(0, Math.max(FORCE_SEND_LATEST * 4, 20)) : []);

  console.log(`[tg-broadcast] dryRun=${DRY_RUN}, fetched=${events.length}, unseen=${unseen.length}, force=${FORCE_SEND_LATEST}, target=${targetLimit}, candidatePool=${pool.length}`);

  const seenHashes = new Set();
  const attemptedKeys = [];
  const resolvedQueue = [];
  // Select newest verified media-bearing signals up to targetLimit
  for (const ev of pool) {
    if (resolvedQueue.length >= targetLimit) break;
    const key = String(ev.id || '').replace(/^(db-|rss-)/, '');
    try {
      const verifiedMedia = await resolveVerifiedMedia(ev, seenHashes);
      if (!verifiedMedia) {
        if (key) attemptedKeys.push(key);
        console.log(`[tg-broadcast] Skipping ${ev.id} (${ev.source}): no verified non-logo relevant media.`);
        continue;
      }
      seenHashes.add(verifiedMedia.md5);
      resolvedQueue.push({ ev, key, verifiedMedia });
    } catch (err) {
      console.error(`[tg-broadcast] Media check failed for ${ev.id}:`, err.message);
    }
  }

  let dispatched = 0;
  // Send chronologically (oldest -> newest) among the selected batch
  for (const { ev, key, verifiedMedia } of resolvedQueue.reverse()) {
    try {
      let text = formatTelegramMessage(ev, 280);
      if (text.replace(/<[^>]+>/g, '').length > 980) {
        text = formatTelegramMessage(ev, 140);
      }
      if (text.replace(/<[^>]+>/g, '').length > 980) {
        text = formatTelegramMessage(ev, 85);
      }

      if (DRY_RUN) {
        console.log('--- [DRY RUN] WOULD SEND ---');
        console.log(`MEDIA UPLOAD: ${verifiedMedia.method} (${verifiedMedia.contentType}, ${verifiedMedia.bytes} bytes, md5=${verifiedMedia.md5.slice(0, 8)}) from ${verifiedMedia.sourceUrl}`);
        console.log(text);
      } else {
        await telegramUploadMedia(verifiedMedia, text);
      }
      if (key) attemptedKeys.push(key);
      dispatched += 1;
      await new Promise((r) => setTimeout(r, 900));
    } catch (err) {
      console.error(`[tg-broadcast] Failed event ${ev.id}:`, err.message);
    }
  }

  if (!DRY_RUN) {
    const merged = Array.from(new Set([...prevSent, ...attemptedKeys]));
    await saveState(merged);
  }
  console.log(`[tg-broadcast] Done. Dispatched=${dispatched}`);
}

main().catch((err) => {
  console.error('[tg-broadcast] Fatal:', err);
  process.exit(1);
});
