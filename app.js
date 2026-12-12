'use strict';

// ─── VERSION ─────────────────────────────────────────────────────────────────
const APP_VERSION = '3.6.0'; // monco mode: ?projecto=<uuid> opens a monco project's boards (Supabase slice), increments
console.log('%c TaskBoards v' + APP_VERSION + ' loaded', 'background:#ffa300;color:#000;padding:2px 8px;border-radius:4px;font-weight:bold');

// ─── CONFIG & CONSTANTS ───────────────────────────────────────────────────────
const GOOGLE_CLIENT_ID  = (window.TASKBOARDS_CONFIG || {}).GOOGLE_CLIENT_ID || '';
const DRIVE_APPDATA     = 'https://www.googleapis.com/auth/drive.appdata';
const DRIVE_FILE        = 'https://www.googleapis.com/auth/drive.file';   // lets the app create the shared copy of a board
const DRIVE_SCOPE       = `${DRIVE_APPDATA} ${DRIVE_FILE} openid email profile`;
const DRIVE_FILENAME    = 'taskboards-data.json';
const DRIVE_FOLDER      = 'appDataFolder';
const DRIVE_API         = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_API  = 'https://www.googleapis.com/upload/drive/v3';

// Optional session server (see auth.js). When set, the app keeps a long-lived
// Google session through it instead of re-asking Google every hour.
const AUTH_API          = ((window.TASKBOARDS_CONFIG || {}).AUTH_API || '').replace(/\/$/, '');

// Public key the viewer page uses to download a shared board. Sharing stays off until it is set.
const DRIVE_API_KEY     = (window.TASKBOARDS_CONFIG || {}).DRIVE_API_KEY || '';

// Team boards (shared with named people through Drive). Off unless config.js turns it on.
const TEAMS_ENABLED     = !!(window.TASKBOARDS_CONFIG || {}).TEAMS_ENABLED;
const PROJECT_NUMBER    = GOOGLE_CLIENT_ID.split('-')[0];   // the Google Cloud project number is the Client ID's prefix (the Picker needs it)

const SUPABASE_URL      = (window.TASKBOARDS_CONFIG || {}).SUPABASE_URL || '';
const SUPABASE_ANON_KEY = (window.TASKBOARDS_CONFIG || {}).SUPABASE_ANON_KEY || '';

const LS_BOARDS    = 'taskboards-v1-boards';
const LS_CURRENT   = 'taskboards-v1-current';
const LS_THEME     = 'taskboards-theme';
const LS_OWNERS    = 'taskboards-owners';
const LS_DRIVE_FID = 'taskboards-drive-fileid';
const LS_DIRTY     = 'taskboards-dirty';          // unsynced local edits
const LS_BASE      = 'taskboards-drive-base';     // Drive modifiedTime our copy is based on
const LS_HINT      = 'taskboards-login-hint';     // last signed-in profile (no secrets)
const LS_SUB       = 'taskboards-user-sub';       // owner of the boards in localStorage
const LS_TEAM_STATE = 'taskboards-team-state';    // per team file: Drive version + content we last synced (device-local)
const LS_PENDING_TEAM = 'taskboards-pending-team'; // team invite waiting to be accepted after sign-in
const SS_TOKEN     = 'taskboards-token';        // this tab's access token (sessionStorage)
const TOKEN_SKEW_MS = 5 * 60 * 1000;                // renew this long before expiry

// Safe localStorage read — treats "null"/"undefined" as missing
function lsGet(key) {
  const v = localStorage.getItem(key);
  return (v === null || v === 'null' || v === 'undefined') ? null : v;
}
function lsSet(key, val) { localStorage.setItem(key, val); }
function lsDel(key)      { localStorage.removeItem(key); }

const TOUCH_DRAG_THRESHOLD = 10;   // a resting fingertip wobbles more than a mouse; less would cancel every long-press
const SAVE_DEBOUNCE   = 1800;  // ms after last change before Drive save

// ─── STATE ───────────────────────────────────────────────────────────────────
let boards         = [];       // [{id, name, cards:[]}]
let currentBoardId = null;
let tabPage        = 0;
let dynamicTabsPerPage = 4;   // computed dynamically based on available width
let archiveExpanded = false;
let doneExpanded    = false;
let selectedColumn  = 'todo';
let selectedEffort  = '';     // '' | 'low' | 'high' — the two axes of the quick-wins matrix
let selectedImpact  = '';
let deleteCardId    = null;
let selectedOwners  = new Set(); // for filtering cards by owner

// Auth state
let gAccessToken   = null;
let gScopes        = '';       // scopes Google actually granted
let gUser          = null;     // {name, email, picture}
let driveFileId    = lsGet(LS_DRIVE_FID);
let saveTimer      = null;
let tokenClient    = null;

// ─── UTILS ───────────────────────────────────────────────────────────────────
const q    = sel => document.querySelector(sel);
const uid  = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);

// ─── MONCO MODE ───────────────────────────────────────────────────────────────
// With ?projecto=<uuid> the boards live in that monco project (the `taskboards` slice in Supabase), not in
// Google Drive nor in localStorage: no Google sign-in, no Drive, no sharing or team boards. The session comes
// from the Casca (an access token in the #hash). See monco.js and nimble-suite/docs/esquema-projecto.md §3.3.
const MONCO_PROJECTO = new URLSearchParams(location.search).get('projecto');
let monco = null;      // { supa, store, id, casca, nome, soLeitura, armazem } in monco mode
const newId = prefix => (monco ? prefix : '') + uid();   // project ids carry a type prefix (inc_, crt_)
// Board-level edits (add, delete, rename, colour, reorder) are blocked for read-only project members
function boardsLocked() { if (!monco?.soLeitura) return false; requireEdit(); return true; }
const esc  = s  => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
const vis  = (sel, show) => { const e = q(sel); if (e) e.style.display = show ? '' : 'none'; };
const fmtDate   = ds => { if (!ds) return ''; const [y,m,d]=ds.split('-'); return `${d}/${m}/${y}`; };
const getDateCls = ds => {
  if (!ds) return '';
  const now = new Date(); now.setHours(0,0,0,0);
  const diff = (new Date(ds+'T00:00:00') - now) / 86400000;
  return diff < 0 ? 'overdue' : diff <= 3 ? 'soon' : '';
};

// ─── TOAST NOTIFICATIONS (nimbleUI: same message on screen → (×n); types success | error | info | loading) ───
const TOAST_DURATION = 2500;
function showToast(message, type = 'success') { NimbleUI.toast(message, { tone: type, duration: TOAST_DURATION }); }

// ─── BOARD HELPERS ────────────────────────────────────────────────────────────
function currentBoard() { return boards.find(b => b.id === currentBoardId) || boards[0]; }
function currentCards() { return currentBoard()?.cards || []; }

function defaultBoard() {
  return { id: newId('inc_'), name: 'Board 1', cards: [], createdAt: Date.now() };
}

// ─── LOCAL STORAGE ────────────────────────────────────────────────────────────
function loadFromLocal() {
  try {
    const raw = JSON.parse(localStorage.getItem(LS_BOARDS));
    if (Array.isArray(raw) && raw.length > 0) return raw;
  } catch {}
  return [defaultBoard()];
}

function saveToLocal() {
  localStorage.setItem(LS_BOARDS, JSON.stringify(boards));
  localStorage.setItem(LS_CURRENT, currentBoardId);
}

// ─── OWNER HISTORY ────────────────────────────────────────────────────────────
function loadOwners() {
  try { return JSON.parse(localStorage.getItem(LS_OWNERS)) || []; } catch { return []; }
}
function saveOwner(name) {
  if (!name?.trim()) return;
  const owners = loadOwners();
  const t = name.trim();
  if (!owners.includes(t)) {
    owners.unshift(t);
    if (owners.length > 30) owners.pop();
    localStorage.setItem(LS_OWNERS, JSON.stringify(owners));
  }
}

// Returns only owners that exist in at least one card — no localStorage fallback
function activeOwners() {
  const inUse = new Set();
  boards.forEach(b => b.cards.forEach(c => { if (c.owner?.trim()) inUse.add(c.owner.trim()); }));
  // Nuke the old saved list — cards are the source of truth
  localStorage.removeItem(LS_OWNERS);
  return [...inUse].sort((a, b) => a.localeCompare(b));
}

function refreshOwnerUI() {
  const dl     = q('#owner-datalist');
  const chips  = q('#owner-chips');
  const owners = activeOwners();

  if (dl) {
    dl.innerHTML = '';
    owners.forEach(n => { const o = document.createElement('option'); o.value = n; dl.appendChild(o); });
  }

  if (!chips) return;
  if (!owners.length) { chips.style.display = 'none'; return; }

  chips.style.display = 'flex';
  chips.innerHTML = '';
  owners.slice(0, 12).forEach(name => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'owner-chip';
    chip.textContent = name;
    chip.addEventListener('click', () => {
      q('#input-owner').value = name;
      chips.querySelectorAll('.owner-chip').forEach(c => c.classList.remove('active'));
      chip.classList.add('active');
    });
    chips.appendChild(chip);
  });
}

// ─── OWNER FILTER ────────────────────────────────────────────────────────────
const LS_FILTER_OWNERS = 'taskboards-v1-filter-owners';

function loadSelectedOwners() {
  try {
    const saved = localStorage.getItem(LS_FILTER_OWNERS);
    if (saved) {
      return new Set(JSON.parse(saved));
    }
  } catch {}
  return new Set();
}

function saveSelectedOwners() {
  localStorage.setItem(LS_FILTER_OWNERS, JSON.stringify([...selectedOwners]));
}

function toggleOwnerFilter(ownerName) {
  if (selectedOwners.has(ownerName)) {
    selectedOwners.delete(ownerName);
  } else {
    selectedOwners.add(ownerName);
  }
  saveSelectedOwners();
  renderOwnerFilterChips();
  renderBoard();
}

function clearOwnerFilter() {
  selectedOwners.clear();
  saveSelectedOwners();
  renderOwnerFilterChips();
  renderBoard();
}

function isCardVisible(card) {
  if (selectedOwners.size === 0) return true;
  if (!card.owner?.trim()) return false;
  return selectedOwners.has(card.owner.trim());
}

function renderOwnerFilterChips() {
  const container = q('#owner-filter-chips');
  const bar = q('#owner-filter-bar');
  if (!container) return;
  
  const owners = activeOwners();
  if (owners.length === 0) {
    bar?.classList.remove('has-owners');
    return;
  }
  
  bar?.classList.add('has-owners');
  container.innerHTML = '';
  
  owners.forEach(name => {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'owner-filter-chip' + (selectedOwners.has(name) ? ' active' : '');
    chip.textContent = name;
    chip.title = selectedOwners.has(name) ? 'Click to remove filter' : 'Click to filter by owner';
    chip.addEventListener('click', () => toggleOwnerFilter(name));
    container.appendChild(chip);
  });
  
  // Add clear button if any filter is active
  if (selectedOwners.size > 0) {
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'owner-filter-clear';
    clearBtn.textContent = '✕';
    clearBtn.title = 'Clear all filters';
    clearBtn.addEventListener('click', clearOwnerFilter);
    container.appendChild(clearBtn);
  }
}

// ─── GOOGLE DRIVE ────────────────────────────────────────────────────────────
// Sync model: localStorage is the working copy, Drive is the durable copy.
//  • changeSeq/savedSeq track unsynced edits; LS_DIRTY survives a closed tab.
//  • driveModified (mirrored in LS_BASE) is the Drive version our copy is based
//    on — if Drive has moved on since, we ask instead of silently overwriting.
//  • A failed or ambiguous load never leads to a save (driveReady stays false),
//    so a network blip can't replace the user's boards with an empty board.
class AuthError extends Error {}

let changeSeq     = 0;
let savedSeq      = 0;
let driveReady    = false;            // true once we know what is in Drive
let driveModified = lsGet(LS_BASE);   // Drive modifiedTime our copy is based on
let saving        = false;
let saveQueued    = false;
let retryTimer    = null;
let retryDelay    = 0;

const isDirty   = () => changeSeq !== savedSeq;
function markDirty() { changeSeq++; lsSet(LS_DIRTY, '1'); }
function setDriveModified(t) {
  driveModified = t || null;
  if (t) lsSet(LS_BASE, t); else lsDel(LS_BASE);
}

// Authenticated fetch: always uses a fresh token and retries once on a 401.
async function driveFetch(url, opts = {}, canRetry = true) {
  const token = await ensureToken();
  if (!token) throw authTransient ? new Error('Sign-in service unreachable') : new AuthError('Session expired');
  const r = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: `Bearer ${token}` } });
  if (r.status === 401) {
    if (!canRetry) throw new AuthError('Session expired');
    gTokenExpiry = 0; // Google rejected the token — force a refresh
    return driveFetch(url, opts, false);
  }
  return r;
}

// Resolves the newest {id, modifiedTime} or null when no file exists yet.
async function driveFindFile() {
  const url = `${DRIVE_API}/files?spaces=${DRIVE_FOLDER}&fields=files(id,name,modifiedTime)&q=name%3D'${DRIVE_FILENAME}'`;
  const r = await driveFetch(url);
  if (!r.ok) throw new Error(`find ${r.status}`);
  const { files } = await r.json();
  if (!files?.length) return null;
  return files.sort((a, b) => new Date(b.modifiedTime) - new Date(a.modifiedTime))[0];
}

// Resolves {data, modifiedTime}, or null when the user has no file yet.
// Throws on any failure — callers must never treat an error as "empty".
async function driveLoadData() {
  const file = await driveFindFile();
  if (!file) { driveFileId = null; lsDel(LS_DRIVE_FID); return null; }
  driveFileId = file.id;
  lsSet(LS_DRIVE_FID, file.id);
  const r = await driveFetch(`${DRIVE_API}/files/${file.id}?alt=media`);
  if (!r.ok) throw new Error(`load ${r.status}`);
  const data = await r.json();
  if (!Array.isArray(data?.boards)) throw new Error('unexpected file format');
  return { data, modifiedTime: file.modifiedTime };
}

// Replace the in-memory boards with what Drive holds.
function applyRemote({ data, modifiedTime }) {
  const before = new Map(boards.map(b => [b.id, b]));
  boards = data.boards.length ? data.boards : [defaultBoard()];
  // Team boards keep their cards in their own shared file, not in this one: carry over what we hold
  boards.forEach(b => { if (b.team) { const o = before.get(b.id); b.cards = o?.team ? o.cards : (b.cards || []); b.tomb = o?.tomb || b.tomb || {}; } });
  currentBoardId = boards.find(b => b.id === data.currentBoardId) ? data.currentBoardId : boards[0].id;
  tabPage = Math.min(tabPage, Math.floor((boards.length - 1) / dynamicTabsPerPage));
  saveToLocal();
  setDriveModified(modifiedTime);
  savedSeq = changeSeq;
  lsDel(LS_DIRTY);
  renderTabs();
  renderOwnerFilterChips();
  renderBoard();
}

function keepLocalOnConflict() {
  return confirm(
    'Your boards were changed somewhere else (another device, or unsaved edits here).\n\n' +
    'OK = keep THIS device’s version and overwrite Drive\n' +
    'Cancel = load the version from Drive'
  );
}

// One save attempt. Throws on failure; resolves quietly if Drive's version won.
async function driveWrite() {
  const seq     = changeSeq;
  // Team boards live in their own shared file: this private file only remembers which ones you belong to
  const mine    = boards.map(b => b.team ? { ...b, cards: [], tomb: undefined } : b);
  const payload = JSON.stringify({ boards: mine, currentBoardId, savedAt: Date.now() });

  let file = driveFileId ? { id: driveFileId } : await driveFindFile();
  if (file) {
    // Has Drive moved on since we last synced?
    const m = await driveFetch(`${DRIVE_API}/files/${file.id}?fields=modifiedTime`);
    if (m.status === 404) {
      file = null; driveFileId = null; lsDel(LS_DRIVE_FID); setDriveModified(null);
    } else if (!m.ok) {
      throw new Error(`check ${m.status}`);
    } else {
      const { modifiedTime } = await m.json();
      if (!driveModified || Date.parse(modifiedTime) > Date.parse(driveModified)) {
        if (!keepLocalOnConflict()) {
          const remote = await driveLoadData();
          if (remote) { applyRemote(remote); return; }
          file = null;
        }
      }
    }
  }

  let r;
  if (file) {
    r = await driveFetch(`${DRIVE_UPLOAD_API}/files/${file.id}?uploadType=media&fields=id,modifiedTime`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
      keepalive: payload.length < 60000   // lets the last save survive a closing tab
    });
    if (r.status === 404) {
      driveFileId = null; lsDel(LS_DRIVE_FID); setDriveModified(null);
      throw new Error('file moved, retrying');
    }
  } else {
    const boundary = 'taskboards_boundary_' + Date.now();
    const body = [
      `--${boundary}`,
      'Content-Type: application/json; charset=UTF-8',
      '',
      JSON.stringify({ name: DRIVE_FILENAME, parents: [DRIVE_FOLDER] }),
      `--${boundary}`,
      'Content-Type: application/json',
      '',
      payload,
      `--${boundary}--`
    ].join('\r\n');
    r = await driveFetch(`${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id,modifiedTime`, {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body
    });
  }

  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    throw new Error(`save ${r.status}: ${err?.error?.message || r.statusText}`);
  }
  const res = await r.json();
  if (!res.id) throw new Error('No file ID in response');
  driveFileId = res.id;
  lsSet(LS_DRIVE_FID, res.id);
  setDriveModified(res.modifiedTime);
  savedSeq = seq;                       // edits made mid-save stay dirty
  if (seq === changeSeq) lsDel(LS_DIRTY);
}

async function driveSaveData() {
  if (!driveReady || needsReauth) return;
  if (saving) { saveQueued = true; return; }
  if (!isDirty()) return;
  saving = true;
  clearTimeout(retryTimer);
  setSyncStatus('syncing', 'Saving…');
  try {
    await driveWrite();
    retryDelay = 0;
    setSyncStatus('synced', 'Saved to Drive ✓');
    publishShares();   // keep the public copies of shared boards current
  } catch (err) {
    console.error('Drive save error:', err.message);
    if (err instanceof AuthError) {
      setSyncStatus('error', 'Session expired');
      requestReconnect();
    } else {
      // Network/5xx: keep the edits, retry with backoff (also on `online`)
      retryDelay = Math.min((retryDelay || 2000) * 2, 60000);
      retryTimer = setTimeout(driveSaveData, retryDelay);
      setSyncStatus('error', navigator.onLine ? 'Save failed — retrying…' : 'Offline — saved on this device');
    }
  } finally {
    saving = false;
    if (saveQueued) { saveQueued = false; scheduleDriveSave(); }
  }
}

function scheduleDriveSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(driveSaveData, SAVE_DEBOUNCE);
}

function flushSave() {
  if (!driveReady || !isDirty()) return;
  clearTimeout(saveTimer);
  driveSaveData();
}

// Pull in edits made on another device (called when the tab comes back).
async function driveRefreshIfNewer() {
  if (!driveReady || saving || isDirty() || !driveFileId) return;
  try {
    const m = await driveFetch(`${DRIVE_API}/files/${driveFileId}?fields=modifiedTime`);
    if (!m.ok) return;
    const { modifiedTime } = await m.json();
    if (Date.parse(modifiedTime) <= Date.parse(driveModified || 0)) return;
    const remote = await driveLoadData();
    if (remote && !isDirty()) { applyRemote(remote); showToast('Updated from another device', 'info'); }
  } catch (e) { console.warn('refresh check failed (non-fatal):', e.message); }
}

function setSyncStatus(state, label) {
  const dot = q('#sync-dot'), lbl = q('#sync-label');
  if (dot) { dot.className = 'sync-dot ' + state; }
  if (lbl) lbl.textContent = label;
  const chip = q('#sync-chip');
  if (chip) {
    chip.hidden = false;
    chip.textContent = label;
    chip.className = 'chip ' + ({ synced: 'chip--ok', syncing: 'chip--info', error: 'chip--danger' }[state] || 'chip--muted');
  }
}

// ─── SKELETON LOADING ────────────────────────────────────────────────────────
function showSkeleton(show) {
  const skeleton = q('#skeleton-loader');
  if (skeleton) {
    skeleton.classList.toggle('skeleton--visible', show);
  }
}

function createSkeletonLoader() {
  const skeleton = document.createElement('div');
  skeleton.id = 'skeleton-loader';
  skeleton.className = 'skeleton-loader';
  skeleton.innerHTML = `
    <div class="skeleton-card"></div>
    <div class="skeleton-card skeleton-card--short"></div>
    <div class="skeleton-card"></div>
    <div class="skeleton-card skeleton-card--medium"></div>
  `;
  document.body.appendChild(skeleton);
}

// ─── AUTH GATE ───────────────────────────────────────────────────────────────
// Taskboards requires a Google sign-in before any board is shown — there is
// no local/offline-only mode. Boards only ever live in the signed-in user's
// own Drive; this app has no database of its own.
function showAuthGate() {
  NimbleUI.sortable.cancel();   // the gate covers the board: don't leave a half-finished drag under it
  endTabDrag();
  q('#auth-gate').classList.remove('hidden');
}
function hideAuthGate() { q('#auth-gate').classList.add('hidden'); }
function setGateStatus(msg) { q('#gate-status').textContent = msg || ''; }

// A returning user sees "Continue as <email>" instead of a cold sign-in.
function renderGate() {
  const label = q('#gate-login-btn .login-btn__label');
  const alt   = q('#gate-switch-btn');
  if (loginHint?.email) {
    label.textContent = `Continue as ${loginHint.email}`;
    alt?.classList.remove('hidden');
  } else {
    label.textContent = 'Continue with Google';
    alt?.classList.add('hidden');
  }
}

// The session can't be renewed silently — ask for one click. Edits stay safe in
// localStorage and are uploaded as soon as the user reconnects.
function requestReconnect() {
  needsReauth = true;
  renderGate();
  setGateStatus('Your Google session expired. Reconnect to keep syncing — your changes are safe on this device.');
  showAuthGate();
}

