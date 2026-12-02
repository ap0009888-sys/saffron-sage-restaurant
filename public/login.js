const $ = (selector) => document.querySelector(selector);

const params = new URLSearchParams(window.location.search);
const form = $('#login-form');
const input = $('#pin');
const button = $('#login-submit');
const errorBox = $('#login-error');

function safeNext(raw) {
  if (!raw) return '';
  try {
    const parsed = new URL(raw, window.location.origin);
    if (parsed.origin !== window.location.origin) return '';
    if (!['/kitchen', '/admin', '/settings'].includes(parsed.pathname)) return '';
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return '';
  }
}

function showError(message) {
  errorBox.textContent = message;
  errorBox.hidden = false;
}

if (params.get('expired') === '1') {
  showError('Your session expired. Sign in again to continue.');
}

input.addEventListener('input', () => {
  input.value = input.value.replace(/\D/g, '').slice(0, 8);
  errorBox.hidden = true;
});

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const pin = input.value.trim();
  if (!/^\d{4,8}$/.test(pin)) {
    showError('Enter the 4 to 8 digit PIN from your manager.');
    input.focus();
    return;
  }

  button.disabled = true;
  button.textContent = 'Checking…';
  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ pin }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Could not sign in. Try again.');

    const next = safeNext(params.get('next'));
    const ownerOnly = next.startsWith('/admin') || next.startsWith('/settings');
    const target = next && !(ownerOnly && data.role !== 'owner') ? next : data.redirect;
    window.location.replace(target);
  } catch (error) {
    showError(error.message);
    input.select();
  } finally {
    button.disabled = false;
    button.textContent = 'Sign in';
  }
});
