let redirecting = false;

export function redirectToLogin() {
  if (redirecting) return;
  redirecting = true;
  const next = `${window.location.pathname}${window.location.search}`;
  window.location.replace(`/login?next=${encodeURIComponent(next)}&expired=1`);
}

export async function loadSession() {
  try {
    const res = await fetch('/api/auth/session', { cache: 'no-store' });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

export function applySession(session) {
  const pill = document.querySelector('[data-role-pill]');
  if (pill && session?.roleLabel) pill.textContent = session.roleLabel;
  if (session?.role !== 'owner') {
    document.querySelectorAll('[data-owner-only]').forEach((element) => {
      element.hidden = true;
    });
  }
}

export function wireLogout() {
  const button = document.querySelector('#logout-btn');
  if (!button) return;
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      await fetch('/api/auth/logout', { method: 'POST' });
    } finally {
      window.location.replace('/login');
    }
  });
}

export async function apiFetch(url, options = {}) {
  const res = await fetch(url, { cache: 'no-store', ...options });
  if (res.status === 401) {
    redirectToLogin();
    throw new Error('Your session expired. Please sign in again.');
  }
  return res;
}
