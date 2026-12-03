// WhatsApp Graph API calls (the SEND side — separate channel from the webhook).
//
// We read the token + phone number id from env at call time so a freshly
// pasted/rotated token is picked up without a redeploy of this module's state.
// Uses global fetch (Node 18+ / 20 on Vercel).

const templates = require('./templates');

function graphBase() {
  const version = process.env.GRAPH_API_VERSION || 'v23.0';
  const phoneId = process.env.PHONE_NUMBER_ID;
  return { version, phoneId };
}

function isConfigured() {
  return Boolean(process.env.WHATSAPP_TOKEN && process.env.PHONE_NUMBER_ID);
}

// Map Meta's error shapes to a short, agent-friendly message.
function describeGraphError(status, body) {
  const err = body && body.error;
  const code = err && err.code;
  const sub = err && err.error_subcode;
  const msg = (err && err.message) || `WhatsApp API error (HTTP ${status})`;

  // 131047 / re-engagement: outside the 24h customer service window.
  if (code === 131047 || sub === 2018278) {
    return 'Outside the 24-hour reply window — only approved templates can be sent now.';
  }
  // 190: invalid/expired access token.
  if (code === 190 || status === 401) {
    return 'WhatsApp access token is invalid or expired — update WHATSAPP_TOKEN.';
  }
  // 100: often a bad phone number id or malformed recipient.
  if (code === 100) {
    return `WhatsApp rejected the request: ${msg}`;
  }
  return msg;
}

// Quote an earlier message (a WhatsApp swipe-reply) when replyTo is a wa_message_id.
function withContext(payload, replyTo) {
  if (replyTo) payload.context = { message_id: replyTo };
  return payload;
}

// Send a free-form text message. Returns { ok, waMessageId } or { ok:false, error }.
async function sendText(toWaId, text, { replyTo } = {}) {
  if (!isConfigured()) {
    return {
      ok: false,
      error: 'Sending is not configured. Set WHATSAPP_TOKEN and PHONE_NUMBER_ID.',
    };
  }
  const { version, phoneId } = graphBase();
  const url = `https://graph.facebook.com/${version}/${phoneId}/messages`;

  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(withContext({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: toWaId,
        type: 'text',
        text: { preview_url: false, body: text },
      }, replyTo)),
    });
  } catch (e) {
    return { ok: false, error: `Network error reaching WhatsApp: ${e.message}` };
  }

  let data = null;
  try {
    data = await resp.json();
  } catch (_) {
    /* non-JSON response */
  }

  if (!resp.ok) {
    return { ok: false, error: describeGraphError(resp.status, data), raw: data };
  }
  const waMessageId =
    data && data.messages && data.messages[0] && data.messages[0].id;
  return { ok: true, waMessageId };
}

// Map an outgoing message type to the WhatsApp media category.
function mediaCategory(mime) {
  const m = (mime || '').split(';')[0].toLowerCase();
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  return 'document';
}

// Meta takes OGG only when it is named with its codec: the bare audio/ogg is
// on its list of types it does not support. Every OGG we upload is Opus.
function uploadType(mime) {
  const type = String(mime || '').trim().toLowerCase();
  if (!type) return 'application/octet-stream';
  return type === 'audio/ogg' ? 'audio/ogg; codecs=opus' : mime;
}

// Upload raw bytes to the Graph API, returning a media id we can send.
async function uploadMedia(buffer, mime, filename) {
  if (!isConfigured()) return { ok: false, error: 'Sending is not configured.' };
  const { version, phoneId } = graphBase();
  const url = `https://graph.facebook.com/${version}/${phoneId}/media`;
  try {
    const type = uploadType(mime);
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', type);
    // Node's global Blob/File via undici; filename matters for documents.
    const blob = new Blob([buffer], { type });
    form.append('file', blob, filename || 'upload');
    const resp = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}` },
      body: form,
    });
    const data = await resp.json().catch(() => null);
    if (!resp.ok) return { ok: false, error: describeGraphError(resp.status, data) };
    return { ok: true, mediaId: data && data.id };
  } catch (e) {
    return { ok: false, error: `Upload failed: ${e.message}` };
  }
}

// Send a media message by uploaded media id. `category` is image|video|audio|document.
async function sendMedia(toWaId, category, mediaId, { caption, filename, replyTo, voice } = {}) {
  if (!isConfigured()) return { ok: false, error: 'Sending is not configured.' };
  const { version, phoneId } = graphBase();
  const url = `https://graph.facebook.com/${version}/${phoneId}/messages`;
  const payload = {
    messaging_product: 'whatsapp',
    recipient_type: 'individual',
    to: toWaId,
    type: category,
    [category]: { id: mediaId },
  };
  // Captions are allowed on image/video/document (not audio).
  if (caption && category !== 'audio') payload[category].caption = caption;
  if (category === 'document' && filename) payload[category].filename = filename;
  // Without voice:true an OGG goes out as a plain audio file, which WhatsApp on
  // iPhone can't play. Meta only honours the flag for OGG/Opus.
  if (category === 'audio' && voice) payload.audio.voice = true;
  withContext(payload, replyTo);

  let resp, data;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    data = await resp.json().catch(() => null);
  } catch (e) {
    return { ok: false, error: `Network error reaching WhatsApp: ${e.message}` };
  }
  if (!resp.ok) return { ok: false, error: describeGraphError(resp.status, data) };
  const waMessageId = data && data.messages && data.messages[0] && data.messages[0].id;
  return { ok: true, waMessageId };
}