// ─── ANONYMOUS UNIQUE-SIGN-IN COUNTER ────────────────────────────────────────
// Records that *some* Google account signed in — never which one. The Google
// account id is hashed client-side before it ever leaves the browser, so we
// (and Supabase) only ever see an irreversible hash, never the email or name.
async function pingUniqueUser() {
  if (!SUPABASE_URL || !SUPABASE_ANON_KEY || !gUser?.sub) return;
  try {
    const bytes = new TextEncoder().encode(gUser.sub);
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    const userHash = Array.from(new Uint8Array(digest)).map(b => b.toString(16).padStart(2, '0')).join('');

    // Plain insert, not an upsert — the primary key rejects repeat sign-ins
    // (409, ignored below) so each hash is only ever recorded once.
    await fetch(`${SUPABASE_URL}/rest/v1/users_seen`, {
      method: 'POST',
      headers: {
        'apikey': SUPABASE_ANON_KEY,
        'Authorization': `Bearer ${SUPABASE_ANON_KEY}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=minimal'
      },
      body: JSON.stringify([{ user_hash: userHash }])
    });
  } catch (e) { console.warn('unique-user ping failed (non-fatal):', e); }
}

// ─── TOKEN LIFECYCLE ─────────────────────────────────────────────────────────
// Google's browser-only flow hands out 1-hour access tokens and no refresh
// token, so we manage the hour ourselves: remember when it ends, renew it
// quietly before then (and again lazily whenever it's needed, because timers
// stop while a laptop sleeps), and fall back to a one-click gate if Google
// won't renew without the user.
const loadHint = () => { try { return JSON.parse(lsGet(LS_HINT)); } catch { return null; } };
function saveHint(u) {
  loginHint = { sub: u.sub, email: u.email, name: u.name, given_name: u.given_name, picture: u.picture };
  lsSet(LS_HINT, JSON.stringify(loginHint));
}

let loginHint     = loadHint();   // who signed in last time (no secrets)
let gTokenExpiry  = 0;
let refreshTimer  = null;
let needsReauth   = false;        // true while only an interactive click can renew
let needConsent   = false;        // user un-ticked the Drive permission
let authWaiters   = [];
let authTimeout   = null;
let lastAuthError = null;
let lastSilentFailAt = 0;
let authTransient = false;        // last renewal failed for a reason that isn't "sign in again"
let refreshInFlight = null;
let offlineMode   = false;        // working from the local copy until Drive is reachable
let reconcileTimer = null;
let reconciling   = false;
let gsiWaiting    = false;

const tokenFresh = (margin = 30000) => !!gAccessToken && Date.now() < gTokenExpiry - margin;
const hasDriveScope = resp => google.accounts.oauth2.hasGrantedAllScopes(resp, DRIVE_APPDATA);

function applyToken(resp) {
  gAccessToken = resp.access_token;
  gTokenExpiry = Date.now() + (Number(resp.expires_in) || 3600) * 1000;
  needsReauth  = false;
  if (resp.scope) gScopes = resp.scope;
  try { sessionStorage.setItem(SS_TOKEN, JSON.stringify({ token: gAccessToken, exp: gTokenExpiry, scope: gScopes })); } catch {}
  scheduleTokenRefresh();
}

// Reuse this tab's token across reloads so a refresh doesn't mean a new login.
function restoreToken() {
  try {
    const t = JSON.parse(sessionStorage.getItem(SS_TOKEN));
    if (t?.token && t.exp - Date.now() > TOKEN_SKEW_MS) {
      gAccessToken = t.token;
      gTokenExpiry = t.exp;
      gScopes = t.scope || '';
      scheduleTokenRefresh();
      return true;
    }
  } catch {}
  return false;
}

function scheduleTokenRefresh() {
  clearTimeout(refreshTimer);
  refreshTimer = setTimeout(() => ensureToken(), Math.max(5000, gTokenExpiry - TOKEN_SKEW_MS - Date.now()));
}

function settleAuth(resp, errType) {
  clearTimeout(authTimeout);
  lastAuthError = errType || null;
  authWaiters.splice(0).forEach(fn => fn(resp));
}

// One Google request at a time; concurrent callers share the result.
function requestToken(prompt, hint) {
  return new Promise(resolve => {
    authWaiters.push(resolve);
    if (authWaiters.length > 1) return;
    authTimeout = setTimeout(() => settleAuth(null, 'timeout'), prompt === '' ? 20000 : 300000);
    try {
      const cfg = { prompt };
      if (hint) cfg.login_hint = hint;
      tokenClient.requestAccessToken(cfg);
    } catch (e) { settleAuth(null, 'exception'); }
  });
}

// A valid token, renewed silently when it is close to expiring; null if only
// an interactive sign-in can get one.
async function ensureToken() {
  if (tokenFresh(TOKEN_SKEW_MS)) return gAccessToken;
  const fallback = () => (tokenFresh() ? gAccessToken : null);
  authTransient = false;
  if (!navigator.onLine) { authTransient = true; return fallback(); }
  if (needsReauth) return fallback();

  if (AUTH_API) {
    // Session server: a refresh token (kept in an httpOnly cookie) renews it with no popup
    const res = await serverRefresh();
    if (res.status === 'ok') return gAccessToken;
    authTransient = res.status === 'transient';
    return fallback();
  }

  if (!tokenClient) return fallback();
  if (Date.now() - lastSilentFailAt < 60000) return fallback();   // don't spam popups
  const resp = await requestToken('', loginHint?.email);
  if (resp) return gAccessToken;
  lastSilentFailAt = Date.now();
  return fallback();
}

// New access token from the session server. 'reauth' = no/dead session (sign in
// again); 'transient' = server asleep or offline (keep going, try later).
function serverRefresh() {
  refreshInFlight ??= (async () => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 45000);   // free hosts take a while to wake up
    try {
      const r = await fetch(`${AUTH_API}/auth/refresh`, { method: 'POST', credentials: 'include', signal: ctl.signal });
      if (r.ok) { applyToken(await r.json()); return { status: 'ok' }; }
      if (r.status === 401) return { status: 'reauth' };
      return { status: 'transient' };
    } catch { return { status: 'transient' }; }
    finally { clearTimeout(timer); refreshInFlight = null; }
  })();
  return refreshInFlight;
}

function startServerLogin(switchAccount) {
  const u = new URL(`${AUTH_API}/auth/login`);
  u.searchParams.set('app', location.origin);
  if (switchAccount || !loginHint?.email) u.searchParams.set('switch', '1');
  else u.searchParams.set('hint', loginHint.email);
  setGateStatus('Redirecting to Google…');
  location.href = u.toString();
}

function serverAuthErrorMessage(code) {
  if (code === 'access_denied') return 'Sign-in was cancelled — try again.';
  if (code === 'scope') return 'Taskboards needs permission to use its private Drive folder — tick the Drive box and try again.';
  return 'Sign-in didn’t complete — please try again.';
}
const SERVER_DOWN_MSG = 'Can’t reach the sign-in service right now — check your connection and try again.';

function gateErrorMessage(type) {
  if (type === 'popup_failed_to_open') return 'Your browser blocked the sign-in window — allow pop-ups for this site and try again.';
  if (type === 'popup_closed' || type === 'access_denied') return 'Sign-in was cancelled — try again.';
  return 'Couldn’t reach Google — check your connection and try again.';
}

// ─── GOOGLE IDENTITY SERVICES ────────────────────────────────────────────────
function createTokenClient() {
  tokenClient = google.accounts.oauth2.initTokenClient({
    client_id: GOOGLE_CLIENT_ID,
    scope: DRIVE_SCOPE,
    callback: resp => {
      if (resp.error) return settleAuth(null, resp.error);
      applyToken(resp);
      settleAuth(resp);
    },
    error_callback: err => settleAuth(null, err?.type || 'error')
  });
}

// Wait for the GSI library (an ad-blocker can stop it entirely)
function waitForGsi() {
  if (gsiWaiting) return;
  gsiWaiting = true;
  const started = Date.now();
  const timer = setInterval(() => {
    if (!window.google?.accounts?.oauth2) {
      if (Date.now() - started > 15000) {
        clearInterval(timer);
        gsiWaiting = false;
        if (!offlineMode) setGateStatus('Couldn’t load Google sign-in — check your connection or content blocker, then reload.');
      }
      return;
    }
    clearInterval(timer);
    gsiWaiting = false;
    createTokenClient();
    if (offlineMode) return;   // reconcile() takes it from here
    setGateStatus('');
    trySilentSignIn();
  }, 200);
}

// The page's own <script> fails when it loads offline — fetch it again later
function ensureGsiLoaded() {
  if (window.google?.accounts?.oauth2) { if (!tokenClient) createTokenClient(); return; }
  if (!document.querySelector('script[data-gsi-retry]')) {
    const el = document.createElement('script');
    el.src = 'https://accounts.google.com/gsi/client';
    el.async = true;
    el.dataset.gsiRetry = '1';
    el.onerror = () => el.remove();
    document.head.appendChild(el);
  }
  waitForGsi();
}

// ─── OFFLINE ─────────────────────────────────────────────────────────────────
// If Drive can't be reached but this device has signed in before, keep working
// from the local copy. Edits stay flagged as unsynced; as soon as Drive is
// reachable bootData() decides who is newer — upload ours, or ask on a real conflict.
const hasOfflineProfile = () => !!(lsGet(LS_SUB) && loginHint?.email);

function enterOfflineMode() {
  const first = !offlineMode;
  offlineMode = true;
  driveReady  = false;          // nothing is written to Drive until we've compared versions
  gUser = gUser || loginHint;
  showUserPill();
  showSkeleton(false);
  renderTabs();
  renderOwnerFilterChips();
  renderBoard();
  hideAuthGate();
  setGateStatus('');
  setSyncStatus('error', navigator.onLine ? 'Drive unreachable — saved on this device' : 'Offline — saved on this device');
  if (first) showToast('Offline — your changes are kept here and sync when you’re back', 'info');
  scheduleReconcile();
}

function leaveOfflineMode() { offlineMode = false; clearTimeout(reconcileTimer); }

function scheduleReconcile(delay = 20000) {
  clearTimeout(reconcileTimer);
  reconcileTimer = setTimeout(reconcile, delay);
}

// Try to get back in sync with Drive.
async function reconcile() {
  if (!offlineMode || reconciling) return;
  if (!navigator.onLine) return scheduleReconcile();
  if (!AUTH_API && !tokenClient) { ensureGsiLoaded(); return scheduleReconcile(5000); }
  reconciling = true;
  try {
    if (!tokenFresh() && !(await ensureToken())) {
      if (authTransient) return scheduleReconcile();
      return requestReconnect();   // the session is gone — one click needed
    }
    await completeSignIn(true);
  } finally { reconciling = false; }
}

function initGSI() {
  q('#gate-login-btn').addEventListener('click', () => onGateContinue(false));
  q('#gate-switch-btn')?.addEventListener('click', () => onGateContinue(true));
  renderGate();

  if (AUTH_API) { trySilentSignIn(); return; }

  if (!GOOGLE_CLIENT_ID) {
    setGateStatus('Google sign-in isn’t configured for this deployment.');
    q('#gate-login-btn').disabled = true;
    return;
  }

  if (!navigator.onLine && hasOfflineProfile()) enterOfflineMode();   // opened with no connection
  waitForGsi();
}

// On load: pick up where the user left off without a click if Google allows.
async function trySilentSignIn() {
  if (AUTH_API) {
    const err = new URLSearchParams(location.search).get('auth_error');
    if (err) { history.replaceState(null, '', location.pathname); setGateStatus(serverAuthErrorMessage(err)); }

    // Fresh from the sign-in redirect: the server put the first token in the URL fragment,
    // so this works even where the browser blocks the session cookie (DuckDuckGo, Brave…)
    const frag = new URLSearchParams(location.hash.slice(1));
    if (frag.get('tb_token')) {
      history.replaceState(null, '', location.pathname + location.search);
      applyToken({ access_token: frag.get('tb_token'), expires_in: Number(frag.get('tb_exp')) || 3600, scope: frag.get('tb_scope') || '' });
      await completeSignIn();
      return;
    }
    if (restoreToken()) { await completeSignIn(); return; }
    const res = await serverRefresh();
    if (res.status === 'ok') await completeSignIn();
    else if (res.status === 'transient') {
      if (hasOfflineProfile()) enterOfflineMode();
      else setGateStatus(SERVER_DOWN_MSG);
    }
    return;
  }
  if (restoreToken()) { await completeSignIn(); return; }
  if (!loginHint) return;
  const resp = await requestToken('', loginHint.email);
  if (resp && hasDriveScope(resp)) await completeSignIn();
  else setGateStatus('');   // popup blocked or session gone — one click continues
}

// Token in hand: reopen the app (first sign-in) or just resume syncing (reconnect).
async function afterToken(switchAccount) {
  if (driveReady && !switchAccount) {
    hideAuthGate();
    setGateStatus('');
    if (isDirty()) driveSaveData();
    return;
  }
  await completeSignIn();
}

async function onGateContinue(switchAccount) {
  if (!AUTH_API && !tokenClient) { setGateStatus('Loading Google sign-in…'); return; }
  const btn = q('#gate-login-btn');
  btn.disabled = true;
  try {
    // Retrying after a failed Drive load: the token is still good, skip Google
    if (!switchAccount && !needsReauth && tokenFresh()) { await completeSignIn(); return; }

    if (AUTH_API) {
      if (!switchAccount) {
        // A session may still be alive (e.g. the server was only asleep) — try that first
        setGateStatus('Signing you in…');
        const res = await serverRefresh();
        if (res.status === 'ok') { needsReauth = false; await afterToken(false); return; }
        if (res.status === 'transient') { setGateStatus(SERVER_DOWN_MSG); return; }
      }
      startServerLogin(switchAccount);
      return;
    }

    setGateStatus('Opening Google sign-in…');
    const prompt = needConsent ? 'consent' : (switchAccount || !loginHint ? 'select_account' : '');
    const resp = await requestToken(prompt, switchAccount ? undefined : loginHint?.email);
    if (!resp) { setGateStatus(gateErrorMessage(lastAuthError)); return; }

    if (!hasDriveScope(resp)) {
      needConsent = true;
      setGateStatus('Taskboards needs permission to use its private Drive folder — tick the Drive box and try again.');
      return;
    }
    needConsent = false;

    await afterToken(switchAccount);
  } finally {
    btn.disabled = false;
  }
}

async function completeSignIn(quiet = false) {
  if (!quiet) setGateStatus('Loading your boards…');
  driveReady = false;
  await loadUser();
  await bootData(quiet);
}

async function loadUser() {
  gUser = null;
  try {
    const r = await fetch('https://www.googleapis.com/oauth2/v3/userinfo', { headers: { Authorization: `Bearer ${gAccessToken}` } });
    if (r.ok) gUser = await r.json();
  } catch (e) { console.warn('userinfo failed', e); }
  if (!gUser && loginHint) gUser = loginHint;   // keep going if only userinfo is down

  if (gUser?.sub) {
    // A different account must never inherit (and upload) the previous user's boards
    const prev = lsGet(LS_SUB);
    if (prev && prev !== gUser.sub) resetLocalData();
    lsSet(LS_SUB, gUser.sub);
    saveHint(gUser);
  }
  showUserPill();
}

function resetLocalData() {
  [LS_BOARDS, LS_CURRENT, LS_DRIVE_FID, LS_DIRTY, LS_BASE, LS_TEAM_STATE, LS_PENDING_TEAM].forEach(k => lsDel(k));
  driveFileId = null;
  driveModified = null;
  changeSeq = savedSeq = 0;
  lsDel(LS_PENDING_REVOKES);
  shareKeys.clear();
  lastPublished.clear();
  boards = [defaultBoard()];
  currentBoardId = boards[0].id;
}

// Decide between this device's copy and Drive's, then open the app.
async function bootData(quiet = false) {
  setSyncStatus('syncing', 'Loading from Drive…');
  if (!quiet) showSkeleton(true);
  try {
    const remote      = await driveLoadData();
    const hasRemote   = !!remote?.data.boards.length;
    const localDirty  = lsGet(LS_DIRTY) === '1';
    const base        = lsGet(LS_BASE);
    let upload = false;

    if (hasRemote && !localDirty) {
      applyRemote(remote);
      showToast(`Loaded ${remote.data.boards.length} boards`, 'success');
    } else if (hasRemote) {
      // Unsynced edits from a previous session: keep them unless Drive changed too
      const moved = !base || Date.parse(remote.modifiedTime) > Date.parse(base);
      if (moved && !keepLocalOnConflict()) applyRemote(remote);
      else { setDriveModified(remote.modifiedTime); upload = true; }
    } else {
      setDriveModified(remote?.modifiedTime);
      upload = true;
      showToast('Ready to save to Drive', 'info');
    }

    driveReady = true;
    const wasOffline = offlineMode;
    leaveOfflineMode();
    showSkeleton(false);
    renderTabs();
    renderOwnerFilterChips();
    renderBoard();
    hideAuthGate();
    setGateStatus('');
    pingUniqueUser(); // fire-and-forget anonymous sign-in counter

    if (upload) {
      markDirty();
      await driveSaveData();
      if (wasOffline && !isDirty()) showToast('Back online — your changes are synced', 'success');
    }
    else setSyncStatus('synced', 'Loaded from Drive ✓');
    publishShares();
    teamAfterBoot();
  } catch (err) {
    console.error('bootData error:', err.message);
    showSkeleton(false);
    setSyncStatus('error', 'Load failed');
    if (err instanceof AuthError) { requestReconnect(); return; }
    // Couldn't reach Drive: a returning user keeps working from the local copy
    if (hasOfflineProfile()) { enterOfflineMode(); return; }
    // Never save over Drive after a failed load — just offer a retry
    renderGate();
    showAuthGate();
    setGateStatus('Couldn’t load your boards from Drive — check your connection and try again.');
  }
}

function showUserPill() {
  if (!gUser) return;
  const pill = q('#user-pill');
  pill.classList.remove('hidden');
  q('#user-avatar').src = gUser.picture || '';
  q('#user-name').textContent = gUser.given_name || gUser.name || 'User';
  q('#user-email-menu').textContent = gUser.email || '';
}

// The account menu is a nimble menu: #user-pill-btn[data-menu-toggle] opens #user-menu (arrows, Esc, outside click and item select close it).
q('#user-pill-btn').addEventListener('click', () => {
  q('#install-menu-btn').hidden = q('#install-btn').style.display === 'none';   // only offer install when the browser can
});

async function handleLogout() {
  if (monco) { location.href = moncoUrlCasca(); return; }   // the session belongs to the Casca
  // Don't drop edits that haven't reached Drive without saying so
  clearTimeout(saveTimer);
  const unsynced = () => isDirty() || lsGet(LS_DIRTY) === '1';
  if ((driveReady || offlineMode) && unsynced()) {
    await driveSaveData();
    if (unsynced() && !confirm('Some changes haven’t reached Drive yet and will be lost if you sign out. Sign out anyway?')) return;
  }

  if (AUTH_API) {
    // Revokes the refresh token at Google and clears the session cookie
    try { await fetch(`${AUTH_API}/auth/logout`, { method: 'POST', credentials: 'include' }); } catch {}
  } else if (gAccessToken && window.google?.accounts?.oauth2) {
    google.accounts.oauth2.revoke(gAccessToken, () => {});
  }
  clearTimeout(refreshTimer);
  clearTimeout(retryTimer);
  clearTimeout(shareRetryTimer); shareRetryDelay = 0;   // nobody is signed in to publish shares any more
  try { sessionStorage.removeItem(SS_TOKEN); } catch {}
  gAccessToken = null;
  gTokenExpiry = 0;
  gUser = null;
  loginHint = null;
  driveReady = false;
  leaveOfflineMode();
  needsReauth = false;
  lsDel(LS_HINT);
  lsDel(LS_SUB);

  // Clear boards from local storage so next user starts clean
  resetLocalData();
  archiveExpanded = false;
  doneExpanded = false;
  q('#archive-bar').classList.remove('expanded');
  q('#done-bar').classList.remove('expanded');
  tabPage = 0;

  q('#user-pill').classList.add('hidden');
  setSyncStatus('', 'Offline');
  renderGate();
  showAuthGate();

  // Back to the landing page — signing out means leaving the app, not just
  // re-showing the gate on top of it.
  location.href = './index.html';
}

q('#logout-btn')?.addEventListener('click', handleLogout);

// ─── BACKUP: EXPORT / IMPORT ─────────────────────────────────────────────────
// A plain .json copy of all boards — a safety net outside Drive and the browser.

function exportBackup() {
  const data = { app: 'taskboards', version: 1, exportedAt: new Date().toISOString(), boards, currentBoardId };
  downloadText(JSON.stringify(data, null, 2), `taskboards-backup-${new Date().toISOString().slice(0, 10)}.json`, 'application/json');
  showToast('Backup downloaded', 'success');
}

// Keep only fields we know, so a hand-edited or foreign file can't inject odd data.
function cleanBoards(raw) {
  if (!Array.isArray(raw) || !raw.length) throw new Error('no boards');
  const boardIds = new Set();
  return raw.map((b, i) => {
    if (!b || typeof b !== 'object' || !Array.isArray(b.cards)) throw new Error('bad board');
    const id = typeof b.id === 'string' && b.id && !boardIds.has(b.id) ? b.id : uid();
    boardIds.add(id);
    const cards = TBShare.cleanCards(b.cards, uid);
    const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim() : `Board ${i + 1}`;
    const board = { id, name, cards, createdAt: Number(b.createdAt) || Date.now() };
    if (HEX_COLOR.test(b.color)) board.color = b.color;
    return TBMonco.camposBoard(b, board);   // tipo, feature, objectivo, inicio, fim (monco links)
  });
}

async function importBackup(file) {
  let imported, parsed;
  try {
    if (file.size > 20e6) throw new Error('file too large');
    parsed = JSON.parse(await file.text());
    imported = cleanBoards(parsed?.boards ?? parsed);   // also accepts the raw Drive file
  } catch (e) {
    console.warn('import failed:', e.message);
    showToast('That file isn’t a valid Taskboards backup', 'error');
    return;
  }
  const nCards = imported.reduce((n, b) => n + b.cards.length, 0);
  // Public links belong to the boards they were made for: keep them for boards that are
  // still in the file, and take the rest offline rather than leave them orphaned.
  const current = new Map(boards.map(b => [b.id, b]));
  imported.forEach(b => { const o = current.get(b.id); if (o?.share) b.share = o.share; if (o?.team) { b.team = o.team; b.cards = o.cards; b.tomb = o.tomb; } });
  const kept = new Set(imported.filter(b => b.share).map(b => b.share.fileId));
  const orphaned = boards.filter(b => b.share?.fileId && !kept.has(b.share.fileId));
  const teamKept = new Set(imported.filter(b => b.team).map(b => b.team.fileId));
  const teamGone = boards.filter(b => b.team && !teamKept.has(b.team.fileId));
  if (!confirm(
    `Replace ALL your current boards with the ${imported.length} board(s) and ${nCards} card(s) in "${file.name}"?\n\n` +
    (orphaned.length ? `${orphaned.length} shared board(s) will stop being shared.\n\n` : '') +
    (teamGone.length ? `${teamGone.length} team board(s) will be removed from your account${teamGone.some(b => b.team.role === 'owner') ? ' (the ones you own are deleted for everyone)' : ''}.\n\n` : '') +
    'Tip: export a backup of your current boards first — this can’t be undone.'
  )) return;
  orphaned.forEach(b => queueRevoke(b.share.fileId));
  teamGone.forEach(b => { if (b.team.role === 'owner') queueRevoke(b.team.fileId); teamStateDel(b.team.fileId); });

  boards = imported;
  currentBoardId = imported.find(b => b.id === parsed?.currentBoardId)?.id || imported[0].id;
  tabPage = 0;
  onDataChanged();   // saved locally now, synced to Drive as usual
  renderTabs();
  renderOwnerFilterChips();
  renderBoard();
  showToast(`Imported ${imported.length} board(s)`, 'success');
}

q('#export-btn')?.addEventListener('click', exportBackup);
q('#import-btn')?.addEventListener('click', () => q('#import-file').click());
q('#import-file')?.addEventListener('change', e => {
  const file = e.target.files[0];
  e.target.value = '';   // allow re-importing the same file
  if (file) importBackup(file);
});

// ─── REPORT: MARKDOWN SNAPSHOT ───────────────────────────────────────────────
// A readable snapshot of the current board, cards grouped by status — to keep a
// record of the week's work before clearing Done. Saved to "taskboards_reports"
// in the root of the user's Drive, or downloaded when Drive can't take it.
const REPORT_FOLDER   = 'taskboards_reports';
const LS_REPORT_FID   = 'taskboards-report-folder';
const REPORT_SECTIONS = [['done', 'Done'], ['inprogress', 'In progress'], ['todo', 'To do'], ['archive', 'Archive']];

const pad2 = n => String(n).padStart(2, '0');
const mdText = s => String(s || '').replace(/\s+/g, ' ').replace(/([\\`*_[\]<>#|])/g, '\\$1').trim();

function reportFilename(board, d, ext = 'md') {
  const name = board.name.normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'board';
  const date = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const time = `${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
  return `taskboards_${name}_${date}_${time}.${ext}`;
}

function buildReport(board, d) {
  const sorted = status => board.cards.filter(c => c.status === status)
    .sort((a, b) => (a.sortOrder ?? a.createdAt) - (b.sortOrder ?? b.createdAt));
  const stamp = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  const lines = [
    `# ${mdText(board.name)}`, '',
    `Taskboards snapshot · ${stamp}`, '',
    REPORT_SECTIONS.map(([s, label]) => `${label}: ${sorted(s).length}`).join(' · '), ''
  ];
  for (const [status, label] of REPORT_SECTIONS) {
    const cards = sorted(status);
    lines.push(`## ${label} (${cards.length})`, '');
    if (!cards.length) { lines.push('_No cards_', ''); continue; }
    for (const c of cards) {
      const meta = [c.owner && `@${mdText(c.owner)}`, c.dueDate && `due ${c.dueDate}`].filter(Boolean).join(' · ');
      lines.push(`- [${status === 'done' ? 'x' : ' '}] ${mdText(c.title)}${meta ? ` — ${meta}` : ''}`);
      if (c.note) c.note.split('\n').forEach(l => lines.push(`  > ${l}`));
    }
    lines.push('');
  }
  return lines.join('\n');
}

function downloadText(text, filename, type) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// The app only sees Drive folders it created itself (drive.file), so it keeps its own.
async function reportFolderId() {
  const cached = lsGet(LS_REPORT_FID);
  if (cached) {
    const r = await driveFetch(`${DRIVE_API}/files/${cached}?fields=id,trashed`);
    if (r.ok && !(await r.json()).trashed) return cached;
    lsDel(LS_REPORT_FID);
  }
  const query = encodeURIComponent(`name='${REPORT_FOLDER}' and mimeType='application/vnd.google-apps.folder' and 'root' in parents and trashed=false`);
  const found = await driveFetch(`${DRIVE_API}/files?q=${query}&fields=files(id)&spaces=drive`);
  if (!found.ok) throw new Error(`folder lookup ${found.status}`);
  let id = (await found.json()).files?.[0]?.id;
  if (!id) {
    const r = await driveFetch(`${DRIVE_API}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: REPORT_FOLDER, mimeType: 'application/vnd.google-apps.folder', parents: ['root'] })
    });
    if (!r.ok) throw new Error(`folder create ${r.status}`);
    id = (await r.json()).id;
  }
  lsSet(LS_REPORT_FID, id);
  return id;
}

async function driveSaveReport(text, filename, mime = 'text/markdown') {
  const parent = await reportFolderId();
  const boundary = 'tb' + Math.random().toString(36).slice(2);
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
    JSON.stringify({ name: filename, mimeType: mime, parents: [parent] }) +
    `\r\n--${boundary}\r\nContent-Type: ${mime}\r\n\r\n${text}\r\n--${boundary}--`;
  const r = await driveFetch(`${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body
  });
  if (!r.ok) throw new Error(`report upload ${r.status}`);
}

let reportBusy = false;
async function exportReport(format = 'md') {
  const board = currentBoard();
  if (!board || reportBusy) return;
  const pdf = format === 'pdf';
  const d = new Date();
  const text = pdf ? buildReportPdf(board, d) : buildReport(board, d);   // the PDF is pure ASCII, so it travels as text
  const filename = reportFilename(board, d, pdf ? 'pdf' : 'md');
  const mime = pdf ? 'application/pdf' : 'text/markdown';
  if (driveReady && navigator.onLine && hasShareScope()) {
    reportBusy = true;
    try {
      await driveSaveReport(text, filename, mime);
      showToast(`Report saved to Drive › ${REPORT_FOLDER}`, 'success');
      return;
    } catch (e) {
      console.warn('report to Drive failed:', e.message);
    } finally { reportBusy = false; }
  }
  downloadText(text, filename, mime);
  showToast('Report downloaded — couldn’t save it to Drive', 'info');
}

q('#report-btn')?.addEventListener('click', () => exportReport('md'));
q('#report-pdf-btn')?.addEventListener('click', () => exportReport('pdf'));

// ─── REPORT: PDF ─────────────────────────────────────────────────────────────
// The same snapshot as a designed A4 document, written straight to a PDF file by code:
// no print dialog, no third-party library, nothing leaves the device. It uses the PDF
// standard fonts (Helvetica) with Windows-1252 text, so Latin accents and the usual
// punctuation come through; any other character (emoji, CJK…) is shown as "?".
const REPORT_COLORS = { done: '#16a34a', inprogress: '#d97706', todo: '#2563eb', archive: '#6b7280' };

// Helvetica / Helvetica-Bold advance widths (1/1000 em) for ASCII 32…126
const PDF_WIDTHS = {
  r: '278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 1015 667 667 722 722 667 611 778 722 278 500 667 556 833 722 778 667 778 722 667 611 722 667 944 667 667 611 278 278 278 469 556 333 556 556 500 556 556 278 556 556 222 222 500 222 833 556 556 556 556 333 500 278 556 500 722 500 500 500 334 260 334 584'.split(' ').map(Number),
  b: '278 333 474 556 556 889 722 238 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 333 333 584 584 584 611 975 722 722 722 722 667 611 778 722 278 556 722 611 833 722 778 667 778 722 667 611 722 667 944 667 667 611 333 278 333 584 556 333 556 611 556 611 556 333 611 611 278 278 556 278 889 611 611 611 611 389 556 333 611 556 778 556 556 500 389 280 389 584'.split(' ').map(Number)
};
const PDF_EXTRA_WIDTHS = { '—': 1000, '–': 556, '•': 350, '…': 1000, '‘': 222, '’': 222, '“': 333, '”': 333, '€': 556, '«': 556, '»': 556,
  'º': 365, 'ª': 370, '°': 400, '×': 584, '÷': 584, 'ß': 611, 'æ': 889, 'Æ': 1000, 'œ': 944, 'Œ': 1000, 'ø': 611, 'Ø': 778, '©': 737, '®': 737, '™': 1000, '¿': 611, '¡': 333, '·': 278, ' ': 278 };
// Windows-1252 bytes 0x80–0x9F
const WIN1252_HIGH = { '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84, '…': 0x85, '†': 0x86, '‡': 0x87, 'ˆ': 0x88, '‰': 0x89, 'Š': 0x8A, '‹': 0x8B,
  'Œ': 0x8C, 'Ž': 0x8E, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '˜': 0x98, '™': 0x99, 'š': 0x9A, '›': 0x9B, 'œ': 0x9C, 'ž': 0x9E, 'Ÿ': 0x9F };

// Keeps only what Windows-1252 can show; everything else becomes "?"
function pdfClean(s) {
  let out = '';
  for (const ch of String(s ?? '').normalize('NFC').replace(/[  -​  　\t]/g, ' ')) {
    const c = ch.codePointAt(0);
    if (c === 10) out += '\n';
    else if (c < 32 || c === 127) out += ' ';
    else if (c < 127 || (c >= 0xA0 && c <= 0xFF) || WIN1252_HIGH[ch]) out += ch;
    else out += '?';
  }
  return out;
}
const pdfByte = ch => WIN1252_HIGH[ch] ?? ch.charCodeAt(0);
const pdfEsc = s => Array.from(s, ch => {
  const b = pdfByte(ch);
  if (b === 40 || b === 41 || b === 92) return '\\' + String.fromCharCode(b);
  return b < 32 || b > 126 ? '\\' + b.toString(8).padStart(3, '0') : ch;
}).join('');

function pdfCharWidth(ch, bold) {
  const c = ch.charCodeAt(0);
  if (c >= 32 && c <= 126) return PDF_WIDTHS[bold ? 'b' : 'r'][c - 32];
  if (PDF_EXTRA_WIDTHS[ch]) return PDF_EXTRA_WIDTHS[ch];
  const base = ch.normalize('NFD')[0];              // é → e, Ç → C …
  const bc = base.charCodeAt(0);
  return bc >= 32 && bc <= 126 ? PDF_WIDTHS[bold ? 'b' : 'r'][bc - 32] : 556;
}
const pdfTextWidth = (s, size, bold) => Array.from(s).reduce((w, ch) => w + pdfCharWidth(ch, bold), 0) * size / 1000;

// Greedy word wrap to `maxW` points; honours newlines, breaks over-long words, caps at `maxLines`
function pdfWrap(text, size, bold, maxW, maxLines = Infinity) {
  const lines = [];
  for (const para of pdfClean(text).split('\n')) {
    let line = '';
    for (const word of para.split(' ').filter(Boolean)) {
      const trial = line ? `${line} ${word}` : word;
      if (pdfTextWidth(trial, size, bold) <= maxW) { line = trial; continue; }
      if (line) { lines.push(line); line = ''; }
      let rest = word;
      while (pdfTextWidth(rest, size, bold) > maxW) {
        let n = 1;
        while (n < rest.length && pdfTextWidth(rest.slice(0, n + 1), size, bold) <= maxW) n++;
        lines.push(rest.slice(0, n));
        rest = rest.slice(n);
      }
      line = rest;
    }
    lines.push(line);
  }
  while (lines.length > 1 && !lines[lines.length - 1]) lines.pop();
  if (lines.length > maxLines) {
    lines.length = maxLines;
    lines[maxLines - 1] = lines[maxLines - 1].replace(/.{0,2}$/, '') + '...';
  }
  return lines;
}

function buildReportPdf(board, d) {
  const PW = 595.28, PH = 841.89, M = 42, TOP = 46, LIMIT = PH - 58;
  const CW = PW - 2 * M;
  const GRAY = '#6b7280', LINE = '#e5e7eb';
  const pages = [];
  let ops = null, y = TOP;

  const n = v => String(Math.round(v * 100) / 100);
  const rgb = hex => [1, 3, 5].map(i => (parseInt(hex.slice(i, i + 2), 16) / 255).toFixed(3)).join(' ');
  const newPage = () => { ops = []; pages.push(ops); y = TOP; };
  const fy = v => PH - v;                                  // top-down → PDF coordinates

  function path(x, top, w, h, r) {
    const b = fy(top + h);
    if (!r) return `${n(x)} ${n(b)} ${n(w)} ${n(h)} re`;
    r = Math.min(r, w / 2, h / 2);
    const k = r * 0.5523, R = x + w, T = b + h;
    return [`${n(x + r)} ${n(b)} m`, `${n(R - r)} ${n(b)} l`, `${n(R - r + k)} ${n(b)} ${n(R)} ${n(b + r - k)} ${n(R)} ${n(b + r)} c`,
      `${n(R)} ${n(T - r)} l`, `${n(R)} ${n(T - r + k)} ${n(R - r + k)} ${n(T)} ${n(R - r)} ${n(T)} c`,
      `${n(x + r)} ${n(T)} l`, `${n(x + r - k)} ${n(T)} ${n(x)} ${n(T - r + k)} ${n(x)} ${n(T - r)} c`,
      `${n(x)} ${n(b + r)} l`, `${n(x)} ${n(b + r - k)} ${n(x + r - k)} ${n(b)} ${n(x + r)} ${n(b)} c h`].join(' ');
  }
  function box(x, top, w, h, { fill, stroke, lw = 0.75, r = 0 } = {}) {
    ops.push(`${fill ? rgb(fill) + ' rg ' : ''}${stroke ? rgb(stroke) + ' RG ' + n(lw) + ' w ' : ''}${path(x, top, w, h, r)} ${fill && stroke ? 'B' : fill ? 'f' : 'S'}`);
  }
  function rule(x1, top, x2, color, lw) { ops.push(`${rgb(color)} RG ${n(lw)} w ${n(x1)} ${n(fy(top))} m ${n(x2)} ${n(fy(top))} l S`); }
  // `mid` = vertical centre of the text line
  function text(str, x, mid, size, { bold = false, italic = false, color = '#111827' } = {}) {
    const font = italic ? 'F3' : bold ? 'F2' : 'F1';
    ops.push(`BT ${rgb(color)} rg /${font} ${n(size)} Tf ${n(x)} ${n(fy(mid + size * 0.35))} Td (${pdfEsc(str)}) Tj ET`);
  }
  function star(cx, cy, R, color) {
    const pts = Array.from({ length: 10 }, (_, i) => {
      const a = -Math.PI / 2 + i * Math.PI / 5, rad = i % 2 ? R * 0.42 : R;
      return `${n(cx + rad * Math.cos(a))} ${n(fy(cy + rad * Math.sin(a)))}`;
    });
    ops.push(`${rgb(color)} rg ${pts[0]} m ${pts.slice(1).map(p => p + ' l').join(' ')} h f`);
  }
  const ensure = h => { if (y + h > LIMIT) newPage(); };

  // ── data ──
  const sorted = status => board.cards.filter(c => c.status === status)
    .sort((a, b) => (a.sortOrder ?? a.createdAt) - (b.sortOrder ?? b.createdAt));
  const today = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  const niceDate = iso => pdfClean(new Date(`${iso}T00:00:00`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }));
  const when = pdfClean(d.toLocaleString(undefined, { dateStyle: 'long', timeStyle: 'short' }));
  const counts = Object.fromEntries(REPORT_SECTIONS.map(([s]) => [s, sorted(s).length]));
  const active = counts.todo + counts.inprogress + counts.done;
  const pct = active ? Math.round(counts.done / active * 100) : 0;
  const accent = boardColor(board);

  newPage();

  // ── header ──
  const titleLines = pdfWrap(board.name, 22, true, CW - 18, 3);
  const headH = 12 + titleLines.length * 27 + 16;
  box(M, y, 5, headH, { fill: accent });
  text('TASKBOARDS SNAPSHOT', M + 16, y + 6, 8, { bold: true, color: GRAY });
  titleLines.forEach((l, i) => text(l, M + 16, y + 12 + i * 27 + 14, 22, { bold: true }));
  text(when, M + 16, y + 12 + titleLines.length * 27 + 8, 9, { color: GRAY });
  y += headH + 16;

  // ── stat tiles ──
  const gap = 8, tw = (CW - 3 * gap) / 4;
  REPORT_SECTIONS.forEach(([s, label], i) => {
    const x = M + i * (tw + gap);
    box(x, y, tw, 48, { fill: '#ffffff', stroke: LINE, r: 4 });
    box(x + 4, y, tw - 8, 3, { fill: REPORT_COLORS[s] });
    text(String(counts[s]), x + 10, y + 22, 19, { bold: true, color: REPORT_COLORS[s] });
    text(label.toUpperCase(), x + 10, y + 39, 7.5, { bold: true, color: GRAY });
  });
  y += 48 + 14;

  // ── progress ──
  const label = pdfClean(`${pct}% done · ${counts.done} of ${active} cards`);
  const barW = CW - pdfTextWidth(label, 8.5, false) - 12;
  box(M, y, barW, 6, { fill: LINE, r: 3 });
  if (pct) box(M, y, Math.max(6, barW * pct / 100), 6, { fill: REPORT_COLORS.done, r: 3 });
  text(label, M + barW + 12, y + 3, 8.5, { color: GRAY });
  y += 6 + 22;

  // ── cards ──
  const PAD = 8, TITLE_LH = 13, NOTE_LH = 11.5, PILL_H = 13, PILL_GAP = 5;
  function layoutCard(c, status) {
    const innerW = CW - 3 - PAD * 2;
    const title = pdfWrap(c.title || 'Untitled', 10.5, true, innerW, 6);
    const pills = [];
    if (c.owner) pills.push({ label: pdfClean(c.owner), kind: 'plain' });
    if (c.dueDate) {
      const late = c.dueDate < today && status !== 'done' && status !== 'archive';
      pills.push({ label: `${late ? 'Overdue · ' : 'Due '}${niceDate(c.dueDate)}`, kind: late ? 'late' : 'plain' });
    }
    if (c.effort === 'low' && c.impact === 'high') pills.push({ label: 'Quick win', kind: 'win' });
    else {
      if (c.impact) pills.push({ label: `Impact: ${pdfClean(c.impact)}`, kind: 'plain' });
      if (c.effort) pills.push({ label: `Effort: ${pdfClean(c.effort)}`, kind: 'plain' });
    }
    pills.forEach(p => { p.w = pdfTextWidth(p.label, 8, false) + 12 + (p.kind === 'win' ? 11 : 0); p.w = Math.min(p.w, innerW); });
    const rows = [];
    for (const p of pills) {
      const row = rows[rows.length - 1];
      if (row && row.w + PILL_GAP + p.w <= innerW) { row.items.push(p); row.w += PILL_GAP + p.w; }
      else rows.push({ items: [p], w: p.w });
    }
    const note = c.note ? pdfWrap(c.note, 9, false, innerW - 8, 45) : [];
    const h = PAD + title.length * TITLE_LH + (rows.length ? 4 + rows.length * PILL_H + (rows.length - 1) * 3 : 0)
            + (note.length ? 5 + note.length * NOTE_LH : 0) + PAD - 1;
    return { title, rows, note, h };
  }

  function drawCard(c, status, L) {
    const color = REPORT_COLORS[status], x = M, ix = M + 3 + PAD, innerW = CW - 3 - PAD * 2;
    box(x, y, CW, L.h, { fill: '#ffffff', stroke: LINE });
    box(x, y, 3, L.h, { fill: color });
    let cy = y + PAD;
    const muted = status === 'done';
    L.title.forEach((line, i) => {
      const mid = cy + i * TITLE_LH + TITLE_LH / 2;
      text(line, ix, mid, 10.5, { bold: true, color: muted ? GRAY : '#111827' });
      if (muted) rule(ix, mid - 1, ix + pdfTextWidth(line, 10.5, true), '#9ca3af', 0.7);
    });
    cy += L.title.length * TITLE_LH;
    if (L.rows.length) {
      cy += 4;
      for (const row of L.rows) {
        let px = ix;
        for (const p of row.items) {
          const st = { plain: ['#f9fafb', '#d1d5db', '#374151'], late: ['#fef2f2', '#fca5a5', '#b91c1c'], win: ['#fffbeb', '#fcd34d', '#92400e'] }[p.kind];
          box(px, cy, p.w, PILL_H, { fill: st[0], stroke: st[1], lw: 0.6, r: PILL_H / 2 });
          if (p.kind === 'win') star(px + 9, cy + PILL_H / 2, 3.3, '#d97706');
          text(p.label, px + (p.kind === 'win' ? 17 : 6), cy + PILL_H / 2, 8, { bold: p.kind !== 'plain', color: st[2] });
          px += p.w + PILL_GAP;
        }
        cy += PILL_H + 3;
      }
      cy -= 3;
    }
    if (L.note.length) {
      cy += 5;
      box(ix, cy, 1.5, L.note.length * NOTE_LH, { fill: LINE });
      L.note.forEach((line, i) => text(line, ix + 7, cy + i * NOTE_LH + NOTE_LH / 2, 9, { color: '#4b5563' }));
    }
    y += L.h + 5;
  }

  for (const [status, name] of REPORT_SECTIONS) {
    const cards = sorted(status);
    const layouts = cards.map(c => layoutCard(c, status));
    ensure(28 + (layouts[0] ? layouts[0].h : 18));          // a heading never sits alone at the foot of a page
    const color = REPORT_COLORS[status];
    text(name, M, y + 8, 12.5, { bold: true, color });
    text(String(cards.length), M + pdfTextWidth(name, 12.5, true) + 7, y + 8, 9, { bold: true, color: GRAY });
    rule(M, y + 18, M + CW, color, 1.2);
    y += 26;
    if (!cards.length) { text('No cards', M, y + 5, 9.5, { italic: true, color: '#9ca3af' }); y += 22; continue; }
    cards.forEach((c, i) => { ensure(layouts[i].h + 5); drawCard(c, status, layouts[i]); });
    y += 9;
  }

  // ── footer on every page ──
  const foot = pdfClean(board.name);
  pages.forEach((p, i) => {
    ops = p;
    rule(M, PH - 38, M + CW, LINE, 0.75);
    const right = `Taskboards · ${today} · Page ${i + 1} of ${pages.length}`;
    const maxLeft = CW - pdfTextWidth(right, 7.5, false) - 16;
    let left = foot;
    while (left.length > 1 && pdfTextWidth(left, 7.5, false) > maxLeft) left = left.slice(0, -1);
    text(left === foot ? left : left.replace(/.$/, '') + '...', M, PH - 28, 7.5, { color: '#9ca3af' });
    text(right, M + CW - pdfTextWidth(right, 7.5, false), PH - 28, 7.5, { color: '#9ca3af' });
  });

  // ── file ──
  let out = '%PDF-1.4\n';
  const offsets = [];
  const add = (num, body) => { offsets[num] = out.length; out += `${num} 0 obj\n${body}\nendobj\n`; };
  const count = 6 + pages.length * 2;
  add(1, '<< /Type /Catalog /Pages 2 0 R >>');
  add(2, `<< /Type /Pages /Kids [${pages.map((_, i) => `${7 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`);
  add(3, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  add(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  add(5, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Oblique /Encoding /WinAnsiEncoding >>');
  add(6, `<< /Title (${pdfEsc(pdfClean(board.name))}) /Producer (Taskboards) /CreationDate (D:${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}) >>`);
  pages.forEach((p, i) => {
    const stream = p.join('\n');
    add(7 + i * 2, `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PW} ${PH}] /Contents ${8 + i * 2} 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R >> >> >>`);
    add(8 + i * 2, `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  const xref = out.length;
  out += `xref\n0 ${count + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= count; i++) out += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${count + 1} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xref}\n%%EOF`;
  return out;   // pure ASCII (every non-ASCII byte is an octal escape), so characters = bytes
}

// Keep the Drive copy fresh and complete as the tab/device comes and goes
document.addEventListener('visibilitychange', async () => {
  if (!driveReady) return;
  if (document.visibilityState === 'hidden') { flushSave(); return; }
  if (await ensureToken()) { driveRefreshIfNewer(); syncTeams(); }
  else if (!authTransient) requestReconnect();
});
window.addEventListener('pagehide', flushSave);
window.addEventListener('online', () => {
  if (offlineMode) { showToast('Back online — syncing…', 'info'); reconcile(); return; }
  if (driveReady && isDirty()) driveSaveData();
  publishShares();
  syncTeams();
});
window.addEventListener('offline', () => {
  if (!driveReady) return;
  setSyncStatus('error', 'Offline — saved on this device');
  showToast('You’re offline — changes are kept here and sync later', 'info');
});

// ─── SHARING: read-only public link, encrypted with a passphrase ─────────────
// Sharing is per board. A shared board is copied to ONE separate Drive file that anyone
// with the link can download, but its content is AES-encrypted with a passphrase that only
// the owner and the people they tell know (see share-core.js). Every other board stays
// private, and the owner's own copy remains the only editable one: the shared file is
// overwritten whenever the board changes, so viewers always see the latest version.
// Revoking deletes the file, which kills the link for good.
class ShareError extends Error {}

const LS_PENDING_REVOKES = 'taskboards-pending-revokes';   // shared files still to delete (board deleted offline…)
const shareKeys     = new Map();   // boardId → CryptoKey (derived once per session)
const lastPublished = new Map();   // boardId → snapshot already on Drive
let sharePublishing = false;
let shareRetryTimer = null;
let shareRetryDelay = 0;
let shareModalBoardId = null;

const hasShareScope = () => gScopes.includes(DRIVE_FILE);
const shareUrl      = board => `${location.origin}/view.html?b=${encodeURIComponent(board.share.fileId)}`;

// What a viewer gets: the board's name and cards — nothing else
const sharePayload = board => ({
  v: 1,
  name: board.name,
  cards: board.cards.map(c => ({
    id: c.id, title: c.title, owner: c.owner || '', dueDate: c.dueDate || '',
    status: c.status, createdAt: c.createdAt, sortOrder: c.sortOrder
  }))
});

async function shareEnvelope(board, share = board.share) {
  let key = shareKeys.get(board.id);
  if (!key || share !== board.share) key = await TBShare.deriveKey(share.passphrase, share.salt);
  const payload = sharePayload(board);
  const env = await TBShare.encrypt({ ...payload, publishedAt: Date.now() }, key, share.salt);
  return { key, snapshot: JSON.stringify(payload), body: JSON.stringify(env) };
}

// Make this board public (read-only). Throws ShareError('scope') if Google hasn't granted file access yet.
async function shareCreate(board) {
  if (!hasShareScope()) throw new ShareError('scope');
  const share = { fileId: null, passphrase: TBShare.generatePassphrase(), salt: TBShare.newSalt(), createdAt: Date.now() };
  const { key, snapshot, body } = await shareEnvelope(board, share);

  const boundary = 'taskboards_share_' + Date.now();
  const multipart = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify({ name: `Taskboards — ${board.name}`, mimeType: 'application/json' }),
    `--${boundary}`,
    'Content-Type: application/json',
    '',
    body,
    `--${boundary}--`
  ].join('\r\n');
  const r = await driveFetch(`${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body: multipart
  });
  if (r.status === 403) throw new ShareError('scope');
  if (!r.ok) throw new Error(`create ${r.status}`);
  share.fileId = (await r.json()).id;
  if (!share.fileId) throw new Error('no file id');

  // Anyone with the link can download it — but it is encrypted, and not listed or searchable
  const p = await driveFetch(`${DRIVE_API}/files/${share.fileId}/permissions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role: 'reader', type: 'anyone', allowFileDiscovery: false })
  });
  if (!p.ok) {
    await driveFetch(`${DRIVE_API}/files/${share.fileId}`, { method: 'DELETE' }).catch(() => {});
    throw new Error(`permission ${p.status}`);
  }

  board.share = share;
  shareKeys.set(board.id, key);
  lastPublished.set(board.id, snapshot);
  onDataChanged();
  renderTabs();
}

