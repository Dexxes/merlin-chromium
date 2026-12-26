'use strict';

// ─── DOM helpers ──────────────────────────────────────────────────────────────

const $ = id => document.getElementById(id);

// t, getCredentials, clearCredentials, originPatternFor, sameOrigin,
// serverBase, isAllowedServerUrl, detectBackend and CREDENTIAL_KEYS come
// from common.js; merlinEncryptCredentials/merlinDecryptCredentials from
// crypto.js.

// ─── Server URL field ─────────────────────────────────────────────────────────

// An empty URL field starts with this prefix so the user only has to type
// the host name.
const URL_PREFIX = 'https://';

// Cleans up what the user typed or pasted into the URL field:
// - a URL pasted behind the prefilled "https://" ("https://https://…") keeps
//   only the pasted scheme,
// - the bare prefix counts as empty,
// - a host name without a scheme gets "https://" in front.
function normalizeUrlInput(raw) {
  let v = raw.trim().replace(/^https?:\/\/(?=[a-z][a-z0-9+.-]*:\/\/)/i, '');
  if (/^https?:\/\/$/i.test(v)) return '';
  if (v && !/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) v = URL_PREFIX + v;
  return v;
}

// The URL as typed, normalized, trimmed and without a trailing slash.
function readServerUrl() {
  return serverBase(normalizeUrlInput($('nextcloudUrl').value));
}

// Puts the "https://" prefix into an empty URL field.
function prefillUrlField(url) {
  $('nextcloudUrl').value = url || URL_PREFIX;
}

// A pasted full URL replaces the prefilled prefix instead of being appended.
function onUrlInput(e) {
  const field = e.target;
  const fixed = field.value.replace(/^https?:\/\/(?=[a-z][a-z0-9+.-]*:\/\/)/i, '');
  if (fixed !== field.value) field.value = fixed;
}

// Focusing the field with only the prefix puts the cursor behind it.
function onUrlFocus(e) {
  const field = e.target;
  if (field.value === URL_PREFIX) {
    requestAnimationFrame(() => field.setSelectionRange(URL_PREFIX.length, URL_PREFIX.length));
  }
}

// ─── Runtime host permission for the user's server ───────────────────────────
//
// host_permissions are only optional (manifest.json) instead of a standing
// <all_urls> grant — the extension requests exactly the origin the user
// configures as their server. Without it, fetch() from the extension pages
// and the service worker is subject to CORS. This works here because the
// request is made from within a button click (user gesture).

async function ensureHostPermission(url) {
  const origin = originPatternFor(url);
  if (!origin) return false;
  // No permissions.contains() pre-check: request() resolves immediately
  // without a prompt when the permission is already granted, and every await
  // before it eats into the click's user gesture, which request() needs.
  return chrome.permissions.request({ origins: [origin] });
}

function showCloseButton() {
  const existing = $('closeTabBtn');
  if (existing) { existing.style.display = 'inline-flex'; return; }

  const btn = document.createElement('button');
  btn.id        = 'closeTabBtn';
  btn.className = 'btn btn-close-tab';
  btn.textContent = t('options_closeTab');
  btn.addEventListener('click', () => window.close());
  $('status').appendChild(btn);
}

function showStatus(message, type /* 'success' | 'error' | 'info' */, durationMs = 5000) {
  const wrap = $('status');
  const icon = $('statusIcon');
  const text = $('statusText');

  const icons = { success: '✓', error: '✕', info: '…' };

  icon.textContent = icons[type] ?? '•';
  text.textContent = message;
  wrap.className   = `status visible ${type}`;

  clearTimeout(showStatus._timer);
  if (durationMs > 0) {
    showStatus._timer = setTimeout(() => { wrap.className = 'status'; }, durationMs);
  }
}

// ─── Nextcloud Login Flow v2 ──────────────────────────────────────────────────
//
// The options page handles:
//   1. Ask the server which kind it is (detectBackend), then POST its Login Flow
//      v2 URL  →  { login, poll: { token, endpoint } }
//   2. Open the `login` URL in a new tab
//   3. Hand off polling to the service worker — it survives the toolbar popup
//      closing when the new login tab takes focus (see background.js)
//   4. React to the result written to storage by the background script
//
// The one button logs in, cancels a running login and, once logged in, logs out.

let _lfActive = false;  // UI-only guard (background tracks the real state)
let _loggedIn = false;

function updateAccountButton() {
  const button = $('loginFlowBtn');
  button.classList.toggle('btn-logout', _loggedIn && !_lfActive);
  button.querySelector('span').textContent = t(
    _lfActive ? 'options_cancelLogin'
      : _loggedIn ? 'options_logoutButtonShort'
      : 'options_loginButtonStandalone');
  // Another server means logging out first.
  $('nextcloudUrl').readOnly = _loggedIn;
  // Where app passwords are managed depends on the server, known after login.
  $('securityHint').hidden = !_loggedIn;
}