// Mark a specific inbound message as read (gives the sender blue ticks).
// Best-effort: never throws into the caller's flow.
// Send a pre-approved template message (business-initiated sends outside the
// 24-hour window can ONLY be templates — Cloud API rule). `components` follows
// the Graph API shape: [{ type: 'body', parameters: [{ type: 'text', text }] }].
async function sendTemplate(toWaId, { name, language = 'en', components = [] }) {
  if (!isConfigured()) {
    return {
      ok: false,
      error: 'Sending is not configured. Set WHATSAPP_TOKEN and PHONE_NUMBER_ID.',
    };
  }
  const { version, phoneId } = graphBase();
  const url = `https://graph.facebook.com/${version}/${phoneId}/messages`;
  language = await templates.sendLanguage(name, language);

  let resp;
  try {
    resp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: toWaId,
        type: 'template',
        template: {
          name,
          language: { code: language },
          components,
        },
      }),
    });
  } catch (e) {
    return { ok: false, error: `Network error reaching WhatsApp: ${e.message}` };
  }

  let data = null;
  try {
    data = await resp.json();
  } catch (_) {
    /* non-JSON response */
  }

  if (!resp.ok) {
    // 132001 = template does not exist / not approved yet — the expected state
    // until Meta approves the submissions; surface it in plain words.
    const code = data && data.error && data.error.code;
    if (code === 132001) {
      return { ok: false, error: `Template '${name}' is not approved (or does not exist) for this WABA yet.`, raw: data };
    }
    return { ok: false, error: describeGraphError(resp.status, data), raw: data };
  }
  const waMessageId =
    data && data.messages && data.messages[0] && data.messages[0].id;
  return { ok: true, waMessageId, language };
}

// React to one of the member's messages. An empty emoji removes the reaction.
async function sendReaction(toWaId, waMessageId, emoji) {
  if (!isConfigured()) return { ok: false, error: 'Sending is not configured.' };
  const { version, phoneId } = graphBase();
  let resp;
  let data = null;
  try {
    resp = await fetch(`https://graph.facebook.com/${version}/${phoneId}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        recipient_type: 'individual',
        to: toWaId,
        type: 'reaction',
        reaction: { message_id: waMessageId, emoji: emoji || '' },
      }),
    });
    data = await resp.json().catch(() => null);
  } catch (e) {
    return { ok: false, error: `Network error reaching WhatsApp: ${e.message}` };
  }
  if (!resp.ok) return { ok: false, error: describeGraphError(resp.status, data) };
  return { ok: true };
}

async function markRead(waMessageId, about = {}) {
  if (!isConfigured() || !waMessageId) return { ok: false };
  const { version, phoneId } = graphBase();
  const url = `https://graph.facebook.com/${version}/${phoneId}/messages`;
  try {
    const resp = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.WHATSAPP_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        status: 'read',
        message_id: waMessageId,
      }),
    });
    if (!resp.ok) {
      const body = await resp.json().catch(() => null);
      const chat = about.waId ? ` (chat ending ${String(about.waId).slice(-4)}, ${about.type || 'message'} from ${about.at || 'unknown'})` : '';
      console.warn(`mark-as-read rejected${chat}:`, describeGraphError(resp.status, body));
    }
    return { ok: resp.ok };
  } catch (e) {
    console.warn('mark-as-read error:', e.message);
    return { ok: false };
  }
}

module.exports = { sendText, sendTemplate, sendMedia, sendReaction, uploadMedia, uploadType, mediaCategory, markRead, isConfigured };