// Delete the shared copy; the link stops working immediately. Nothing changes if this fails.
async function shareRevoke(board) {
  const r = await driveFetch(`${DRIVE_API}/files/${board.share.fileId}`, { method: 'DELETE' });
  if (!r.ok && r.status !== 404) throw new Error(`revoke ${r.status}`);
  board.share = null;
  shareKeys.delete(board.id);
  lastPublished.delete(board.id);
  onDataChanged();
  renderTabs();
}

// The shared file vanished (deleted in Drive): the board is private again
function shareLost(board) {
  board.share = null;
  shareKeys.delete(board.id);
  lastPublished.delete(board.id);
  onDataChanged();
  renderTabs();
  showToast(`“${board.name}” is private again — its shared copy was removed from Drive`, 'info');
}

async function sharePublishOne(board) {
  const { key, snapshot, body } = await shareEnvelope(board);
  shareKeys.set(board.id, key);
  const r = await driveFetch(`${DRIVE_UPLOAD_API}/files/${board.share.fileId}?uploadType=media&fields=id`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body,
    keepalive: body.length < 60000
  });
  if (r.status === 404) return shareLost(board);
  if (!r.ok) throw new Error(`publish ${r.status}`);
  lastPublished.set(board.id, snapshot);
}

// Push any shared board that changed since the last publish (and finish pending revocations)
async function publishShares() {
  if (!driveReady || sharePublishing || needsReauth) return;
  sharePublishing = true;
  try {
    await processPendingRevokes();
    for (const b of boards.filter(b => b.share?.fileId && JSON.stringify(sharePayload(b)) !== lastPublished.get(b.id))) {
      await sharePublishOne(b);
    }
    shareRetryDelay = 0;
  } catch (e) {
    console.warn('share publish failed:', e.message);
    if (!(e instanceof AuthError)) {   // network/5xx: try again, edits are never lost
      shareRetryDelay = Math.min((shareRetryDelay || 4000) * 2, 60000);
      clearTimeout(shareRetryTimer);
      shareRetryTimer = setTimeout(publishShares, shareRetryDelay);
    }
  } finally { sharePublishing = false; }
}