function setLoginFlowActive(active) {
  _lfActive = active;
  updateAccountButton();
}

function setLoggedIn(loggedIn) {
  _loggedIn = loggedIn;
  updateAccountButton();
}

function _lfReset() {
  setLoginFlowActive(false);
}

function cancelLoginFlow() {
  if (!_lfActive) return;
  _lfReset();
  chrome.runtime.sendMessage({ type: 'merlin:cancelLoginPoll' }).catch(() => {});
  showStatus(t('options_loginCancelled'), 'info');
}

async function startLoginFlow() {
  // Toggle: clicking the button again cancels an in-progress flow
  if (_lfActive) { cancelLoginFlow(); return; }

  let url = readServerUrl();
  if (!url) {
    showStatus(t('options_enterUrlFirst'), 'error');
    $('nextcloudUrl').focus();
    return;
  }

  // Plain http:// only for localhost (local development). The check is
  // synchronous, so it does not break the user gesture.
  if (!isAllowedServerUrl(url)) {
    showStatus(t('options_httpBlocked'), 'error');
    $('nextcloudUrl').focus();
    return;
  }

  setLoginFlowActive(true);
  showStatus(t('options_connectingShort'), 'info', 0);

  // ── Step 0: request access to this specific server only ────────────────────
  if (!(await ensureHostPermission(url))) {
    _lfReset();
    showStatus(t('options_needsPermission'), 'error');
    return;
  }

  // ── Step 1: detect the server type ──────────────────────────────────────────
  let detected;
  try {
    detected = await detectBackend(url);
  } catch (e) {
    if (!_lfActive) return;
    _lfReset();
    showStatus(t('options_cannotReach', [e.message]), 'error');
    return;
  }
  if (!_lfActive) return;
  if (!detected) {
    _lfReset();
    showStatus(t('options_noMerlinServer'), 'error');
    return;
  }
  const { backendKind } = detected;
  url = detected.url;
  prefillUrlField(url);

  // ── Step 2: initiate ────────────────────────────────────────────────────────
  // merlin-server mirrors Nextcloud's Login Flow v2 JSON exactly (see
  // merlin-server/src/Controller/LoginFlowController.php) — only the start
  // URL differs, polling and parsing stay the same.
  let loginUrl, pollToken, pollEndpoint;
  try {
    const loginFlowPath = backendKind === 'standalone' ? '/login/v2' : '/index.php/login/v2';
    const r = await fetch(`${url}${loginFlowPath}`, {
      method: 'POST',
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const d = await r.json();
    loginUrl     = d?.login;
    pollToken    = d?.poll?.token;
    pollEndpoint = d?.poll?.endpoint;
  } catch (e) {
    _lfReset();
    showStatus(t('options_cannotReach', [e.message]), 'error');
    return;
  }
  if (!_lfActive) return;

  // Validate the response: the login page must be encrypted (or localhost),
  // and the poll token may only go back to the server the user entered —
  // the poll response carries the new app password.
  if (typeof pollToken !== 'string' || !pollToken
      || !isAllowedServerUrl(loginUrl)
      || !isAllowedServerUrl(pollEndpoint) || !sameOrigin(pollEndpoint, url)) {
    _lfReset();
    showStatus(t('options_loginInvalidResponse'), 'error');
    return;
  }

  // ── Step 3: open login tab ───────────────────────────────────────────────────
  let loginTabId = null;
  try {
    const tab = await chrome.tabs.create({ url: loginUrl });
    loginTabId = tab.id;
  } catch (e) {
    _lfReset();
    showStatus(t('options_cannotOpenLogin', [e.message]), 'error');
    return;
  }
  showStatus(t('options_completeLogin'), 'info', 0);

  // ── Step 4: hand polling off to the background script ─────────────────────
  try {
    await chrome.runtime.sendMessage({
      type:         'merlin:startLoginPoll',
      pollEndpoint,
      pollToken,
      serverUrl:    url,
      loginTabId,
      backendKind,
    });
  } catch (e) {
    _lfReset();
    showStatus(t('options_cannotStartPolling', [e.message]), 'error');
  }
}

// ── Step 5: react to background result ────────────────────────────────────────
//
// Usually the toolbar popup that started the login has closed by the time the
// service worker finishes, and the worker reopens the options page only after
// writing the result. So the result is picked up in two ways: live via
// storage.onChanged while a page is open, and on load (loadSettings).

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local' || !changes._merlinLoginFlowResult) return;
  handleLoginFlowResult(changes._merlinLoginFlowResult.newValue);
});

