const BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const CHAT_ID = process.env.TELEGRAM_CHAT_ID || '';

if (!BOT_TOKEN || !CHAT_ID) {
  console.error('Missing TELEGRAM_BOT_TOKEN or TELEGRAM_CHAT_ID environment variables.');
  process.exit(1);
}

async function lockGroup() {
  // Enforce read-only / reply-locked group permissions for non-admin members
  const res = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/setChatPermissions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: CHAT_ID,
      permissions: {
        can_send_messages: false,
        can_send_audios: false,
        can_send_documents: false,
        can_send_photos: false,
        can_send_videos: false,
        can_send_video_notes: false,
        can_send_voice_notes: false,
        can_send_polls: false,
        can_send_other_messages: false,
        can_add_web_page_previews: false,
        can_change_info: false,
        can_invite_users: false,
        can_pin_messages: false,
        can_manage_topics: false
      }
    })
  });
  const json = await res.json();
  if (!res.ok || !json.ok) {
    throw new Error(json.description || `HTTP ${res.status}`);
  }
  console.log('Telegram group successfully set to read-only / reply-locked broadcast mode.');
}

lockGroup().catch((err) => {
  console.error('Failed to lock group:', err.message);
  process.exit(1);
});