// Deleting a shared board (or replacing everything via import) must also take its public copy offline
const pendingRevokes = () => { try { return JSON.parse(lsGet(LS_PENDING_REVOKES)) || []; } catch { return []; } };
function queueRevoke(fileId) {
  const list = pendingRevokes();
  if (!list.includes(fileId)) { list.push(fileId); lsSet(LS_PENDING_REVOKES, JSON.stringify(list)); }
}
async function processPendingRevokes() {
  const list = pendingRevokes();
  if (!list.length) return;
  const left = [];
  for (const id of list) {
    try {
      const r = await driveFetch(`${DRIVE_API}/files/${id}`, { method: 'DELETE' });
      if (!r.ok && r.status !== 404) left.push(id);
    } catch (e) { if (e instanceof AuthError) throw e; left.push(id); }
  }
  if (left.length) lsSet(LS_PENDING_REVOKES, JSON.stringify(left)); else lsDel(LS_PENDING_REVOKES);
}

// ── share dialog ─────────────────────────────────────────────────────────────
async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch { return false; }
}

const shareBoard = () => boards.find(b => b.id === shareModalBoardId);

function openShareModal(boardId) {
  inviteOpen = false;
  shareModalBoardId = boardId;
  teamMembers = null;
  renderShareModal();
  NimbleUI.dialog.open(q('#share-overlay'));
  const b = shareBoard();
  if (TEAMS_ENABLED && b?.team?.role === 'owner') teamLoadMembers(b);
}
function closeShareModal() { NimbleUI.dialog.close(q('#share-overlay')); }
// also fires on Esc, backdrop and the ✕ button (data-dialog-close)
q('#share-overlay').addEventListener('nimble:dialogclose', () => { shareModalBoardId = null; inviteOpen = false; });

// state: { busy: 'text' } | { needScope: true } | { error: 'text' }
function publicShareHtml(board, state) {
  if (!board.share && !DRIVE_API_KEY) {
    return `
      <p class="share__text">Only you can see <strong>${esc(board.name)}</strong>.</p>
      <p class="share__note">Board sharing isn’t enabled on this site yet.</p>`;
  }

  if (!board.share) {
    return `
      <p class="share__text">${board.team ? 'Nobody outside the team can see' : 'Only you can see'} <strong>${esc(board.name)}</strong>.</p>
      <p class="share__text share__text--dim">Share a read-only link: anyone with the link <em>and</em> the passphrase can see the latest version of this board. Your other boards stay private.</p>
      ${state.needScope ? '<p class="share__note">Sharing needs one more Google permission — to create the shared copy of this board in your Drive.</p>' : ''}
      <div class="share__actions">
        <button class="modal__submit" data-act="${state.needScope ? 'grant' : 'create'}">${state.needScope ? 'GRANT PERMISSION' : 'SHARE LINK'}</button>
      </div>`;
  }

  return `
    <div class="modal__field">
      <label class="modal__label" for="share-link">LINK</label>
      <div class="share__row"><input class="modal__input" id="share-link" readonly value="${esc(shareUrl(board))}" /><button class="share__copy" data-act="copy" data-target="share-link">COPY</button></div>
    </div>
    <div class="modal__field">
      <label class="modal__label" for="share-pass">PASSPHRASE</label>
      <div class="share__row"><input class="modal__input share__pass" id="share-pass" readonly value="${esc(board.share.passphrase)}" /><button class="share__copy" data-act="copy" data-target="share-pass">COPY</button></div>
    </div>
    <p class="share__text share__text--dim">Read-only. Viewers see the latest version of <strong>${esc(board.name)}</strong> — your edits are published within seconds. Only this board is shared.</p>
    <div class="share__actions">
      <button class="modal__submit" data-act="copy-all">COPY SHARE DETAILS</button>
      <button class="modal__submit modal__submit--danger" data-act="revoke">REVOKE PUBLIC ACCESS</button>
    </div>`;
}

function renderShareModal(state = {}) {
  const board = shareBoard();
  if (!board) { closeShareModal(); return; }
  const body = q('#share-body');
  q('#share-title').innerHTML = board.team ? `${ICON_TEAM} TEAM BOARD` : board.share ? `${ICON_ROCKET} PUBLIC BOARD` : `${ICON_LOCK} PRIVATE BOARD`;

  if (state.busy) { body.innerHTML = `<p class="share__text">${esc(state.busy)}</p>`; return; }

  const err    = state.error ? `<p class="share__error">${esc(state.error)}</p>` : '';
  const member = board.team && board.team.role !== 'owner';   // only the owner publishes public links
  body.innerHTML = err + (member ? '' : publicShareHtml(board, state)) + teamSectionHtml(board, state);
}

function shareErrorState(e) {
  if (e instanceof ShareError) return { needScope: true };
  if (e instanceof AuthError) return { error: 'Your Google session expired — reconnect and try again.' };
  return { error: 'Couldn’t reach Google Drive — check your connection and try again. Nothing was changed.' };
}

async function onShareAction(act, target, el) {
  if (inviteOpen) { onInviteAction(act); return; }
  const board = shareBoard();
  if (!board) return;
  if (act.startsWith('team-')) { onTeamAction(act, board, el); return; }

  if (act === 'copy') {
    const ok = await copyText(q('#' + target).value);
    showToast(ok ? 'Copied' : 'Couldn’t copy — select the text and copy it manually', ok ? 'success' : 'error');
    return;
  }
  if (act === 'copy-all') {
    const text = `Taskboards — ${board.name}\nLink: ${shareUrl(board)}\nPassphrase: ${board.share.passphrase}`;
    const ok = await copyText(text);
    showToast(ok ? 'Share details copied' : 'Couldn’t copy — select the text and copy it manually', ok ? 'success' : 'error');
    return;
  }

  if (act === 'grant') {
    flushSave();
    if (AUTH_API) { startServerLogin(false); return; }   // Google asks again, then brings the user back
    renderShareModal({ busy: 'Waiting for Google…' });
    const resp = await requestToken('consent', loginHint?.email);
    renderShareModal(!resp ? { error: gateErrorMessage(lastAuthError) } : hasShareScope() ? {} : { needScope: true });
    return;
  }

  if (act === 'create') {
    if (!driveReady || !navigator.onLine) { renderShareModal({ error: 'Sharing needs a connection to Google Drive — try again when you’re online.' }); return; }
    if (!hasShareScope()) { renderShareModal({ needScope: true }); return; }
    renderShareModal({ busy: 'Creating the shared copy…' });
    try {
      await shareCreate(board);
      renderShareModal();
      showToast('Board is now public (read-only)', 'success');
    } catch (e) { renderShareModal(shareErrorState(e)); }
    return;
  }

  if (act === 'revoke') {
    if (!confirm(`Stop sharing “${board.name}”?\n\nThe public copy is deleted and the link stops working immediately. The board stays in your account.`)) return;
    renderShareModal({ busy: 'Revoking public access…' });
    try {
      await shareRevoke(board);
      renderShareModal();
      showToast('Board is private again', 'success');
    } catch (e) { renderShareModal(shareErrorState(e)); }
  }
}

q('#share-body').addEventListener('click', e => {
  const btn = e.target.closest('[data-act]');
  if (btn) onShareAction(btn.dataset.act, btn.dataset.target, btn);
});

// ─── TEAM BOARDS ──────────────────────────────────────────────────────────────
// A team board is ONE Drive file, created by the owner's Taskboards and shared with the people they
// invite (Drive permissions: writer = editor, reader = viewer). Taskboards has no server for it:
//  • Everyone's private file only remembers `board.team = {fileId, role, owner}`; the cards live in the team file.
//  • Sync is poll + merge: every ~30 s (and ~1.5 s after a local edit) each member fetches the file if it changed,
//    merges card by card (newest `updatedAt` wins; deletions are tombstones) and writes back if they added something.
//  • Recipients of the invite open the file once through Google's Picker: with the `drive.file` scope the app
//    only reaches files the user explicitly handed to it, so no broader Drive permission is ever requested.
// Per-device sync info (Drive version + content signature) lives in LS_TEAM_STATE, never in the Drive file.
const TEAM_POLL_MS   = 30000;
const TEAM_TOMB_MAX  = 30 * 86400000;   // forget deletions after 30 days
const TEAM_PREFIX    = 'Taskboards team — ';
let teamSyncing = false, teamQueued = false, teamTimer = null;
let teamMembers = null;                 // null = loading, [] = none (owner's share dialog)
let inviteOpen  = false;

function canEdit(board = currentBoard()) { if (monco?.soLeitura) return false; return !board?.team || board.team.role !== 'viewer'; }
function requireEdit(board = currentBoard()) {
  if (canEdit(board)) return true;
  showToast(monco ? 'View only — you can’t edit this project’s boards' : 'View only — you’re a viewer of this team board', 'info');
  return false;
}
function tombstone(board, ids) {
  if (!board?.team) return;
  board.tomb = board.tomb || {};
  for (const id of ids) board.tomb[id] = Date.now();
}

function teamStateAll() { try { return JSON.parse(lsGet(LS_TEAM_STATE)) || {}; } catch { return {}; } }
const teamStateGet = id => teamStateAll()[id] || {};
function teamStateSet(id, patch) { const all = teamStateAll(); all[id] = { ...all[id], ...patch }; lsSet(LS_TEAM_STATE, JSON.stringify(all)); }
function teamStateDel(id) { const all = teamStateAll(); delete all[id]; lsSet(LS_TEAM_STATE, JSON.stringify(all)); }

const teamInviteUrl = fileId => `${location.origin}/app.html?team=${encodeURIComponent(fileId)}`;

// Order-independent fingerprint of a board's shared content (key order must not matter, or two
// devices would keep re-uploading each other's identical data).
function teamSig(name, cards, tomb) {
  const rows = [...cards].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map(c => [c.id, c.title, c.owner || '', c.dueDate || '', c.status, c.sortOrder ?? null, c.note || '', c.effort || '', c.impact || '', c.createdAt || 0, c.updatedAt || 0]);
  return JSON.stringify([name, rows, Object.entries(tomb || {}).sort()]);
}

// Reads a team file's JSON into trusted board fields; throws if it isn't a Taskboards team file.
function teamParseDoc(doc) {
  if (!doc || typeof doc !== 'object' || !Array.isArray(doc.cards)) throw new Error('not a team board');
  const tomb = {};
  if (doc.tomb && typeof doc.tomb === 'object') for (const [id, t] of Object.entries(doc.tomb)) if (Number.isFinite(t)) tomb[id] = t;
  const name = typeof doc.name === 'string' && doc.name.trim() ? doc.name.trim().slice(0, 80) : 'Team board';
  return { name, cards: TBShare.cleanCards(doc.cards, uid), tomb };
}

// Card-by-card merge. Newest `updatedAt` wins; a deletion beats any version of the card that is not newer than it.
function mergeTeamBoard(board, remote, { owner, writable }) {
  if (!owner) board.name = remote.name;           // only the owner renames a team board
  if (!writable) { board.cards = remote.cards; board.tomb = remote.tomb; return; }   // viewers just mirror
  const stamp = c => c.updatedAt ?? c.createdAt ?? 0;
  const tomb  = { ...remote.tomb };
  for (const [id, t] of Object.entries(board.tomb || {})) tomb[id] = Math.max(tomb[id] || 0, t);
  const byId = new Map(board.cards.map(c => [c.id, c]));
  for (const c of remote.cards) { const mine = byId.get(c.id); if (!mine || stamp(c) > stamp(mine)) byId.set(c.id, c); }
  const now = Date.now();
  for (const [id, t] of Object.entries(tomb)) {
    const c = byId.get(id);
    if (c && stamp(c) <= t) byId.delete(id);
    if (now - t > TEAM_TOMB_MAX) delete tomb[id];
  }
  board.cards = [...byId.values()];
  board.tomb  = tomb;
}

// Did Drive say the file is gone / no longer ours (as opposed to a passing error)?
async function teamAccessGone(resp) {
  if (resp.status === 404) return true;
  if (resp.status !== 403) return false;
  const body = await resp.json().catch(() => ({}));
  const reason = body?.error?.errors?.[0]?.reason || '';
  return !/rateLimit|dailyLimit|quota/i.test(reason);
}

// The file was deleted or the owner revoked our access: keep what we have as a private board.
function teamLost(board) {
  teamStateDel(board.team.fileId);
  board.team = null;
  delete board.tomb;
  onDataChanged();
  renderTabs();
  if (board.id === currentBoardId) renderBoard();
  showToast(`“${board.name}” is no longer shared with you — you keep a private copy`, 'info');
}

function renderTeamBoardSoon() {
  if (NimbleUI.sortable.active() || deleteCardId || !q('#modal-overlay').hidden) { setTimeout(renderTeamBoardSoon, 1200); return; }   // never pull the card out from under a gesture
  renderTabs();
  renderOwnerFilterChips();
  renderBoard();
}