function handleLoginFlowResult(result) {
  if (!result) return;

  // Clean up immediately so stale results don't fire on next open
  chrome.storage.local.remove('_merlinLoginFlowResult').catch(() => {});

  _lfReset();

  if (result.cancelled) {
    return;
  }

  if (result.error) {
    showStatus(result.error, 'error');
    return;
  }

  if (result.success) {
    prefillUrlField(result.serverUrl);
    showStatus(t('options_loggedInAs', [result.loginName]), 'success', 0);
    showCloseButton();
    setLoggedIn(true);
    refreshPassphraseUI();
  }
}

// ─── Logout ────────────────────────────────────────────────────────────────────
//
// Removes the stored credentials and resets the UI to "not connected". The
// URL stays in the field; only the credentials are deleted.

async function logout() {
  await clearCredentials();
  setLoggedIn(false);
  showStatus(t('options_loggedOutWelcomeStandalone'), 'info', 0);
  await refreshPassphraseUI();
}

// ─── Load saved settings ──────────────────────────────────────────────────────

async function loadSettings() {
  const { nextcloudUrl, username, appPassword } = await getCredentials();

  prefillUrlField(nextcloudUrl);
  setLoggedIn(Boolean(nextcloudUrl && username && appPassword));
  await refreshPassphraseUI();

  // Restore in-progress UI state if the background is still polling
  const { _merlinLoginFlow } = await chrome.storage.local.get('_merlinLoginFlow');
  // An expired flow (e.g. because Chrome stopped the service worker) no
  // longer counts as active; the service worker cleans it up on its next
  // alarm.
  if (_merlinLoginFlow?.active && Date.now() <= (_merlinLoginFlow.deadline ?? 0)) {
    setLoginFlowActive(true);
    showStatus(t('options_completeLogin'), 'info', 0);
    return;
  }

  // A login that finished while no options page was open
  const { _merlinLoginFlowResult } = await chrome.storage.local.get('_merlinLoginFlowResult');
  if (_merlinLoginFlowResult) {
    handleLoginFlowResult(_merlinLoginFlowResult);
    if (!_merlinLoginFlowResult.cancelled) return;
  }

  // Show welcome hint when no URL is stored yet
  if (!nextcloudUrl) {
    showStatus(t('options_welcomeStandalone'), 'info', 0);
  }
}

// ─── Encrypted sync (opt-in) ──────────────────────────────────────────────────
//
// storage.sync only ever holds `credEnc`, the AES-GCM ciphertext of the
// credentials. Its key comes from `encPassphrase`, which lives in
// storage.local only and is never synced — without it, `credEnc` is worthless
// to the sync servers. Without a passphrase, credentials stay on this device.

function setPassphraseButton(labelKey, hintKey, onClick) {
  $('passphraseBtn').querySelector('span').textContent = t(labelKey);
  $('passphraseHint').textContent = t(hintKey);
  $('passphraseBtn').onclick = onClick;
}

async function refreshPassphraseUI() {
  const { encPassphrase, nextcloudUrl, username, appPassword } =
    await chrome.storage.local.get(['encPassphrase', 'nextcloudUrl', 'username', 'appPassword']);

  let credEnc = null;
  try {
    credEnc = (await chrome.storage.sync.get('credEnc')).credEnc ?? null;
  } catch { /* storage.sync may be unavailable */ }

  const hasLocalCreds = Boolean(nextcloudUrl && username && appPassword);
  const section = $('passphraseSection');
  const input   = $('passphraseInput');
  input.value = '';
  input.placeholder = t('passphrase_placeholder');
  section.style.display = 'block';

  if (!hasLocalCreds && credEnc) {
    setPassphraseButton('passphrase_unlockButton', 'passphrase_unlockHint', unlockFromSync);
  } else if (hasLocalCreds && !encPassphrase) {
    setPassphraseButton('passphrase_enableButton', 'passphrase_enableHint', setPassphrase);
  } else if (hasLocalCreds) {
    input.placeholder = t('passphrase_setPlaceholder');
    setPassphraseButton('passphrase_changeButton', 'passphrase_activeHint', setPassphrase);
  } else {
    section.style.display = 'none';
  }
}

async function setPassphrase() {
  const passphrase = $('passphraseInput').value;
  if (!passphrase || passphrase.length < 8) {
    showStatus(t('passphrase_tooShort'), 'error');
    return;
  }
  const creds = await getCredentials();
  if (!creds.nextcloudUrl || !creds.username || !creds.appPassword) {
    showStatus(t('passphrase_loginFirst'), 'error');
    return;
  }

  try {
    const credEnc = await merlinEncryptCredentials(passphrase, creds);
    await chrome.storage.sync.set({ credEnc });
    await chrome.storage.local.set({ encPassphrase: passphrase });
    showStatus(t('passphrase_enabled'), 'success');
  } catch (e) {
    showStatus(t('passphrase_enableError', [e.message]), 'error');
    return;
  }
  await refreshPassphraseUI();
}

