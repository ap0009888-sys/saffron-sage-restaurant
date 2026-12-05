import { apiFetch, applySession, loadSession, redirectToLogin, wireLogout } from './session.js';

const $ = (selector) => document.querySelector(selector);

const state = {
  testMode: true,
  settings: null,
  refreshing: false,
  refreshTimer: null,
};

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function toast(message, isError = false) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.toggle('error', isError);
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => {
    el.hidden = true;
  }, 3000);
}

function timeOf(timestamp) {
  return new Date(timestamp).toLocaleTimeString('en-IN', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

async function fetchSettings() {
  const res = await apiFetch('/api/settings');
  if (!res.ok) throw new Error('Could not load settings.');
  return res.json();
}

async function patchSettings(body) {
  const res = await apiFetch('/api/settings', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'Could not save settings.');
  return data;
}

function renderForm(data) {
  const settings = data.settings;
  state.settings = settings;
  state.testMode = settings.whatsappTestMode;

  $('#webhook-url').value = settings.webhookUrl;
  $('#webhook-state').textContent = settings.webhookUrl ? 'Configured' : 'Not configured';

  $('#wa-phone-id').value = settings.whatsappPhoneNumberId;
  $('#wa-token').value = '';
  $('#wa-token').placeholder = settings.hasAccessToken
    ? `Saved ${settings.accessTokenPreview} — leave blank to keep`
    : 'Paste Meta access token';
  $('#token-hint').textContent = settings.hasAccessToken
    ? 'A token is saved locally. Paste a new one only to replace it.'
    : 'No token saved yet. Test Mode works without one.';

  $('#wa-test-toggle').setAttribute('aria-checked', String(settings.whatsappTestMode));
  updateWhatsAppBadge();

  $('#upi-id').value = settings.upiId;
  $('#review-url').value = settings.googleReviewUrl;
  $('#pay-state').textContent = settings.upiId ? 'UPI ready' : 'No UPI ID';
  $('#pay-state').className = `chip ${settings.upiId ? 'paid' : 'unpaid'}`;
}

function updateWhatsAppBadge() {
  const settings = state.settings;
  const live = Boolean(settings?.hasAccessToken && settings?.whatsappPhoneNumberId);
  const badge = $('#whatsapp-state');
  badge.textContent = state.testMode ? 'Test mode' : live ? 'Live' : 'Needs credentials';
  badge.className = `chip ${state.testMode ? 'preparing' : live ? 'paid' : 'unpaid'}`;
}

function renderInbox(messages, testMode) {
  $('#inbox-count').textContent = `${messages.length} ${messages.length === 1 ? 'message' : 'messages'}`;
  $('#inbox-note').textContent = testMode
    ? 'Test Mode is on — new confirmation and Ready messages are captured here instead of calling Meta.'
    : 'Test Mode is off — messages go through the WhatsApp Cloud API. Recent attempts still appear here.';

  const inbox = $('#inbox');
  if (!messages.length) {
    inbox.innerHTML =
      '<div class="inbox-empty">No messages yet. Place an order from the QR menu with the WhatsApp opt-in ticked and it will appear here within a second.</div>';
    return;
  }

  inbox.innerHTML = messages
    .map((message) => {
      const failed = message.status === 'Failed';
      return `
        <div class="bubble-wrap">
          <p class="bubble-meta">
            To +91 ${escapeHtml(message.phone)} · Order #${message.orderNumber ?? '—'} ·
            ${timeOf(message.createdAt)}
            <span class="chip ${failed ? 'unpaid' : 'paid'}">${escapeHtml(message.mode)}</span>
          </p>
          <div class="bubble ${failed ? 'failed' : ''}">${escapeHtml(message.body)}</div>
        </div>`;
    })
    .join('');

  inbox.scrollTop = inbox.scrollHeight;
}

function renderLogs(logs) {
  $('#log-count').textContent = `${logs.length} ${logs.length === 1 ? 'entry' : 'entries'}`;
  const body = $('#automation-logs');

  if (!logs.length) {
    body.innerHTML =
      '<tr><td colspan="5" class="admin-empty">No automation runs yet. Place an order to see deliveries here.</td></tr>';
    return;
  }

  body.innerHTML = logs
    .map(
      (log) => `
        <tr>
          <td class="muted">${timeOf(log.createdAt)}</td>
          <td><span class="chip ${log.type === 'WhatsApp' ? 'upi' : 'cash'}">${escapeHtml(log.type)}</span></td>
          <td class="strong">${log.orderNumber ? `#${log.orderNumber}` : '—'}</td>
          <td><span class="chip ${log.status === 'Success' ? 'paid' : 'unpaid'}">${escapeHtml(log.status)}</span></td>
          <td class="log-detail" title="${escapeHtml(log.detail)}">${escapeHtml(log.detail)}</td>
        </tr>`,
    )
    .join('');
}

function renderActivity(data) {
  renderInbox(data.inbox, data.settings.whatsappTestMode);
  renderLogs(data.logs);
}

async function loadAll() {
  try {
    const data = await fetchSettings();
    renderForm(data);
    renderActivity(data);
  } catch (error) {
    toast(error.message, true);
  }
}

async function refreshActivity() {
  if (state.refreshing) return;
  state.refreshing = true;
  try {
    const data = await fetchSettings();
    renderActivity(data);
  } catch {
    /* retry on the next tick */
  } finally {
    state.refreshing = false;
  }
}

function scheduleRefresh() {
  clearTimeout(state.refreshTimer);
  state.refreshTimer = setTimeout(refreshActivity, 150);
}

// --- Forms ----------------------------------------------------------------
$('#webhook-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const url = $('#webhook-url').value.trim();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const data = await patchSettings({ webhookUrl: url });
    renderForm(data);
    renderActivity(data);
    toast(url ? 'Webhook saved — new orders will sync.' : 'Webhook removed.');
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
  }
});

$('#wa-test-toggle').addEventListener('click', () => {
  state.testMode = !state.testMode;
  $('#wa-test-toggle').setAttribute('aria-checked', String(state.testMode));
  updateWhatsAppBadge();
});

$('#whatsapp-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  const payload = {
    whatsappPhoneNumberId: $('#wa-phone-id').value.trim(),
    whatsappTestMode: state.testMode,
  };
  const token = $('#wa-token').value.trim();
  if (token) payload.accessToken = token;

  button.disabled = true;
  try {
    const data = await patchSettings(payload);
    renderForm(data);
    renderActivity(data);
    toast('WhatsApp settings saved.');
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
  }
});

$('#pay-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const button = event.currentTarget.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const data = await patchSettings({
      upiId: $('#upi-id').value.trim(),
      googleReviewUrl: $('#review-url').value.trim(),
    });
    renderForm(data);
    toast('Payment & review settings saved.');
  } catch (error) {
    toast(error.message, true);
  } finally {
    button.disabled = false;
  }
});

// --- Live updates ---------------------------------------------------------
function connectStream() {
  if (!('EventSource' in window)) return;
  const source = new EventSource('/api/events');
  source.addEventListener('automation', scheduleRefresh);
  source.addEventListener('whatsapp', scheduleRefresh);
}

async function init() {
  const session = await loadSession();
  if (!session) {
    redirectToLogin();
    return;
  }
  applySession(session);
  wireLogout();

  loadAll();
  connectStream();
  setInterval(() => {
    if (document.visibilityState === 'visible') refreshActivity();
  }, 8000);
}

init();