async function teamSyncOne(board) {
  const t = board.team, id = t.fileId;
  const owner = t.role === 'owner', writable = t.role !== 'viewer';
  let st = teamStateGet(id);

  const m = await driveFetch(`${DRIVE_API}/files/${id}?fields=modifiedTime,trashed`);
  if (!m.ok) { if (await teamAccessGone(m)) return teamLost(board); throw new Error(`team check ${m.status}`); }
  const meta = await m.json();
  if (meta.trashed) return teamLost(board);

  let changed = false;
  if (!st.base || Date.parse(meta.modifiedTime) > Date.parse(st.base)) {
    const r = await driveFetch(`${DRIVE_API}/files/${id}?alt=media`);
    if (!r.ok) { if (await teamAccessGone(r)) return teamLost(board); throw new Error(`team load ${r.status}`); }
    const remote = teamParseDoc(await r.json());
    const before = teamSig(board.name, board.cards, board.tomb);
    mergeTeamBoard(board, remote, { owner, writable });
    st = { base: meta.modifiedTime, sig: teamSig(remote.name, remote.cards, remote.tomb), name: remote.name };
    teamStateSet(id, st);
    changed = teamSig(board.name, board.cards, board.tomb) !== before;
    if (changed) saveToLocal();
  }

  // Write back what the file doesn't have yet (viewers never write)
  const docName = owner ? board.name : (st.name || board.name);
  if (writable && teamSig(docName, board.cards, board.tomb) !== st.sig) {
    const body = JSON.stringify({ v: 1, name: docName, cards: board.cards, tomb: board.tomb || {}, savedAt: Date.now() });
    const r = await driveFetch(`${DRIVE_UPLOAD_API}/files/${id}?uploadType=media&fields=modifiedTime`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body,
      keepalive: body.length < 60000
    });
    if (!r.ok) { if (await teamAccessGone(r)) return teamLost(board); throw new Error(`team save ${r.status}`); }
    const { modifiedTime } = await r.json();
    teamStateSet(id, { base: modifiedTime, sig: teamSig(docName, board.cards, board.tomb), name: docName });
  }

  if (changed && board.id === currentBoardId) renderTeamBoardSoon();
  else if (changed) renderTabs();
}

async function syncTeams() {
  if (!TEAMS_ENABLED || !driveReady || needsReauth || !navigator.onLine || !boards.some(b => b.team)) return;
  if (teamSyncing) { teamQueued = true; return; }
  teamSyncing = true;
  try {
    for (const b of boards.filter(b => b.team)) {
      try { await teamSyncOne(b); }
      catch (e) { if (e instanceof AuthError) throw e; console.warn('team sync failed (will retry):', e.message); }
    }
  } catch (e) {
    if (e instanceof AuthError) requestReconnect(); else console.warn('team sync error:', e.message);
  } finally {
    teamSyncing = false;
    if (teamQueued) { teamQueued = false; scheduleTeamSync(); }
  }
}

function scheduleTeamSync() {
  if (!TEAMS_ENABLED || !boards.some(b => b.team)) return;
  clearTimeout(teamTimer);
  teamTimer = setTimeout(syncTeams, 1500);
}

setInterval(() => { if (document.visibilityState === 'visible') syncTeams(); }, TEAM_POLL_MS);

// After sign-in: pull every team board, and offer a pending invitation
function teamAfterBoot() {
  if (!TEAMS_ENABLED) return;
  syncTeams();
  if (lsGet(LS_PENDING_TEAM)) openInviteModal();
}

// ── owner: make a board a team board, invite, remove ─────────────────────────
async function teamCreate(board) {
  if (!hasShareScope()) throw new ShareError('scope');
  const doc = { v: 1, name: board.name, cards: board.cards, tomb: {}, savedAt: Date.now() };
  const boundary = 'taskboards_team_' + Date.now();
  const multipart = [
    `--${boundary}`,
    'Content-Type: application/json; charset=UTF-8',
    '',
    JSON.stringify({ name: TEAM_PREFIX + board.name, mimeType: 'application/json' }),
    `--${boundary}`,
    'Content-Type: application/json',
    '',
    JSON.stringify(doc),
    `--${boundary}--`
  ].join('\r\n');
  const r = await driveFetch(`${DRIVE_UPLOAD_API}/files?uploadType=multipart&fields=id,modifiedTime`, {
    method: 'POST',
    headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
    body: multipart
  });
  if (r.status === 403) throw new ShareError('scope');
  if (!r.ok) throw new Error(`team create ${r.status}`);
  const res = await r.json();
  if (!res.id) throw new Error('no file id');
  teamStateSet(res.id, { base: res.modifiedTime, sig: teamSig(board.name, board.cards, {}), name: board.name });
  board.team = { fileId: res.id, role: 'owner', owner: gUser?.email || '' };
  board.tomb = {};
  teamMembers = null;
  onDataChanged();
  renderTabs();
}

async function teamLoadMembers(board) {
  teamMembers = null;
  try {
    const r = await driveFetch(`${DRIVE_API}/files/${board.team.fileId}/permissions?fields=permissions(id,emailAddress,role,type)&pageSize=100`);
    if (!r.ok) throw new Error(`members ${r.status}`);
    teamMembers = ((await r.json()).permissions || []).filter(p => p.type === 'user');
  } catch (e) { console.warn('members failed:', e.message); teamMembers = []; }
  if (shareModalBoardId === board.id) renderShareModal();
}

async function teamInvite(board, email, role) {
  const msg = `I’d like you to work on “${board.name}” with me in Taskboards. Open this link, sign in with this Google account and click “Open board”: ${teamInviteUrl(board.team.fileId)}`;
  const r = await driveFetch(`${DRIVE_API}/files/${board.team.fileId}/permissions?sendNotificationEmail=true&emailMessage=${encodeURIComponent(msg)}&fields=id`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'user', role: role === 'viewer' ? 'reader' : 'writer', emailAddress: email })
  });
  if (r.status === 400) throw new Error('bad-email');
  if (!r.ok) throw new Error(`invite ${r.status}`);
}

async function teamRemoveMember(board, permissionId) {
  const r = await driveFetch(`${DRIVE_API}/files/${board.team.fileId}/permissions/${encodeURIComponent(permissionId)}`, { method: 'DELETE' });
  if (!r.ok && r.status !== 404) throw new Error(`remove ${r.status}`);
}

// ── recipient: open the invitation ───────────────────────────────────────────
function captureTeamInvite() {
  try {
    const id = new URLSearchParams(location.search).get('team');
    if (!id) return;
    if (TEAMS_ENABLED && /^[\w-]{10,200}$/.test(id)) lsSet(LS_PENDING_TEAM, id);
    history.replaceState(null, '', location.pathname + location.hash);
  } catch {}
}

let pickerLoading = null;
function loadPicker() {
  return pickerLoading ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://apis.google.com/js/api.js';
    s.onload  = () => window.gapi.load('picker', { callback: resolve, onerror: () => reject(new Error('picker')) });
    s.onerror = () => { pickerLoading = null; reject(new Error('picker')); };
    document.head.appendChild(s);
  });
}

// Google's file picker, limited to the invited file: choosing it is what grants Taskboards access to that one file
async function pickTeamFile(fileId) {
  await loadPicker();
  const token = await ensureToken();
  if (!token) throw new AuthError('Session expired');
  return new Promise((resolve, reject) => {
    const g = window.google.picker;
    const view = new g.DocsView(g.ViewId.DOCS).setFileIds(fileId).setIncludeFolders(false);
    new g.PickerBuilder()
      .addView(view)
      .setOAuthToken(token)
      .setDeveloperKey(DRIVE_API_KEY)
      .setAppId(PROJECT_NUMBER)
      .setTitle('Select the shared board')
      .setCallback(d => {
        if (d.action === g.Action.PICKED) resolve(d.docs?.[0]?.id);
        else if (d.action === g.Action.CANCEL) reject(new Error('cancelled'));
      })
      .build()
      .setVisible(true);
  });
}

async function teamJoin(fileId) {
  if (!hasShareScope()) throw new ShareError('scope');
  await pickTeamFile(fileId);
  const m = await driveFetch(`${DRIVE_API}/files/${fileId}?fields=modifiedTime,ownedByMe,capabilities(canEdit),owners(emailAddress)`);
  if (!m.ok) throw new Error(`join ${m.status}`);
  const meta = await m.json();
  const r = await driveFetch(`${DRIVE_API}/files/${fileId}?alt=media`);
  if (!r.ok) throw new Error(`join load ${r.status}`);
  const remote = teamParseDoc(await r.json());   // refuses anything that isn't a Taskboards team file

  const board = {
    id: uid(), name: remote.name, cards: remote.cards, tomb: remote.tomb, createdAt: Date.now(),
    team: { fileId, role: meta.ownedByMe ? 'owner' : meta.capabilities?.canEdit ? 'editor' : 'viewer', owner: meta.owners?.[0]?.emailAddress || '' }
  };
  teamStateSet(fileId, { base: meta.modifiedTime, sig: teamSig(remote.name, remote.cards, remote.tomb), name: remote.name });
  boards.push(board);
  currentBoardId = board.id;
  tabPage = Math.floor((boards.length - 1) / dynamicTabsPerPage);
  lsDel(LS_PENDING_TEAM);
  onDataChanged();
  renderTabs();
  renderOwnerFilterChips();
  renderBoard();
}

function teamLeave(board) {
  if (boards.length <= 1) boards.push(defaultBoard());   // the app always keeps one board
  deleteBoard(board.id);
}

// ── dialogs ──────────────────────────────────────────────────────────────────
function teamSectionHtml(board, state) {
  if (!TEAMS_ENABLED || !DRIVE_API_KEY) return '';
  const t = board.team;
  const grant = state.needScope ? `
      <p class="share__note">Team boards need one more Google permission — to create and share files in your Drive.</p>
      <div class="share__actions"><button class="modal__submit" data-act="grant">GRANT PERMISSION</button></div>` : '';

  if (!t) {
    return `
      <hr class="share__sep">
      <div class="modal__label">TEAM</div>
      <p class="share__text share__text--dim">Work on this board together: invite colleagues by email as editors or viewers. The board becomes a file in your Drive that you share with them — it is not encrypted, so invite only people you trust. They need a Google account.</p>
      ${board.share ? grant : ''}
      <div class="share__actions"><button class="modal__submit" data-act="team-create">MAKE TEAM BOARD</button></div>`;
  }

  if (t.role !== 'owner') {
    return `
      <p class="share__text">Team board shared by <strong>${esc(t.owner || 'its owner')}</strong>. You can <strong>${t.role === 'viewer' ? 'view' : 'edit'}</strong> it.</p>
      <p class="share__text share__text--dim">${t.role === 'viewer' ? 'Changes by the team appear here within about 30 seconds.' : 'Your changes reach the team, and theirs reach you, within about 30 seconds.'}</p>
      <div class="share__actions"><button class="modal__submit modal__submit--danger" data-act="team-leave">REMOVE FROM MY ACCOUNT</button></div>`;
  }

  const roleLabel = r => (r === 'owner' ? 'Owner' : r === 'writer' || r === 'fileOrganizer' || r === 'organizer' ? 'Editor' : 'Viewer');
  const rows = teamMembers === null ? '<p class="share__text share__text--dim">Loading members…</p>'
    : teamMembers.map(p => `
        <div class="share__member">
          <span class="share__member-mail">${esc(p.emailAddress || '')}</span>
          <span class="share__member-role">${roleLabel(p.role)}</span>
          ${p.role === 'owner' ? '' : `<button class="share__copy" data-act="team-remove" data-id="${esc(p.id)}" aria-label="Remove ${esc(p.emailAddress || '')}">REMOVE</button>`}
        </div>`).join('');
  return `
    <hr class="share__sep">
    <div class="modal__label">TEAM</div>
    <div class="share__members">${rows}</div>
    <div class="modal__field">
      <label class="modal__label" for="team-email">INVITE BY EMAIL</label>
      <div class="share__row">
        <input class="modal__input" id="team-email" type="email" autocomplete="off" placeholder="name@company.com" />
        <select class="modal__input share__role" id="team-role" aria-label="Role"><option value="editor">Editor</option><option value="viewer">Viewer</option></select>
      </div>
    </div>
    ${grant}
    <div class="share__actions"><button class="modal__submit" data-act="team-invite">SEND INVITE</button></div>
    <div class="modal__field">
      <label class="modal__label" for="team-link">INVITE LINK</label>
      <div class="share__row"><input class="modal__input" id="team-link" readonly value="${esc(teamInviteUrl(t.fileId))}" /><button class="share__copy" data-act="copy" data-target="team-link">COPY</button></div>
    </div>
    <p class="share__text share__text--dim">The link only opens for people you have invited. Editors change cards; viewers can only look.</p>`;
}

// state: { busy } | { needScope } | { error }
function renderInviteModal(state = {}) {
  inviteOpen = true;
  shareModalBoardId = null;
  q('#share-title').innerHTML = `${ICON_TEAM} TEAM INVITATION`;
  NimbleUI.dialog.open(q('#share-overlay'));
  const body = q('#share-body');
  if (state.busy) { body.innerHTML = `<p class="share__text">${esc(state.busy)}</p>`; return; }
  body.innerHTML = `
    ${state.error ? `<p class="share__error">${esc(state.error)}</p>` : ''}
    <p class="share__text">You’ve been invited to a shared board.</p>
    <p class="share__text share__text--dim">Google will ask you to select that one file — that is what lets Taskboards open it. Nothing else in your Drive is touched.</p>
    ${state.needScope ? '<p class="share__note">First, Taskboards needs one more Google permission — to open files you choose.</p>' : ''}
    <div class="share__actions">
      <button class="modal__submit" data-act="${state.needScope ? 'invite-grant' : 'invite-join'}">${state.needScope ? 'GRANT PERMISSION' : 'OPEN BOARD'}</button>
      <button class="modal__submit modal__submit--danger" data-act="invite-decline">NOT NOW</button>
    </div>`;
}

function openInviteModal(state = {}) {
  const id = lsGet(LS_PENDING_TEAM);
  if (!id) return;
  const existing = boards.find(b => b.team?.fileId === id);
  if (existing) { lsDel(LS_PENDING_TEAM); switchBoard(existing.id); return; }
  renderInviteModal(hasShareScope() ? state : { ...state, needScope: true });
}

function inviteErrorState(e) {
  if (e instanceof ShareError) return { needScope: true };
  if (e instanceof AuthError) return { error: 'Your Google session expired — reconnect and try again.' };
  if (e.message === 'cancelled') return { error: 'No file selected. Click OPEN BOARD to try again.' };
  if (e.message === 'picker') return { error: 'Couldn’t load Google’s file picker — check your connection or content blocker and try again.' };
  if (e.message === 'not a team board') return { error: 'That link doesn’t point to a Taskboards team board.' };
  return { error: `Couldn’t open the board. Make sure the owner invited ${gUser?.email || 'this Google account'}, then try again.` };
}

async function onInviteAction(act) {
  if (act === 'invite-decline') { lsDel(LS_PENDING_TEAM); closeShareModal(); return; }
  if (act === 'invite-grant') {
    flushSave();
    if (AUTH_API) { startServerLogin(false); return; }
    renderInviteModal({ busy: 'Waiting for Google…' });
    const resp = await requestToken('consent', loginHint?.email);
    renderInviteModal(!resp ? { error: gateErrorMessage(lastAuthError) } : hasShareScope() ? {} : { needScope: true });
    return;
  }
  if (act === 'invite-join') {
    const id = lsGet(LS_PENDING_TEAM);
    if (!id) { closeShareModal(); return; }
    renderInviteModal({ busy: 'Opening the board…' });
    try { await teamJoin(id); closeShareModal(); showToast('Team board added', 'success'); }
    catch (e) { console.warn('join failed:', e.message); renderInviteModal(inviteErrorState(e)); }
  }
}

async function onTeamAction(act, board, el) {
  if (act === 'team-create') {
    if (!driveReady || !navigator.onLine) { renderShareModal({ error: 'Team boards need a connection to Google Drive — try again when you’re online.' }); return; }
    if (!hasShareScope()) { renderShareModal({ needScope: true }); return; }
    renderShareModal({ busy: 'Creating the team board…' });
    try { await teamCreate(board); renderShareModal(); teamLoadMembers(board); showToast('Team board created — invite your team', 'success'); }
    catch (e) { renderShareModal(shareErrorState(e)); }
    return;
  }
  if (act === 'team-invite') {
    const email = q('#team-email').value.trim();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) { shakeEl(q('#team-email')); return; }
    const role = q('#team-role').value;
    renderShareModal({ busy: `Inviting ${email}…` });
    try {
      await teamInvite(board, email, role);
      showToast(`Invitation sent to ${email}`, 'success');
      renderShareModal();
      teamLoadMembers(board);
    } catch (e) {
      renderShareModal(e.message === 'bad-email' ? { error: 'Google doesn’t accept that email address.' } : shareErrorState(e));
    }
    return;
  }
  if (act === 'team-remove') {
    const p = (teamMembers || []).find(m => m.id === el.dataset.id);
    if (!p || !confirm(`Remove ${p.emailAddress} from “${board.name}”?\n\nThey lose access to the board right away.`)) return;
    renderShareModal({ busy: 'Removing…' });
    try { await teamRemoveMember(board, p.id); showToast('Removed', 'success'); renderShareModal(); teamLoadMembers(board); }
    catch (e) { renderShareModal(shareErrorState(e)); }
    return;
  }
  if (act === 'team-leave') {
    if (!confirm(`Remove “${board.name}” from your account?\n\nIt stays available to the rest of the team.`)) return;
    closeShareModal();
    teamLeave(board);
  }
}

// ─── CHANGE HANDLER ───────────────────────────────────────────────────────────
function onDataChanged() {
  if (monco) { moncoChanged(); return; }   // the project slice, never localStorage or Drive
  saveToLocal();
  markDirty();
  if (driveReady) { scheduleDriveSave(); scheduleTeamSync(); }
}

// ─── BOARD CRUD ───────────────────────────────────────────────────────────────
function addBoard() {
  if (boardsLocked()) return;
  const idx = boards.length + 1;
  const b = { id: newId('inc_'), name: `Board ${idx}`, cards: [], createdAt: Date.now() };
  boards.push(b);
  currentBoardId = b.id;
  // Go to last tab page to show new board
  tabPage = Math.floor((boards.length - 1) / dynamicTabsPerPage);
  onDataChanged();
  renderTabs();
  renderOwnerFilterChips();
  renderBoard();
}

function deleteBoard(id) {
  if (boardsLocked()) return;
  if (boards.length <= 1) return;
  const gone = boards.find(b => b.id === id);
  if (gone?.share?.fileId) queueRevoke(gone.share.fileId);   // its public copy goes with it
  if (gone?.team?.role === 'owner') queueRevoke(gone.team.fileId);   // so does the shared team file
  if (gone?.team) teamStateDel(gone.team.fileId);
  boards = boards.filter(b => b.id !== id);
  if (currentBoardId === id) currentBoardId = boards[Math.max(0, boards.length-1)].id;
  tabPage = Math.min(tabPage, Math.floor((boards.length-1)/dynamicTabsPerPage));
  onDataChanged();
  renderTabs();
  renderBoard();
}

function switchBoard(id) {
  if (currentBoardId === id) return;
  currentBoardId = id;
  archiveExpanded = false;
  doneExpanded    = false;
  q('#archive-bar').classList.remove('expanded');
  q('#done-bar').classList.remove('expanded');
  onDataChanged();
  renderTabs();
  renderOwnerFilterChips();
  renderBoard();
}

function renameBoard(id, name) {
  if (boardsLocked()) return;
  const b = boards.find(b => b.id === id);
  if (b) { b.name = name.trim() || b.name; onDataChanged(); }
}

// ─── CARD CRUD ────────────────────────────────────────────────────────────────
function createCard(title, owner, dueDate, status, note = '', effort = '', impact = '') {
  if (!requireEdit()) return;
  const zoneCards = currentBoard().cards.filter(c => c.status === status);
  const maxOrder  = zoneCards.reduce((m, c) => Math.max(m, c.sortOrder ?? c.createdAt), -1);
  const card = { id: newId('crt_'), title: title.trim(), owner: owner.trim(), dueDate, status, createdAt: Date.now(), updatedAt: Date.now(), sortOrder: maxOrder + 1 };
  if (note.trim()) card.note = note.trim();
  if (effort) card.effort = effort;
  if (impact) card.impact = impact;
  currentBoard().cards.push(card);
  onDataChanged();
  renderOwnerFilterChips();
  renderBoard();
  requestAnimationFrame(() => {
    const el = document.querySelector(`.card[data-id="${card.id}"]`);
    if (el) { el.classList.add('card--entering'); el.addEventListener('animationend', () => el.classList.remove('card--entering'), {once:true}); }
  });
  showToast(`Card "${title.trim().slice(0, 20)}${title.length > 20 ? '...' : ''}" created`, 'success');
}

function deleteCard(id) {
  if (!requireEdit()) return;
  const el = document.querySelector(`.card[data-id="${id}"]`);
  const card = currentBoard()?.cards.find(c => c.id === id);
  const cardTitle = card?.title || 'Card';
  const doDelete = () => {
    const cb = currentBoard();
    if (cb) { cb.cards = cb.cards.filter(c => c.id !== id); tombstone(cb, [id]); }
    deleteCardId = null;
    onDataChanged();
    renderOwnerFilterChips();
    renderBoard();
    showToast('Card deleted', 'info');
  };
  if (el) {
    el.style.transition = 'transform .2s ease, opacity .2s ease';
    el.style.transform  = 'scale(0.7)';
    el.style.opacity    = '0';
    setTimeout(doDelete, 200);
  } else doDelete();
}

function moveCard(id, newStatus) {
  moveOrReorderCard(id, newStatus, null);
}

function moveOrReorderCard(id, newStatus, insertBeforeId) {
  if (!requireEdit()) return;
  const cb = currentBoard();
  const card = cb?.cards.find(c => c.id === id);
  if (!card) return;
  const wasStatus = card.status;
  const cardTitle = card.title || 'Card';

  // Update status
  card.status = newStatus;
  card.updatedAt = Date.now();

  // Build ordered list for the target zone (exclude the dragged card)
  const zoneCards = cb.cards
    .filter(c => c.status === newStatus && c.id !== id)
    .sort((a, b) => (a.sortOrder ?? a.createdAt) - (b.sortOrder ?? b.createdAt));

  // Find insertion index
  let insertIdx = zoneCards.length; // default: end
  if (insertBeforeId) {
    const idx = zoneCards.findIndex(c => c.id === insertBeforeId);
    if (idx >= 0) insertIdx = idx;
  }

  // Insert card at position and reassign sortOrder
  zoneCards.splice(insertIdx, 0, card);
  zoneCards.forEach((c, i) => { if (c.sortOrder !== i) { c.sortOrder = i; c.updatedAt = Date.now(); } });   // only cards that really moved count as edited

  onDataChanged();
  renderBoard();
  if (newStatus === 'done' && wasStatus !== 'done') {
    setTimeout(launchConfetti, 80);
    showToast(`"${cardTitle.slice(0, 25)}${cardTitle.length > 25 ? '...' : ''}" completed!`, 'success');
  }
}