async function unlockFromSync() {
  const passphrase = $('passphraseInput').value;
  if (!passphrase) {
    showStatus(t('passphrase_enterPassphrase'), 'error');
    return;
  }

  let credEnc;
  try {
    credEnc = (await chrome.storage.sync.get('credEnc')).credEnc;
  } catch (e) {
    showStatus(t('passphrase_syncUnavailable', [e.message]), 'error');
    return;
  }
  if (!credEnc) {
    showStatus(t('passphrase_noSyncedLogin'), 'error');
    return;
  }

  let creds;
  try {
    creds = await merlinDecryptCredentials(passphrase, credEnc);
  } catch {
    // AES-GCM fails in a controlled way on a wrong key (auth tag mismatch).
    showStatus(t('passphrase_wrongPassphrase'), 'error');
    return;
  }

  // Only take the known fields, and only a URL this extension would accept
  // when logging in.
  const fields = Object.fromEntries(
    CREDENTIAL_KEYS.map(k => [k, creds?.[k]]).filter(([, v]) => typeof v === 'string'),
  );
  if (!fields.nextcloudUrl || !fields.username || !fields.appPassword) {
    showStatus(t('passphrase_wrongPassphrase'), 'error');
    return;
  }
  if (!isAllowedServerUrl(fields.nextcloudUrl)) {
    showStatus(t('options_httpBlocked'), 'error');
    return;
  }
  // Still within the click's user gesture: Chrome keeps it alive for a few
  // seconds, longer than the PBKDF2 key derivation above takes.
  if (!(await ensureHostPermission(fields.nextcloudUrl))) {
    showStatus(t('options_needsPermission'), 'error');
    return;
  }

  await chrome.storage.local.set({ ...fields, encPassphrase: passphrase });
  prefillUrlField(fields.nextcloudUrl);
  showStatus(t('passphrase_unlockedAs', [fields.username]), 'success');
  setLoggedIn(true);
  await refreshPassphraseUI();
}

// ─── Open the server's app password settings ─────────────────────────────────

async function openSecurityPage(e) {
  e.preventDefault();
  const { nextcloudUrl: url, backendKind } = await getCredentials();
  if (!url || !isAllowedServerUrl(url)) return;
  // merlin-server manages its API tokens under /account instead of
  // Nextcloud's security settings — useful e.g. to revoke a token.
  const path = backendKind === 'standalone' ? '/account' : '/index.php/settings/user/security';
  window.open(`${url}${path}`, '_blank', 'noopener');
}

// ─── Wire everything up ───────────────────────────────────────────────────────

document.addEventListener('DOMContentLoaded', () => {
  loadSettings();

  $('loginFlowBtn').addEventListener('click', () => (_loggedIn && !_lfActive ? logout() : startLoginFlow()));
  $('openSecurityLink').addEventListener('click', openSecurityPage);
  $('nextcloudUrl').addEventListener('input', onUrlInput);
  $('nextcloudUrl').addEventListener('focus', onUrlFocus);
  // Enter logs in. Nothing happens while logged in or during a login.
  $('nextcloudUrl').addEventListener('keydown', e => {
    if (e.key === 'Enter' && !_lfActive && !_loggedIn) startLoginFlow();
  });
});

// ─── Reminder times ───────────────────────────────────────────────────────────

// The section shows up once connected to a server that supports reminders.
async function refreshReminderSettings() {
  await syncReminders();
  const { times, supported } = await getReminderState();
  $('reminderSection').hidden = !supported;
  for (const [key, value] of Object.entries(times)) $(key).value = value;
}

async function saveReminderTime(input) {
  if (!input.value) return;
  const creds = await getCredentials();
  try {
    const response = await reminderFetch(creds, '/settings', { method: 'PUT', body: { [input.id]: input.value } });
    if (!response.ok) throw new Error();
    await loadReminderTimes(creds);
  } catch {
    showStatus(t('reminders_settingsSaveFailed'), 'error');
  }
}

document.addEventListener('DOMContentLoaded', () => {
  for (const key of Object.keys(REMINDER_TIME_DEFAULTS)) {
    $(key).addEventListener('change', event => saveReminderTime(event.target));
  }
  refreshReminderSettings();
});

// Login and logout change what the section may show.
chrome.storage.onChanged.addListener((changes) => {
  if (changes._merlinLoginFlowResult?.newValue?.success || changes.username || changes.appPassword) {
    refreshReminderSettings();
  }
});