// ─── RENDER: TABS ─────────────────────────────────────────────────────────────
// PICO-8 palette — vivid, distinct, works on dark & light
const PICO8 = [
  '#ff004d', // red
  '#ffa300', // orange
  '#ffec27', // yellow
  '#00e436', // green
  '#29adff', // blue
  '#83769c', // lavender
  '#ff77a8', // pink
  '#ffccaa', // peach
  '#00b543', // dark green
  '#1d2b53', // dark navy  — skip on dark, use on light
  '#7e2553', // dark purple
  '#008751', // forest
  '#ab5236', // brown
  '#5f574f', // dark grey
  '#c2c3c7', // light grey
  '#fff1e8', // cream — skip, too light
];
const TAB_COLORS = ['#ff004d','#ffa300','#00e436','#29adff','#83769c','#ff77a8','#ffccaa','#ab5236','#00b543','#7e2553','#008751','#c2c3c7'];

// A board's own colour (right-click its tab), else a stable one derived from its id
const HEX_COLOR = /^#[0-9a-f]{6}$/i;
const boardColor = board => (HEX_COLOR.test(board?.color) ? board.color : tabColor(board.id));

function tabColor(boardId) {
  // Stable color per board based on its id
  let hash = 0;
  for (let i = 0; i < boardId.length; i++) hash = (hash * 31 + boardId.charCodeAt(i)) >>> 0;
  return TAB_COLORS[hash % TAB_COLORS.length];
}

/**
 * Compute how many tabs fit in the available width by doing a hidden probe render.
 * Returns the count that fits starting from the current tabPage * current dynamicTabsPerPage.
 */
function computeTabsPerPage() {
  const container  = q('#boards-tabs');
  const prevBtn    = q('#tab-prev');
  const nextBtn    = q('#tab-next');
  const addBtn     = q('#add-board');
  if (!container) return 4;

  // Available width = full row width minus fixed-width controls + some margin
  const rowWidth   = container.parentElement?.clientWidth || window.innerWidth;
  const btnW       = (prevBtn?.offsetWidth || 28) + (nextBtn?.offsetWidth || 28) + (addBtn?.offsetWidth || 36);
  const availW     = rowWidth - btnW - 24; // 24px for gaps/padding

  if (availW <= 60) return 1;

  // Probe: render all boards in a hidden off-screen flex row to measure real widths
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;top:-9999px;left:0;display:flex;gap:4px;visibility:hidden;pointer-events:none;';
  document.body.appendChild(probe);

  let totalW = 0, count = 0;
  for (const board of boards) {
    const t = document.createElement('div');
    t.className = 'board-tab';
    t.style.cssText = 'flex-shrink:0;white-space:nowrap;';
    t.innerHTML = `<button class="board-tab__share" style="pointer-events:none">${ICON_LOCK}</button><span class="board-tab__name">${esc(board.name)}</span>${boards.length > 1 ? '<button class="board-tab__delete" style="pointer-events:none">✕</button>' : ''}`;
    probe.appendChild(t);
    totalW += t.getBoundingClientRect().width + 4;
    if (totalW <= availW) count++;
    else break;
  }

  document.body.removeChild(probe);
  return Math.max(1, count);
}

const isPhoneBar = () => window.matchMedia('(max-width: 700px)').matches;   // keep in step with the phone block in style.css

function renderTabs() {
  const container = q('#boards-tabs');
  const prevBtn   = q('#tab-prev');
  const nextBtn   = q('#tab-next');
  container.innerHTML = '';

  const phone = isPhoneBar();
  const curIdx = boards.findIndex(b => b.id === currentBoardId);
  dynamicTabsPerPage = phone ? 1 : computeTabsPerPage();

  const totalPages = Math.ceil(boards.length / dynamicTabsPerPage);
  tabPage = Math.max(0, Math.min(tabPage, totalPages - 1));

  // Phones show only the current board; ‹ › move between boards
  const start = phone ? Math.max(0, curIdx) : tabPage * dynamicTabsPerPage;
  const slice = boards.slice(start, start + dynamicTabsPerPage);

  slice.forEach(board => {
    const tab = document.createElement('div');
    tab.className = 'board-tab' + (board.id === currentBoardId ? ' active' : '');
    tab.dataset.id = board.id;
    tab.style.setProperty('--tab-color', boardColor(board));
    if (tabDrag?.active && tabDrag.id === board.id) tab.classList.add('dragging-source');
    tab.innerHTML = `
      ${monco ? '' : `<button class="board-tab__share" title="${board.team ? 'Team board — click for members' : board.share ? 'Public (read-only) — click for share details' : 'Private — click to share'}" aria-label="${board.team ? 'Team board — members' : board.share ? 'Public board — share details' : 'Private board — share'}">${board.team ? ICON_TEAM : board.share ? ICON_ROCKET : ICON_LOCK}</button>`}
      <span class="board-tab__name">${esc(board.name)}</span>
      ${boards.length > 1 && !monco?.soLeitura ? `<button class="board-tab__delete" title="Delete board">✕</button>` : ''}
    `;

    // Click to switch
    tab.addEventListener('click', e => {
      if (Date.now() < suppressTabClickUntil) return;   // a drag / long-press just ended on this tab
      if (e.target.closest('.board-tab__delete')) return;
      if (e.target.closest('.board-tab__share')) return;
      if (e.target.closest('.board-tab__name-input')) return;
      switchBoard(board.id);
    });

    // Right-click (or long-press on touch): pick the board's colour
    tab.addEventListener('contextmenu', e => {
      if (e.target.closest('.board-tab__name-input')) return;   // keep the normal menu while renaming
      e.preventDefault();
      openColorMenu(board, e.clientX, e.clientY);
    });

    // Drag to reorder
    tab.addEventListener('pointerdown', e => onTabPointerDown(e, board, tab));

    // Lock / rocket: open the share dialog for THIS board
    tab.querySelector('.board-tab__share')?.addEventListener('click', e => {
      e.stopPropagation();
      openShareModal(board.id);
    });

    // Double-click name to rename
    const nameEl = tab.querySelector('.board-tab__name');
    nameEl.addEventListener('dblclick', e => {
      e.stopPropagation();
      if (board.team && board.team.role !== 'owner') { showToast('Only the owner can rename a team board', 'info'); return; }
      startRename(tab, board.id, nameEl);
    });

    // Delete
    tab.querySelector('.board-tab__delete')?.addEventListener('click', e => {
      e.stopPropagation();
      const msg = board.team?.role === 'owner' ? `Delete team board "${board.name}"?\n\nIt is deleted for everyone you invited, too. All cards will be lost.`
                : board.team ? `Remove team board "${board.name}" from your account?\n\nIt stays available to the rest of the team.`
                : `Delete board "${board.name}"? All cards will be lost.`;
      if (confirm(msg)) deleteBoard(board.id);
    });

    container.appendChild(tab);
  });

  // Show prev/next only when there are multiple pages
  const multiPage = totalPages > 1;
  prevBtn.disabled = phone ? curIdx <= 0 : tabPage === 0;
  nextBtn.disabled = phone ? curIdx >= boards.length - 1 : tabPage >= totalPages - 1;
  prevBtn.style.visibility = multiPage ? '' : 'hidden';
  nextBtn.style.visibility = multiPage ? '' : 'hidden';
}

// ─── BOARD COLOUR MENU ───────────────────────────────────────────────────────
let colorMenuEl = null;
function closeColorMenu() {
  colorMenuEl?.remove();
  colorMenuEl = null;
  document.removeEventListener('pointerdown', onColorMenuOutside, true);
  document.removeEventListener('keydown', onColorMenuKey, true);
  window.removeEventListener('resize', onColorMenuResize);
}
// Width changes only (rotation, window resize) — the phone URL bar and keyboard fire height-only resizes
let colorMenuWidth = 0;
function onColorMenuResize() { if (innerWidth !== colorMenuWidth) closeColorMenu(); }
function onColorMenuOutside(e) { if (colorMenuEl && !colorMenuEl.contains(e.target)) closeColorMenu(); }
function onColorMenuKey(e) { if (e.key === 'Escape') { e.stopPropagation(); closeColorMenu(); } }

function setBoardColor(boardId, color) {
  if (boardsLocked()) return;
  const b = boards.find(b => b.id === boardId);
  if (!b) return;
  if (color && HEX_COLOR.test(color)) b.color = color; else delete b.color;   // no colour = back to automatic
  onDataChanged();
  renderTabs();
}

function openColorMenu(board, x, y) {
  closeColorMenu();
  const current = boardColor(board).toLowerCase();
  const menu = document.createElement('div');
  menu.className = 'color-menu';
  menu.setAttribute('role', 'dialog');
  menu.setAttribute('aria-label', 'Board colour');
  menu.innerHTML = `
    <div class="color-menu__title">Board colour</div>
    <div class="color-menu__grid">${TAB_COLORS.map(c =>
      `<button type="button" class="color-menu__sw${c.toLowerCase() === current ? ' active' : ''}" data-color="${c}" style="background:${c}" aria-label="Colour ${c}"></button>`).join('')}</div>
    <div class="color-menu__row">
      <label class="color-menu__custom">Custom <input type="color" value="${current}" aria-label="Custom colour"></label>
      <button type="button" class="color-menu__auto" data-color="">Auto</button>
    </div>`;
  document.body.appendChild(menu);
  colorMenuEl = menu;

  // keep it on screen
  const r = menu.getBoundingClientRect();
  menu.style.left = Math.max(8, Math.min(x, window.innerWidth  - r.width  - 8)) + 'px';
  menu.style.top  = Math.max(8, Math.min(y, window.innerHeight - r.height - 8)) + 'px';

  menu.addEventListener('click', e => {
    const btn = e.target.closest('[data-color]');
    if (!btn) return;
    setBoardColor(board.id, btn.dataset.color || null);
    closeColorMenu();
  });
  menu.querySelector('input[type=color]').addEventListener('change', e => {
    setBoardColor(board.id, e.target.value);
    closeColorMenu();
  });
  document.addEventListener('pointerdown', onColorMenuOutside, true);
  document.addEventListener('keydown', onColorMenuKey, true);
  colorMenuWidth = innerWidth;
  window.addEventListener('resize', onColorMenuResize);
}

// ─── BOARD TABS: DRAG TO REORDER ─────────────────────────────────────────────
// Pointer-based (so it works with mouse and touch). Hover over ‹ › while dragging to reach
// another page of tabs. A long-press on touch opens the colour menu, like right-click.
let tabDrag = null;
let suppressTabClickUntil = 0;

function onTabPointerDown(e, board, tabEl) {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  if (e.target.closest('button, input')) return;
  if (!e.isPrimary) return;
  endTabDrag();   // a stale gesture never outlives a new one
  tabDrag = { id: board.id, tabEl, startX: e.clientX, startY: e.clientY, active: false, insertIdx: null,
              threshold: e.pointerType === 'touch' ? TOUCH_DRAG_THRESHOLD : 6 };
  if (e.pointerType === 'touch') {
    tabDrag.pressTimer = setTimeout(() => {
      if (!tabDrag || tabDrag.active) return;
      const { startX, startY } = tabDrag;
      endTabDrag();
      suppressTabClickUntil = Date.now() + 500;
      openColorMenu(board, startX, startY);
    }, 550);
  }
  document.addEventListener('pointermove', onTabPointerMove);
  document.addEventListener('pointerup', onTabPointerUp);
  document.addEventListener('pointercancel', onTabPointerUp);
}

function onTabPointerMove(e) {
  const d = tabDrag;
  if (!d) return;
  if (!d.active) {
    if (Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < d.threshold) return;
    clearTimeout(d.pressTimer);
    // On phones only the current board's tab is shown (‹ › move between boards), so there is nothing to reorder
    if (boards.length < 2 || isPhoneBar()) { endTabDrag(); return; }
    d.active = true;
    const r = d.tabEl.getBoundingClientRect();
    d.grabDX = d.startX - r.left;
    d.ghost = d.tabEl.cloneNode(true);
    d.ghost.classList.add('tab-drag-ghost');
    d.ghost.style.width = r.width + 'px';
    d.ghost.style.height = r.height + 'px';
    document.body.appendChild(d.ghost);
    d.marker = document.createElement('div');
    d.marker.className = 'tab-drop-marker';
    document.body.appendChild(d.marker);
    d.tabEl.classList.add('dragging-source');
    document.body.classList.add('tab-dragging');
  }
  e.preventDefault();
  d.ghost.style.left = (e.clientX - d.grabDX) + 'px';
  d.ghost.style.top  = (d.tabEl.isConnected ? d.tabEl.getBoundingClientRect().top : q('#boards-tabs').getBoundingClientRect().top) + 'px';
  updateTabDropTarget(e);
  autoFlipTabPage(e);
}

// Where would the dragged board land? (index in the list without the dragged board)
function updateTabDropTarget(e) {
  const d = tabDrag;
  const bar = q('#boards-tabs').getBoundingClientRect();
  const others = [...document.querySelectorAll('#boards-tabs .board-tab')].filter(t => t.dataset.id !== d.id);
  const rest = boards.filter(b => b.id !== d.id);
  const inBar = e.clientY > bar.top - 50 && e.clientY < bar.bottom + 50;   // drop far away = cancel

  if (!inBar) { d.insertIdx = null; d.marker.style.display = 'none'; return; }
  if (!others.length) {
    d.insertIdx = boards.findIndex(b => b.id === d.id);
    d.marker.style.display = 'none';
    return;
  }
  let k = 0;
  while (k < others.length) {
    const r = others[k].getBoundingClientRect();
    if (e.clientX < r.left + r.width / 2) break;
    k++;
  }
  const ref = k < others.length ? others[k] : others[others.length - 1];
  const idxOfRef = rest.findIndex(b => b.id === ref.dataset.id);
  d.insertIdx = k < others.length ? idxOfRef : idxOfRef + 1;

  const rr = ref.getBoundingClientRect();
  d.marker.style.left    = ((k < others.length ? rr.left : rr.right) - 5) + 'px';
  d.marker.style.top     = rr.top + 'px';
  d.marker.style.height  = rr.height + 'px';
  d.marker.style.display = 'block';
}

// Hovering ‹ › while dragging turns the page, so a board can travel past the visible tabs
function autoFlipTabPage(e) {
  const d = tabDrag;
  const dir = [['#tab-prev', -1], ['#tab-next', 1]].find(([sel]) => {
    const b = q(sel), r = b?.getBoundingClientRect();
    return b && !b.disabled && r.width && e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
  })?.[1];
  if (!dir) { clearTimeout(d.flipTimer); d.flipTimer = null; d.flipDir = 0; return; }
  if (d.flipDir === dir) return;
  d.flipDir = dir;
  clearTimeout(d.flipTimer);
  const flip = () => {
    if (!tabDrag || tabDrag.flipDir !== dir) return;
    const pages = Math.ceil(boards.length / dynamicTabsPerPage);
    const next = Math.max(0, Math.min(tabPage + dir, pages - 1));
    if (next === tabPage) return;
    tabPage = next;
    renderTabs();
    d.tabEl = document.querySelector(`#boards-tabs .board-tab[data-id="${d.id}"]`) || d.tabEl;
    tabDrag.flipTimer = setTimeout(flip, 650);
  };
  d.flipTimer = setTimeout(flip, 450);
}

function endTabDrag() {
  const d = tabDrag;
  if (!d) return;
  clearTimeout(d.pressTimer);
  clearTimeout(d.flipTimer);
  d.ghost?.remove();
  d.marker?.remove();
  document.body.classList.remove('tab-dragging');
  document.querySelectorAll('.board-tab.dragging-source').forEach(t => t.classList.remove('dragging-source'));
  document.removeEventListener('pointermove', onTabPointerMove);
  document.removeEventListener('pointerup', onTabPointerUp);
  document.removeEventListener('pointercancel', onTabPointerUp);
  tabDrag = null;
}

function onTabPointerUp(e) {
  const d = tabDrag;
  if (!d) return;
  const commit = d.active && e.type === 'pointerup' && d.insertIdx != null;
  const { id, insertIdx, active } = d;
  endTabDrag();
  if (active) suppressTabClickUntil = Date.now() + 400;   // the drop must not also switch boards
  if (commit) reorderBoard(id, insertIdx);
}

function reorderBoard(id, toIndex) {
  if (boardsLocked()) { renderTabs(); return; }
  const from = boards.findIndex(b => b.id === id);
  if (from < 0) return;
  const [moved] = boards.splice(from, 1);
  const to = Math.max(0, Math.min(toIndex, boards.length));
  boards.splice(to, 0, moved);
  if (to === from) { renderTabs(); return; }
  tabPage = Math.floor(to / dynamicTabsPerPage);
  onDataChanged();
  renderTabs();
}

function startRename(tab, boardId, nameEl) {
  if (boardsLocked()) return;
  const board = boards.find(b => b.id === boardId);
  if (!board) return;
  const input = document.createElement('input');
  input.className = 'board-tab__name-input';
  input.value = board.name;
  input.maxLength = 32;
  nameEl.replaceWith(input);
  input.focus();
  input.select();

  const commit = () => {
    const val = input.value.trim() || board.name;
    renameBoard(boardId, val);
    renderTabs();
  };
  input.addEventListener('blur', commit);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
    if (e.key === 'Escape') { input.value = board.name; input.blur(); }
    e.stopPropagation();
  });
}

// Phones: ‹ › step through the boards and open each one straight away
function stepBoard(dir) {
  const i = boards.findIndex(b => b.id === currentBoardId) + dir;
  if (boards[i]) switchBoard(boards[i].id);
}
q('#tab-prev').addEventListener('click', () => {
  if (isPhoneBar()) return stepBoard(-1);
  tabPage = Math.max(0, tabPage-1); renderTabs();
});
q('#tab-next').addEventListener('click', () => {
  if (isPhoneBar()) return stepBoard(1);
  tabPage = Math.min(Math.ceil(boards.length/dynamicTabsPerPage)-1, tabPage+1); renderTabs();
});
q('#add-board').addEventListener('click', addBoard);
q('#add-board-menu-btn').addEventListener('click', addBoard);

// Re-compute tabs on resize so they always fill available space
let _resizeTimer;
// Only a change of width matters: on phones the URL bar sliding away and the keyboard opening
// also fire `resize` (height only) and must not rebuild the tabs or close open menus.
let _tabsWidth = innerWidth;
window.addEventListener('resize', () => {
  if (innerWidth === _tabsWidth) return;
  _tabsWidth = innerWidth;
  clearTimeout(_resizeTimer); _resizeTimer = setTimeout(renderTabs, 120);
});

// ─── RENDER: BOARD ────────────────────────────────────────────────────────────
function renderBoard() {
  if (monco) renderMoncoInc();
  NimbleUI.sortable.cancel();   // the card being dragged is about to be replaced
  document.body.classList.toggle('board-readonly', !canEdit());
  const cards = currentCards();
  const zones = { todo:[], inprogress:[], archive:[], done:[] };
  const zoneCounts = { todo:0, inprogress:0, archive:0, done:0 };
  
  cards.forEach(c => { 
    if (zones[c.status]) {
      zones[c.status].push(c);
      zoneCounts[c.status]++;
    }
  });
  
  // Sort each zone by sortOrder (falls back to createdAt for legacy cards)
  Object.values(zones).forEach(z => z.sort((a,b) => (a.sortOrder ?? a.createdAt) - (b.sortOrder ?? b.createdAt)));

  // Filter cards by owner if filter is active
  const filteredZones = {};
  const filteredCounts = { todo:0, inprogress:0, archive:0, done:0 };
  
  Object.entries(zones).forEach(([status, zoneCards]) => {
    filteredZones[status] = zoneCards.filter(card => isCardVisible(card));
    filteredCounts[status] = filteredZones[status].length;
  });

  renderZone('todo-cards',       filteredZones.todo,        false);
  renderZone('inprogress-cards', filteredZones.inprogress,  false);
  renderZone('archive-cards',    filteredZones.archive,      true);
  renderZone('done-cards',       filteredZones.done,         !doneExpanded);

  // Update counts: show filtered/total
  const hasFilter = selectedOwners.size > 0;
  const fmtCount = (filtered, total) => hasFilter ? `${filtered}/${total}` : String(filtered);
  
  q('#todo-count').textContent        = fmtCount(filteredCounts.todo, zoneCounts.todo);
  q('#inprogress-count').textContent  = fmtCount(filteredCounts.inprogress, zoneCounts.inprogress);
  q('#archive-count').textContent     = fmtCount(filteredCounts.archive, zoneCounts.archive);
  q('#done-count').textContent        = fmtCount(filteredCounts.done, zoneCounts.done);

  vis('#todo-empty',       filteredCounts.todo === 0);
  vis('#inprogress-empty', filteredCounts.inprogress === 0);
  vis('#archive-empty',    filteredCounts.archive === 0);
  vis('#done-empty',       filteredCounts.done === 0);

  renderMatrix(filteredZones.todo.concat(filteredZones.inprogress, filteredZones.archive));
}

function renderZone(containerId, zoneCards, compact) {
  const c = q('#'+containerId);
  Array.from(c.querySelectorAll('.card')).forEach(el=>el.remove());
  zoneCards.forEach(card => c.appendChild(buildCardEl(card, compact)));
}

// Single-colour line icons (they follow the text colour) instead of colour emoji
const ICON_LOCK   = `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>`;
const ICON_SUN    = `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>`;
const ICON_MOON   = `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>`;
const ICON_TEAM   = `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="9" cy="8" r="3.2"/><path d="M3 20v-1a5 5 0 0 1 5-5h2a5 5 0 0 1 5 5v1"/><circle cx="17" cy="9" r="2.4"/><path d="M17 14a4 4 0 0 1 4 4v2"/></svg>`;
const ICON_ROCKET =`<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2c3 2.5 4.5 6 4.5 9.5V16l2 3h-4L12 22l-2.5-3h-4l2-3v-4.5C7.5 8 9 4.5 12 2z"/><circle cx="12" cy="10" r="1.6"/></svg>`;

// Shown at the right of a card once it is red (double-click / right-click)
const ACTIONS_MARKUP = `<div class="card__actions" tabindex="-1">
        <button type="button" class="card__edit-btn" title="Edit card" aria-label="Edit card"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg></button>
        <button type="button" class="card__delete-btn" title="Delete card" aria-label="Delete card">✕</button>
      </div>`;

// 🗒 at the bottom right of a card that has a note; click it to read the note
const NOTE_BTN_MARKUP = `<button type="button" class="card__note-btn" title="Show note" aria-label="Show note" aria-expanded="false">🗒️</button>`;

function buildCardEl(card, compact) {
  const el = document.createElement('div');
  el.className = `card card--${card.status}`;
  el.dataset.id = card.id;
  if (compact) {
    el.innerHTML = `
      ${ACTIONS_MARKUP}
      <span class="card__title-compact">${esc(card.title)}</span>
      ${card.owner ? `<span class="card__owner-compact">${esc(card.owner)}</span>` : ''}
      ${card.note ? NOTE_BTN_MARKUP : ''}
    `;
  } else {
    const dc = getDateCls(card.dueDate);
    el.innerHTML = `
      ${ACTIONS_MARKUP}
      <h3 class="card__title">${esc(card.title)}</h3>
      <div class="card__meta">
        ${card.owner ? `<span class="card__owner">${esc(card.owner)}</span>` : '<span></span>'}
        <span class="card__meta-end">
          ${card.dueDate ? `<span class="card__date ${dc}">${fmtDate(card.dueDate)}</span>` : ''}
          ${card.note ? NOTE_BTN_MARKUP : ''}
        </span>
      </div>
    `;
  }

  el.setAttribute('data-sortable-item', '');   // dragged and keyboard-sorted by nimble behaviors
  if (!canEdit() || card.id === deleteCardId) el.setAttribute('data-no-drag', '');   // viewers and the armed (red) card do not drag
  if (card.id === deleteCardId) el.classList.add('delete-mode');
  attachCardEvents(el);
  return el;
}

// ─── CARDS: events (dragging itself is nimble sortable, see the end of this section) ───────────
function attachCardEvents(el) {
  el.addEventListener('pointerdown', onCardDown);
  el.addEventListener('dblclick', onCardDblClick);
  el.addEventListener('contextmenu', onCardContext);

  const actions = el.querySelector('.card__actions');
  actions.addEventListener('pointerdown', e => e.stopPropagation());
  actions.addEventListener('dblclick', e => e.stopPropagation());
  actions.addEventListener('contextmenu', e => e.stopPropagation());
  el.querySelector('.card__delete-btn').addEventListener('click', e => {
    e.stopPropagation();
    if (deleteCardId === el.dataset.id) deleteCard(el.dataset.id);
  });
  el.querySelector('.card__edit-btn').addEventListener('click', e => {
    e.stopPropagation();
    openEditModal(el.dataset.id);
  });
  const noteBtn = el.querySelector('.card__note-btn');
  if (noteBtn) {
    noteBtn.addEventListener('pointerdown', e => e.stopPropagation());   // must not start a drag
    noteBtn.addEventListener('dblclick', e => e.stopPropagation());
    noteBtn.addEventListener('click', e => {
      e.stopPropagation();
      toggleNoteTip(noteBtn, el.dataset.id);
    });
  }
}

// ─── NOTE TOOLTIP ────────────────────────────────────────────────────────────
let noteTip = null;   // { el, btn, id } while a card's note is open

// Note text as DOM nodes: http(s):// and www. addresses become links that open in a new tab
const NOTE_URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"']+/gi;
function linkifyNote(text) {
  const nodes = [];
  let last = 0;
  for (const m of text.matchAll(NOTE_URL_RE)) {
    const url = m[0].replace(/[.,;:!?)\]}]+$/, '');   // trailing punctuation belongs to the sentence
    if (m.index > last) nodes.push(document.createTextNode(text.slice(last, m.index)));
    const a = document.createElement('a');
    a.href = /^www\./i.test(url) ? `https://${url}` : url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.textContent = url;
    nodes.push(a);
    last = m.index + url.length;
  }
  if (last < text.length) nodes.push(document.createTextNode(text.slice(last)));
  return nodes;
}
function toggleNoteTip(btn, id) {
  const open = noteTip && noteTip.id === id;
  closeNoteTip();
  if (open) return;
  const card = currentCards().find(c => c.id === id);
  if (!card?.note) return;
  const tip = document.createElement('div');
  tip.className = 'note-tip';
  tip.setAttribute('role', 'tooltip');
  tip.append(...linkifyNote(card.note));
  tip.addEventListener('click', e => { if (e.target.closest('a')) closeNoteTip(); });
  document.body.appendChild(tip);
  // Above the 🗒, right-aligned with it; below when there is no room above
  const r = btn.getBoundingClientRect(), t = tip.getBoundingClientRect();
  const left = Math.max(8, Math.min(r.right - t.width, innerWidth - t.width - 8));
  const top  = r.top - t.height - 6 >= 8 ? r.top - t.height - 6 : r.bottom + 6;
  tip.style.left = `${left}px`;
  tip.style.top  = `${top}px`;
  btn.setAttribute('aria-expanded', 'true');
  noteTip = { el: tip, btn, id };
}
function closeNoteTip() {
  if (!noteTip) return;
  noteTip.el.remove();
  noteTip.btn.setAttribute('aria-expanded', 'false');
  noteTip = null;
}
document.addEventListener('pointerdown', e => {
  if (noteTip && !e.target.closest('.note-tip, .card__note-btn')) closeNoteTip();
});
let _noteTipWidth = innerWidth;
addEventListener('resize', () => { if (innerWidth !== _noteTipWidth) { _noteTipWidth = innerWidth; closeNoteTip(); } });
document.addEventListener('scroll', closeNoteTip, true);

// Double-click (desktop), long-press (touch) or right-click: the card turns red and shows ✎ edit and ✕ delete
const LONG_PRESS_MS = 500;
let lastCardPointerType = 'mouse';
function armCard(id) {
  if (!canEdit()) return;
  if (deleteCardId === id) return;
  if (deleteCardId) dismissDelete();
  activateDelete(id);
}
function onCardDblClick(e) {
  if (e.target.closest('.card__actions')) return;
  if (lastCardPointerType === 'touch') return;   // on touch only a long-press enters edit mode
  armCard(e.currentTarget.dataset.id);
}
function onCardContext(e) {
  e.preventDefault();
  closeColorMenu();
  armCard(e.currentTarget.dataset.id);
}

// Does this press start a drag? nimble behaviors (a document listener) decides after this handler: here a press can veto it
// (armed card, another card armed, viewer) and a still long-press on touch arms the card.
function onCardDown(e) {
  if (e.target.closest('.card__actions'))  return;
  if (e.button === 2) return;   // right-click arms the card, it must not start a drag
  if (!e.isPrimary) return;     // a second finger must not hijack the gesture in progress
  const cardEl = e.currentTarget, id = cardEl.dataset.id;
  lastCardPointerType = e.pointerType;
  const veto = () => {   // this gesture only
    cardEl.setAttribute('data-no-drag', '');
    const clear = () => { if (id !== deleteCardId && canEdit()) cardEl.removeAttribute('data-no-drag'); ['pointerup', 'pointercancel'].forEach(t => document.removeEventListener(t, clear, true)); };
    ['pointerup', 'pointercancel'].forEach(t => document.addEventListener(t, clear, true));
  };
  if (!canEdit()) return;
  if (deleteCardId && deleteCardId !== id) { dismissDelete(); veto(); return; }
  if (deleteCardId === id) return;
  if (e.pointerType === 'touch') {
    // dragging on touch = hold briefly, then move; holding still arms the card
    const x = e.clientX, y = e.clientY;
    const stop = () => { clearTimeout(timer); document.removeEventListener('pointermove', onMove, true); document.removeEventListener('pointerup', stop, true); document.removeEventListener('pointercancel', stop, true); };
    const onMove = ev => { if (Math.hypot(ev.clientX - x, ev.clientY - y) > 6) stop(); };
    const timer = setTimeout(() => { stop(); if (NimbleUI.sortable.active()) return; armCard(id); }, LONG_PRESS_MS);
    document.addEventListener('pointermove', onMove, true);
    document.addEventListener('pointerup', stop, true);
    document.addEventListener('pointercancel', stop, true);
  }
}

// A card was dropped in a list (mouse, touch or keyboard): the kit already moved the element, now the data follows.
const CARD_LISTS = { 'archive-cards': 'archive', 'todo-cards': 'todo', 'inprogress-cards': 'inprogress', 'done-cards': 'done' };
document.addEventListener('nimble:sort', e => {
  const { item, to } = e.detail;
  const status = CARD_LISTS[to.id];
  if (!status || !item.classList.contains('card')) return;
  let next = item.nextElementSibling;
  while (next && !next.classList.contains('card')) next = next.nextElementSibling;
  moveOrReorderCard(item.dataset.id, status, next ? next.dataset.id : null);
});

function activateDelete(id) { 
  deleteCardId=id; 
  const armed = document.querySelector(`.card[data-id="${id}"]`);
  armed?.classList.add('delete-mode'); armed?.setAttribute('data-no-drag', ''); 
}

function dismissDelete() { 
  if(!deleteCardId)return; 
  const was = document.querySelector(`.card[data-id="${deleteCardId}"]`);
  was?.classList.remove('delete-mode'); if (canEdit()) was?.removeAttribute('data-no-drag'); 
  deleteCardId=null; 
}

document.addEventListener('pointerdown', e => {
  if (deleteCardId) {
    const card = e.target.closest('.card');
    if (!card || card.dataset.id !== deleteCardId) dismissDelete();
  }
});

// ─── SHELF EXPAND ─────────────────────────────────────────────────────────────
q('#archive-toggle').addEventListener('click', ()=>{
  archiveExpanded = !archiveExpanded;
  q('#archive-bar').classList.toggle('expanded', archiveExpanded);
  const hint = q('#archive-bar .shelf__hint');
  if (hint) hint.textContent = archiveExpanded ? 'click to collapse' : 'click to expand';
  renderBoard();
});
q('#done-toggle').addEventListener('click', () => {
  doneExpanded = !doneExpanded;
  q('#done-bar').classList.toggle('expanded', doneExpanded);
  document.body.classList.toggle('done-expanded', doneExpanded);
  const hint = q('#done-bar .shelf__hint');
  if (hint) hint.textContent = doneExpanded ? 'click to collapse' : 'click to expand';
  renderBoard();
});

// Clear the Done shelf in one go (only the cards the owner filter shows)
function deleteAllDone() {
  if (!requireEdit()) return;
  const cb = currentBoard();
  const ids = new Set((cb?.cards || []).filter(c => c.status === 'done' && isCardVisible(c)).map(c => c.id));
  if (!ids.size) { showToast('No done cards to delete', 'info'); return; }
  if (!confirm(
    `Delete ${ids.size} done card(s) from “${cb.name}”?\n\n` +
    'Tip: export a report first to keep a record — this can’t be undone.'
  )) return;
  const els = [...document.querySelectorAll('#done-cards .card')];
  els.forEach((el, i) => {
    el.style.transition = `transform .25s ease ${i * 25}ms, opacity .25s ease ${i * 25}ms`;
    el.style.transform  = 'scale(0.7)';
    el.style.opacity    = '0';
  });
  launchConfetti();
  setTimeout(launchConfetti, 250);
  setTimeout(() => {
    cb.cards = cb.cards.filter(c => !ids.has(c.id));
    tombstone(cb, ids);
    onDataChanged();
    renderOwnerFilterChips();
    renderBoard();
    showToast(`${ids.size} done card(s) cleared — nice week!`, 'success');
  }, 250 + Math.min(els.length, 20) * 25);
}

q('#done-report-btn').addEventListener('click', e => { e.stopPropagation(); exportReport('md'); });
q('#done-pdf-btn').addEventListener('click', e => { e.stopPropagation(); exportReport('pdf'); });
q('#done-clear-btn').addEventListener('click', e => { e.stopPropagation(); deleteAllDone(); });

// ─── QUICK-WINS MATRIX ────────────────────────────────────────────────────────
// Impact on the Y axis (high at the top = priority), effort on the X axis (low on the left). Inside each
// quadrant cards run left → right: no due date first, then the nearest due date, then the furthest.
const LS_VIEW = 'taskboards-view';
const STATUS_LABEL = { todo: 'To do', inprogress: 'In progress', archive: 'Archive' };
let matrixView = false;
try { matrixView = localStorage.getItem(LS_VIEW) === 'matrix'; } catch {}

function matrixOrder(a, b) {
  if (!a.dueDate !== !b.dueDate) return a.dueDate ? 1 : -1;
  if (a.dueDate !== b.dueDate) return a.dueDate < b.dueDate ? -1 : 1;
  return (a.sortOrder ?? a.createdAt) - (b.sortOrder ?? b.createdAt);
}

function buildMatrixCard(card) {
  const el = document.createElement('div');
  el.className = `mcard mcard--${card.status}`;
  el.dataset.id = card.id;
  el.title = `${STATUS_LABEL[card.status] || ''} — click to edit`;
  el.innerHTML = `
    <h3 class="card__title">${esc(card.title)}</h3>
    <div class="card__meta">
      ${card.owner ? `<span class="card__owner">${esc(card.owner)}</span>` : '<span></span>'}
      ${card.dueDate ? `<span class="card__date ${getDateCls(card.dueDate)}">${fmtDate(card.dueDate)}</span>` : ''}
    </div>`;
  return el;
}

function renderMatrix(cards) {
  document.body.classList.toggle('matrix-view', matrixView);
  q('#matrix-btn').classList.toggle('active', matrixView);
  q('#matrix-btn').title = matrixView ? 'Back to the board' : 'Quick-wins matrix';
  if (!matrixView) return;
  const buckets = { 'high-low': [], 'high-high': [], 'low-low': [], 'low-high': [], unrated: [] };
  cards.forEach(c => {
    if (c.effort && c.impact) buckets[`${c.impact}-${c.effort}`].push(c);
    else buckets.unrated.push(c);
  });
  Object.entries(buckets).forEach(([key, list]) => {
    q(`#mx-${key}`).replaceChildren(...list.sort(matrixOrder).map(buildMatrixCard));
    q(`#mx-${key}-count`).textContent = list.length;
  });
  q('#matrix-unrated').hidden = buckets.unrated.length === 0;
}

q('#matrix-btn').addEventListener('click', () => {
  matrixView = !matrixView;
  try { localStorage.setItem(LS_VIEW, matrixView ? 'matrix' : 'board'); } catch {}
  renderBoard();
});
q('#matrix').addEventListener('click', e => {
  const el = e.target.closest('.mcard');
  if (el) openEditModal(el.dataset.id);
});

// ─── CARD MODAL ───────────────────────────────────────────────────────────────
q('#fab').addEventListener('click', () => openModal());
// Clicking outside the card modal doesn't close it — only ✕ (or Esc) and Save/Create do
q('#modal').querySelectorAll('.modal__toggle-btn').forEach(btn=>{
  btn.addEventListener('click', ()=>{
    q('#modal').querySelectorAll('.modal__toggle-btn').forEach(b=>b.classList.remove('active'));
    btn.classList.add('active'); selectedColumn=btn.dataset.col;
  });
});
// Effort / impact: low | high; clicking the active one clears it
function syncLevelToggles() {
  q('#modal').querySelectorAll('.modal__level-btn').forEach(b => {
    const cur = b.dataset.axis === 'effort' ? selectedEffort : selectedImpact;
    b.classList.toggle('active', b.dataset.level === cur);
  });
}
q('#modal').querySelectorAll('.modal__level-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const val = btn.classList.contains('active') ? '' : btn.dataset.level;
    if (btn.dataset.axis === 'effort') selectedEffort = val; else selectedImpact = val;
    syncLevelToggles();
  });
});
q('#modal-submit').addEventListener('click', submitCard);
q('#note-toggle').addEventListener('click', () => {
  const show = q('#input-note').hidden;
  showNoteField(show);
  if (show) q('#input-note').focus();
});
// Enter saves and closes. Shift+Enter saves a NEW card and straight away opens another one (chained creation).
// preventDefault: closing the dialog moves focus back to the + button, and the pending Enter would otherwise "click" it.
q('#input-title').addEventListener('keydown', e=>{
  if (e.key==='Enter') {
    e.preventDefault(); e.stopPropagation();
    const creating = !editingCardId;
    if (submitCard() && e.shiftKey && creating) openModal();
  }
  if (e.key==='Escape') closeModal();
});

let editingCardId = null;   // set while the card modal is editing an existing card

function setModalMode(editing) {
  q('#modal-title').textContent  = editing ? 'EDIT CARD' : 'NEW CARD';
  q('#modal-submit').textContent = editing ? 'SAVE CHANGES →' : 'CREATE CARD →';
  q('#modal-col-label').textContent = editing ? 'COLUMN' : 'STARTING COLUMN';
}
function syncColumnToggle() {
  q('#modal').querySelectorAll('.modal__toggle-btn').forEach(b => b.classList.toggle('active', b.dataset.col === selectedColumn));
}

function openModal() {
  if (!requireEdit()) return;
  editingCardId = null;
  setModalMode(false);
  q('#modal-col-field').hidden = false;
  NimbleUI.dialog.open(q('#modal-overlay'));
  q('#input-title').value=''; q('#input-owner').value=''; q('#input-date').value='';
  setNoteField('');
  selectedColumn='todo';
  selectedEffort=''; selectedImpact='';
  syncColumnToggle();
  syncLevelToggles();
  refreshOwnerUI();
  setTimeout(()=>q('#input-title').focus(), 80);
}

// Same form as "new card", filled in with the card's current values
function openEditModal(id) {
  if (!requireEdit()) return;
  const card = currentCards().find(c => c.id === id);
  if (!card) return;
  dismissDelete();
  editingCardId = id;
  setModalMode(true);
  NimbleUI.dialog.open(q('#modal-overlay'));
  q('#input-title').value = card.title;
  q('#input-owner').value = card.owner || '';
  q('#input-date').value  = card.dueDate || '';
  setNoteField(card.note || '');
  // Only To Do / In Progress can be switched here; Archive and Done cards keep their place
  const movable = card.status === 'todo' || card.status === 'inprogress';
  q('#modal-col-field').hidden = !movable;
  selectedColumn = card.status;
  selectedEffort = card.effort || ''; selectedImpact = card.impact || '';
  syncColumnToggle();
  syncLevelToggles();
  refreshOwnerUI();
  setTimeout(() => { const t = q('#input-title'); t.focus(); t.select(); }, 80);
}

// The note textarea stays folded behind the 🗒 button until it is opened or the card has a note
function setNoteField(note) {
  q('#input-note').value = note;
  showNoteField(!!note);
}
function showNoteField(show) {
  q('#input-note').hidden = !show;
  q('#note-toggle').setAttribute('aria-expanded', String(show));
  q('#note-toggle-label').textContent = show ? 'NOTE' : 'ADD NOTE';
}

function closeModal() { NimbleUI.dialog.close(q('#modal-overlay')); }
q('#modal-overlay').addEventListener('nimble:dialogclose', () => { editingCardId = null; });   // also Esc, backdrop and ✕

function updateCard(id, { title, owner, dueDate, note, status, effort = '', impact = '' }) {
  if (!requireEdit()) return;
  const card = currentCards().find(c => c.id === id);
  if (!card) return;
  card.updatedAt = Date.now();
  card.title   = title.trim();
  card.owner   = owner.trim();
  card.dueDate = dueDate;
  if (note.trim()) card.note = note.trim(); else delete card.note;
  if (effort) card.effort = effort; else delete card.effort;
  if (impact) card.impact = impact; else delete card.impact;
  const movable = card.status === 'todo' || card.status === 'inprogress';
  if (movable && status !== card.status) {
    moveOrReorderCard(id, status, null);   // joins the end of the other column (also saves + re-renders)
  } else {
    onDataChanged();
    renderBoard();
  }
  renderOwnerFilterChips();
  showToast('Card updated', 'success');
}

function submitCard() {
  const title=q('#input-title').value.trim();
  if (!title) { shakeEl(q('#input-title')); return false; }
  const note = q('#input-note').value;
  if (editingCardId) updateCard(editingCardId, { title, owner: q('#input-owner').value, dueDate: q('#input-date').value, note, status: selectedColumn, effort: selectedEffort, impact: selectedImpact });
  else createCard(title, q('#input-owner').value, q('#input-date').value, selectedColumn, note, selectedEffort, selectedImpact);
  closeModal();
  return true;
}
function shakeEl(el) { el.style.animation='none'; requestAnimationFrame(()=>{ el.style.animation='delete-shake .35s ease'; }); }

// ─── HELP MODAL ───────────────────────────────────────────────────────────────
q('#help-btn').addEventListener('click',  ()=>NimbleUI.dialog.open(q('#help-overlay')));
q('#help-menu-btn').addEventListener('click', ()=>NimbleUI.dialog.open(q('#help-overlay')));
q('#install-menu-btn').addEventListener('click', ()=>q('#install-btn').click());

// ─── THEME ────────────────────────────────────────────────────────────────────
function initTheme() { paintTheme(document.documentElement.getAttribute('data-theme')); }
// nimble/theme.js owns the preference (auto | light | dark, key taskboards-theme) and fires nimble:theme; this repaints the app's own bits
function paintTheme(theme) {
  q('#theme-icon').innerHTML = theme==='dark' ? ICON_SUN : ICON_MOON;   // same icons as Roadmaps: the icon offers the other theme
  q('#theme-menu-icon').innerHTML = theme==='dark' ? ICON_SUN : ICON_MOON;
  q('#theme-menu-label').textContent = theme==='dark' ? 'Light theme' : 'Dark theme';
  const mc=document.querySelector('meta[name="theme-color"]');
  // browser chrome follows the theme's own background, so light and dark stay consistent
  if(mc) mc.setAttribute('content', getComputedStyle(document.documentElement).getPropertyValue('--f-bg1').trim() || (theme==='dark' ? '#18181b' : '#ffffff'));
}
document.addEventListener('nimble:theme', e => paintTheme(e.detail.theme));
function toggleTheme(origin) {
  NimbleTheme.set(document.documentElement.getAttribute('data-theme')==='dark' ? 'light' : 'dark');
  burstParticles(origin);
}
q('#theme-btn').addEventListener('click', ()=>toggleTheme(q('#theme-btn')));
q('#theme-menu-btn').addEventListener('click', ()=>toggleTheme(q('#user-pill')));

// ─── CONFETTI ────────────────────────────────────────────────────────────────
const CONFETTI_COLORS = ['#fb923c','#f0c040','#fbbf24','#f97316','#fdba74','#fcd34d','#fed7aa'];

function launchConfetti() {
  const layer=q('#confetti-layer');
  const originX=window.innerWidth*0.5, originY=window.innerHeight*0.92;
  for (let i=0; i<45; i++) {
    const p=document.createElement('div'); p.className='confetti-piece';
    const color=CONFETTI_COLORS[Math.floor(Math.random()*CONFETTI_COLORS.length)];
    const size=5+Math.random()*9;
    const angle=(-160+Math.random()*140)*(Math.PI/180);
    const dist=80+Math.random()*280;
    const tx=Math.cos(angle)*dist, ty=Math.sin(angle)*dist;
    const dur=0.7+Math.random()*0.8;
    const rot=(Math.random()>.5?1:-1)*(360+Math.random()*720);
    const shape=Math.random();
    p.style.cssText=`left:${originX+(Math.random()-.5)*60}px;top:${originY}px;width:${size}px;height:${shape<.33?size:size*.4}px;background:${color};border-radius:${shape<.33?'50%':shape<.66?'1px':'50% 0'};--tx:${tx}px;--ty:${ty}px;--rot:${rot}deg;animation-duration:${dur}s;animation-delay:${i*.018}s;`;
    layer.appendChild(p);
    p.addEventListener('animationend', ()=>p.remove(), {once:true});
  }
}

function burstParticles(el) {
  const r=el.getBoundingClientRect(), cx=r.left+r.width/2, cy=r.top+r.height/2;
  const layer=q('#confetti-layer');
  for (let i=0; i<10; i++) {
    const p=document.createElement('div'); p.className='confetti-piece';
    const angle=(i/10)*Math.PI*2, dist=30+Math.random()*50;
    p.style.cssText=`left:${cx}px;top:${cy}px;width:5px;height:5px;background:${CONFETTI_COLORS[i%CONFETTI_COLORS.length]};border-radius:50%;--tx:${Math.cos(angle)*dist}px;--ty:${Math.sin(angle)*dist}px;--rot:${Math.random()*360}deg;animation-duration:.55s;animation-delay:${i*.03}s;`;
    layer.appendChild(p);
    p.addEventListener('animationend', ()=>p.remove(), {once:true});
  }
}

// ─── FLOATING PARTICLES ──────────────────────────────────────────────────────
const FLOAT_CHARS=['✦','◆','●','◈','○','◑','✓','◇','▲','△','◻','✧'];
function spawnParticle() {
  const el=document.createElement('span'); el.className='particle';
  el.textContent=FLOAT_CHARS[Math.floor(Math.random()*FLOAT_CHARS.length)];
  el.style.left=Math.random()*100+'vw';
  el.style.bottom='-20px';
  const dur=18+Math.random()*22, size=10+Math.random()*10;
  el.style.fontSize=size+'px';
  el.style.animationDuration=dur+'s';
  el.style.animationDelay=(Math.random()*-dur)+'s';
  el.style.color=CONFETTI_COLORS[Math.floor(Math.random()*CONFETTI_COLORS.length)];
  q('#particles').appendChild(el);
  setTimeout(()=>el.remove(), (dur+2)*1000);
}
for(let i=0;i<10;i++) spawnParticle();
setInterval(spawnParticle, 3000);

// ─── KEYBOARD ────────────────────────────────────────────────────────────────
document.addEventListener('keydown', e=>{
  if (e.key==='Escape') {
    if (noteTip) { closeNoteTip(); return; }
    // dialogs close themselves (nimble behaviors: Esc, backdrop, focus trap)
    dismissDelete();
  }
  if ((e.ctrlKey||e.metaKey) && e.key==='Enter') openModal();
});

// ─── SERVICE WORKER ──────────────────────────────────────────────────────────
if ('serviceWorker' in navigator) {
  // Cache-bust the registration URL on every version bump — some hosts
  // (e.g. GitHub Pages) cache sw.js itself for a few minutes, which would
  // otherwise hide new deploys from reg.update() until that cache expires.
  navigator.serviceWorker.register(`./sw.js?v=${APP_VERSION}`).then(reg => {
    // Force check for updates immediately so new assets are served
    reg.update().catch(() => {});
  }).catch(() => {});

  // A new worker takes over when a release is deployed. Reloading the moment that happens made the
  // page flash — and the very first visit reloaded itself too, because the first install also
  // "changes" the controller. So: nothing to do on a first install (nothing is stale yet); for an
  // update, apply it quietly the next time the tab is hidden. Unsaved edits are already persisted
  // locally and reconciled on the next start, so the reload is safe.
  const hadController = !!navigator.serviceWorker.controller;
  let updateReady = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController) updateReady = true; });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && updateReady) window.location.reload();
  });
}

// ─── MONCO MODE: boot, session, project strip, increment ─────────────────────
// The Casca holds the full session; this tab only gets an access token (in the #hash, kept in sessionStorage)
// and goes back to the Casca (?ir=taskboards) for a new one when it is about to expire — never with unsaved edits.
const UUID_RE   = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MONCO_ROT = { 'gravado': 'Saved to project', 'por-gravar': 'Unsaved…', 'a-gravar': 'Saving…', 'conflito': 'Conflict', 'erro': 'Not saved' };
const MONCO_SYNC = { 'gravado': 'synced', 'por-gravar': 'syncing', 'a-gravar': 'syncing', 'conflito': 'error', 'erro': 'error' };
const TIPO_ROT  = { incremento: 'Increment', idear: 'Ideation', livre: 'Free board' };
const TIPO_HINT = {
  incremento: 'A board for one roadmap feature, with a goal and 1–2 weeks. Veredicto tests its hypotheses and decides: persevere, adjust or kill.',
  idear: 'A board for discovery work (Double Diamond cards). Not an increment.',
  livre: 'Any other board. Not an increment.'
};

function mk(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

function moncoUrlCasca() { return monco.casca + '/app#/p/' + encodeURIComponent(monco.id) + '/apps'; }

const moncoSalvo = {};
function moncoArmazem() {
  try { const s = window.sessionStorage; s.setItem('mb-teste', '1'); s.removeItem('mb-teste'); return s; }
  catch { return { getItem: k => (k in moncoSalvo ? moncoSalvo[k] : null), setItem: (k, v) => { moncoSalvo[k] = String(v); }, removeItem: k => { delete moncoSalvo[k]; } }; }
}

// The gate doubles as the "opening / can't open" screen: no Google buttons in monco mode
function moncoGate(title, msg, withCasca) {
  q('.auth-gate__title').textContent = title;
  q('.auth-gate__sub').textContent = msg || '';
  q('#gate-login-btn').hidden = true;
  q('#gate-switch-btn').hidden = true;
  setGateStatus('');
  let a = q('#gate-casca');
  if (!a) {
    a = mk('a', 'login-btn login-btn--gate', 'Back to the Casca');
    a.id = 'gate-casca';
    q('#gate-status').before(a);
  }
  a.href = moncoUrlCasca();
  a.hidden = !withCasca;
  showAuthGate();
}

// One jump to the Casca per attempt: back without a session within 15 s → say so (no redirect loop)
function moncoPedirSessao(motivo) {
  const arm = monco.armazem, agora = Date.now(), ult = Number(arm.getItem('mb-ir') || 0);
  if (agora - ult < 15000) return moncoGate('Can’t open the project', (motivo ? motivo + ' ' : '') + 'Couldn’t get the session from the Casca — open the project there and try again.', true);
  arm.setItem('mb-ir', String(agora));
  const tema = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
  location.replace(monco.casca + '/app?ir=taskboards&projecto=' + encodeURIComponent(monco.id) + '&tema=' + tema);
}

// Renew before the access token expires, only when nothing is waiting to be saved
let moncoVigia = null;
function moncoVigiar() {
  if (moncoVigia || !monco.supa.soAcesso()) return;
  moncoVigia = setInterval(() => {
    if (monco.supa.expiraEm() > 120000) return;
    if (monco.store?.porGravar()) return;
    moncoPedirSessao('');
  }, 15000);
}

function moncoChanged() {
  try { monco.armazem.setItem('tb-monco-board-' + monco.id, currentBoardId || ''); } catch {}
  if (monco.store && !monco.soLeitura) monco.store.escrever(boards);
}

function moncoAdoptar(novo) {
  boards = novo.length ? novo : [defaultBoard()];
  if (!boards.find(b => b.id === currentBoardId)) currentBoardId = boards[0].id;
  tabPage = Math.min(tabPage, Math.floor((boards.length - 1) / dynamicTabsPerPage));
  renderTabs();
  renderOwnerFilterChips();
  renderBoard();
}

function renderMoncoEstado(e) {
  if (!monco?.store) return;
  e = e || monco.store.estado();
  if (monco.soLeitura) setSyncStatus('', 'View only');
  else setSyncStatus(MONCO_SYNC[e.fase], MONCO_ROT[e.fase] + (e.fase === 'gravado' && e.versao ? ` · v${e.versao}` : ''));
  const b = q('#monco-aviso');
  b.textContent = '';
  const acoes = btns => { const d = mk('div', 'monco-banner__actions'); btns.forEach(x => d.appendChild(x)); return d; };
  const botao = (texto, primario, fn) => { const x = mk('button', 'monco-banner__btn' + (primario ? ' monco-banner__btn--primary' : ''), texto); x.type = 'button'; x.addEventListener('click', fn); return x; };
  if (e.conflito) {
    const c = e.conflito, u = monco.supa.utilizador();
    const quem = u && c.por === u.id ? 'You saved from another tab or browser' : `${c.nome || '…'} saved`;
    b.appendChild(mk('p', null, `${quem} ${moncoHa(c.em)} (version ${c.versao}) after you opened the project. Your changes are not saved yet.`));
    b.appendChild(acoes([
      botao('Use their version', false, () => { moncoAdoptar(monco.store.usarDeles()); showToast(`Version ${monco.store.estado().versao} loaded`, 'info'); }),
      botao('Save over it', true, () => monco.store.gravarPorCima())
    ]));
  } else if (e.erro) {
    b.appendChild(mk('p', null, 'Couldn’t save to the project: ' + e.erro));
    b.appendChild(acoes([botao('Try again', true, () => monco.store.gravarJa())]));
  } else if (monco.soLeitura) {
    b.appendChild(mk('p', null, e.acesso === 'leitor' ? 'View only: you are a reader in this project.' : 'View only: your access to this project doesn’t include Taskboards.'));
  }
  b.hidden = !b.firstChild;
}

function moncoHa(iso) {
  const t = Date.parse(iso);
  if (isNaN(t)) return '';
  const min = Math.round((Date.now() - t) / 60000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  if (min < 60 * 24) return `${Math.round(min / 60)} h ago`;
  return 'on ' + new Date(t).toLocaleDateString();
}

function moncoData(iso) {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

// The strip under the top bar: type of the current board, its goal, dates and roadmap feature
function renderMoncoInc() {
  const box = q('#monco-inc');
  if (!box) return;
  box.textContent = '';
  const b = currentBoard();
  if (!b || !monco.store) return;
  const tipo = b.tipo || 'livre';
  box.appendChild(mk('span', 'chip ' + (tipo === 'incremento' ? 'chip--info' : 'chip--muted'), TIPO_ROT[tipo]));
  if (tipo === 'incremento') {
    if (b.objectivo) box.appendChild(mk('span', 'monco-strip__goal', b.objectivo));
    const datas = [b.inicio, b.fim].filter(Boolean).map(moncoData).join(' → ');
    if (datas) box.appendChild(mk('span', 'monco-strip__dates', datas));
    if (b.feature) {
      const f = monco.store.features().find(x => x.id === b.feature);
      box.appendChild(mk('span', 'monco-strip__feat' + (f ? '' : ' monco-strip__feat--lost'), f ? '◆ ' + f.title : '◆ lost link to the roadmap'));
    }
  }
  if (!monco.soLeitura) {
    const btn = mk('button', 'monco-strip__edit', tipo === 'incremento' ? 'Edit' : tipo === 'livre' ? 'Make it an increment' : 'Change type');
    btn.type = 'button';
    btn.addEventListener('click', openIncModal);
    box.appendChild(btn);
  }
}

// ── increment dialog ──
let incTipo = 'incremento';
const isoDia = d => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;

function paintIncTipo() {
  q('#inc-tipo').querySelectorAll('[data-tipo]').forEach(x => x.classList.toggle('active', x.dataset.tipo === incTipo));
  document.querySelectorAll('#inc-modal [data-so-inc]').forEach(x => { x.hidden = incTipo !== 'incremento'; });
  q('#inc-tipo-hint').textContent = TIPO_HINT[incTipo];
  if (incTipo === 'incremento' && !q('#inc-inicio').value && !q('#inc-fim').value) {
    const hoje = new Date(), fim = new Date();
    fim.setDate(hoje.getDate() + 13);   // two weeks by default
    q('#inc-inicio').value = isoDia(hoje);
    q('#inc-fim').value = isoDia(fim);
  }
}

function openIncModal() {
  if (boardsLocked()) return;
  const b = currentBoard();
  incTipo = b.tipo && b.tipo !== 'livre' ? b.tipo : 'incremento';
  q('#inc-objectivo').value = b.objectivo || '';
  q('#inc-inicio').value = b.inicio || '';
  q('#inc-fim').value = b.fim || '';
  q('#inc-erro').textContent = '';
  const sel = q('#inc-feature');
  sel.textContent = '';
  const feats = monco.store.features();
  sel.appendChild(new Option(feats.length ? '— none —' : '— no features in the project roadmap yet —', ''));
  const COL = { now: 'Now', next: 'Next', later: 'Later', shipped: 'Shipped' };
  feats.forEach(f => sel.appendChild(new Option(`${f.title} · ${COL[f.coluna]}`, f.id)));
  if (b.feature && !feats.some(f => f.id === b.feature)) sel.appendChild(new Option('Lost link (feature no longer in the roadmap)', b.feature));
  sel.value = b.feature || '';
  paintIncTipo();
  NimbleUI.dialog.open(q('#inc-overlay'));
}

function saveIncModal() {
  const b = currentBoard();
  if (!b || boardsLocked()) return;
  const erro = q('#inc-erro');
  const objectivo = q('#inc-objectivo').value.trim();
  const inicio = q('#inc-inicio').value, fim = q('#inc-fim').value;
  if (incTipo === 'incremento') {
    if (!objectivo) { erro.textContent = 'An increment needs a goal.'; q('#inc-objectivo').focus(); return; }
    if (inicio && fim && fim < inicio) { erro.textContent = 'The end can’t be before the start.'; return; }
  }
  b.tipo = incTipo;
  ['objectivo', 'inicio', 'fim', 'feature'].forEach(k => delete b[k]);
  if (incTipo === 'incremento') {
    b.objectivo = objectivo.slice(0, 300);
    if (inicio) b.inicio = inicio;
    if (fim) b.fim = fim;
    if (q('#inc-feature').value) b.feature = q('#inc-feature').value;
  }
  onDataChanged();
  renderBoard();
  NimbleUI.dialog.close(q('#inc-overlay'));
  showToast(incTipo === 'incremento' ? 'Increment saved — Veredicto can link hypotheses to it' : `Board type: ${TIPO_ROT[incTipo]}`, 'success');
}

q('#inc-tipo').addEventListener('click', e => {
  const t = e.target.closest('[data-tipo]');
  if (t) { incTipo = t.dataset.tipo; q('#inc-erro').textContent = ''; paintIncTipo(); }
});
q('#inc-submit').addEventListener('click', saveIncModal);
q('#inc-objectivo').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); saveIncModal(); } });

// The account pill shows the monco account; its menu keeps reports and the standalone export
function moncoPill() {
  const u = monco.supa.utilizador();
  q('#user-pill').classList.remove('hidden');
  q('#user-avatar').hidden = true;
  q('#user-name').textContent = (u?.email || '').split('@')[0] || 'monco';
  q('#user-email-menu').textContent = (u?.email || '') + ' · ' + monco.nome;
  q('#import-btn').hidden = true;
  q('#export-btn').textContent = 'Export for standalone Taskboards (.json)';
  q('#logout-btn').textContent = 'Back to the Casca';
}

function moncoAbrir() {
  const s = TBMonco.store(monco.supa, monco.id);
  s.abrir().then(info => {
    monco.store = s;
    monco.nome = info.nome;
    monco.soLeitura = !info.podeEscrever;
    boards = s.ler();
    if (!boards.length) boards = [defaultBoard()];   // shown, saved only once something is edited
    let cur = null;
    try { cur = monco.armazem.getItem('tb-monco-board-' + monco.id); } catch {}
    currentBoardId = boards.find(b => b.id === cur) ? cur : boards[0].id;
    tabPage = 0;
    q('#monco-strip').hidden = false;
    q('#monco-nome').textContent = info.nome;
    MoncoBarra.montar(q('#mb'), { atual: 'taskboards', cascaUrl: monco.casca, projecto: monco.id });
    moncoPill();
    document.title = info.nome + ' · Taskboards';
    s.aoEstado(renderMoncoEstado);
    s.aoMudar((novo, i) => { moncoAdoptar(novo); if (i?.nome) showToast(`Version ${i.versao} loaded — saved by ${i.nome}`, 'info'); });
    hideAuthGate();
    renderTabs();
    renderOwnerFilterChips();
    renderBoard();
    renderMoncoEstado();
    moncoVigiar();
  }, e => {
    if (e && e.status === 401) return moncoPedirSessao('The session expired.');
    moncoGate('Can’t open the project', e?.message || 'unknown error', true);
  });
}

function iniciarMonco() {
  const cfg = (window.TASKBOARDS_CONFIG || {}).MONCO || {};
  monco = { supa: null, store: null, id: String(MONCO_PROJECTO).toLowerCase(), casca: String(cfg.cascaUrl || 'https://nimble.monco.io').replace(/\/+$/, ''), nome: '', soLeitura: true, armazem: moncoArmazem() };
  document.body.classList.add('monco');
  boards = [defaultBoard()];
  currentBoardId = boards[0].id;
  moncoGate('Opening the project…', '', false);
  if (!UUID_RE.test(monco.id)) return moncoGate('Can’t open the project', 'The address doesn’t carry a valid project.', true);
  if (!cfg.supabaseUrl || !window.Supa || !window.TBMonco) return moncoGate('Can’t open the project', 'The monco configuration is missing.', true);
  monco.supa = Supa.criar({ url: cfg.supabaseUrl, key: cfg.supabaseKey, storage: monco.armazem });
  const tema = monco.supa.lerTema(location.hash);
  if (tema) NimbleTheme.set(tema);   // follows the Casca's theme
  const limparHash = () => history.replaceState(null, '', location.pathname + location.search);
  const temHash = !!monco.supa.lerHash(location.hash);
  const passo = temHash ? monco.supa.entrarComHash(location.hash).then(() => { monco.armazem.removeItem('mb-ir'); limparHash(); }) : Promise.resolve();
  passo.then(() => {
    if (!monco.supa.utilizador()) return moncoPedirSessao('');
    moncoAbrir();
  }, e => { limparHash(); moncoGate('Can’t open the project', 'The session from the Casca failed: ' + e.message, true); });
  window.addEventListener('beforeunload', ev => {
    if (monco.store?.porGravar()) { monco.store.gravarJa(); ev.preventDefault(); ev.returnValue = ''; }
  });
}

// ─── INIT ────────────────────────────────────────────────────────────────────
initTheme();
createSkeletonLoader();
selectedOwners = loadSelectedOwners(); // Load saved filter preferences
if (MONCO_PROJECTO) {
  iniciarMonco();                      // project boards: no Google, no Drive, no localStorage boards
} else {
  captureTeamInvite();                 // ?team=<fileId> from an invitation email: remembered until sign-in is done
  boards = loadFromLocal();
  currentBoardId = localStorage.getItem(LS_CURRENT) || boards[0]?.id;
  if (!boards.find(b=>b.id===currentBoardId)) currentBoardId = boards[0]?.id;

  renderTabs();
  renderOwnerFilterChips();
  renderBoard();
  initGSI();
}

// ─── PWA INSTALL BUTTON ──────────────────────────────────────────────────────
(function initInstallBtn() {
  const btn = document.getElementById('install-btn');
  if (!btn) return;

  // Already installed — don't show
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches
    || window.navigator.standalone === true;
  if (isStandalone) return;

  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) && !window.MSStream;
  let deferredPrompt = null;

  function showBtn() { btn.style.display = ''; }
  function hideBtn()  { btn.style.display = 'none'; }

  if (isIOS) {
    // iOS Safari: no native prompt — show button with instructions
    btn.title = 'Install app';
    showBtn();
    btn.addEventListener('click', () => {
      alert('To install on iOS:\n\n1. Tap the Share button (□↑) in Safari\n2. Tap "Add to Home Screen"\n3. Tap "Add"');
    });
  } else {
    // Chrome / Edge / Android: native install prompt
    window.addEventListener('beforeinstallprompt', e => {
      e.preventDefault();
      deferredPrompt = e;
      showBtn();
    });

    btn.addEventListener('click', async () => {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      deferredPrompt = null;
      if (outcome === 'accepted') hideBtn();
    });

    window.addEventListener('appinstalled', hideBtn);
  }
})();
