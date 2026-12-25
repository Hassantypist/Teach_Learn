import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';

/* ===================== PASTE YOUR VALUES HERE ===================== */
const SUPABASE_URL = 'https://bvqxxksrzjqefeysystc.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_uicdqGyNLqa8fsn1dYS7ZA_NfOI4iqq'; // anon / publishable key. NEVER service_role
/* ================================================================== */

// Optional: also keep the "waiting for code" marker (email + time) in a cookie.
// Never holds a password or token. The browser sends cookies to the web host.
const MIRROR_PENDING_COOKIE = false;

const PENDING_KEY = 'tl.pendingOtp';
const PENDING_TTL = 10 * 60 * 1000;
const RESEND_MS = 60 * 1000;
const FIELDS = ['role', 'full_name', 'subject', 'rate', 'mode', 'city', 'bio', 'contact'];

// Read before the client consumes the URL (email confirmation redirect)
const CONFIRMED_REDIRECT = /type=signup/.test(location.hash + location.search);

const state = {
  session: null, user: null, profile: null,
  listings: [], usernames: new Map(),
  filter: 'all', loading: false, loadError: '',
  editingId: null, deletingId: null,
  postAfterLogin: false, timer: null, profileRequest: 0
};

let db;

/* ---------------------------- Helpers ---------------------------- */

const $ = (id) => document.getElementById(id);
const setText = (id, text) => { const n = $(id); if (n) n.textContent = text; };
const setHidden = (id, hidden) => { const n = $(id); if (n) n.hidden = hidden; };
const openModal = (d) => { if (d && !d.open) d.showModal(); };
const closeModal = (d) => { if (d && d.open) d.close(); };

function el(tag, className = '', text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text; // never innerHTML for user data
  return node;
}

function toast(message, isError = false) {
  let box = $('toasts');
  if (!box) {
    box = el('div', 'toasts');
    box.id = 'toasts';
    box.setAttribute('popover', 'manual');
    box.setAttribute('aria-live', 'polite');
    document.body.append(box);
  }
  const item = el('div', 'toast' + (isError ? ' error-toast' : ''), message);
  box.append(item);
  if (box.showPopover) { // re-open so it sits above any modal
    if (box.matches(':popover-open')) box.hidePopover();
    box.showPopover();
  }
  setTimeout(() => {
    item.remove();
    if (!box.children.length && box.hidePopover && box.matches(':popover-open')) box.hidePopover();
  }, 4000);
}

function friendly(error) {
  const msg = error?.message || '';
  if (!navigator.onLine || /fetch|network/i.test(msg)) return 'Network error. Check your connection.';
  if (/invalid api key|no api key/i.test(msg)) return 'Invalid Supabase key. Check the top of app.js.';
  if (/invalid login/i.test(msg)) return 'Wrong username/email or password.';
  if (/email not confirmed/i.test(msg)) return 'Confirm your email first using the link we sent you.';
  if (/expired|token.*invalid|invalid.*(token|otp)/i.test(msg)) return 'That code is wrong or has expired.';
  if (/rate limit|security purposes|too many/i.test(msg)) return 'Too many attempts. Please wait and try again.';
  if (/database error saving new user/i.test(msg)) return 'Could not create the account. The username may be taken.';
  if (/row-level security|permission denied/i.test(msg)) return "You don't have permission to do that.";
  return msg || 'Something went wrong.';
}

// Disables the button, shows a spinner and catches every error
async function run(button, errorId, task) {
  if (button?.disabled) return;
  if (button) { button.disabled = true; button.classList.add('loading'); }
  if (errorId) setText(errorId, '');
  try {
    await task();
  } catch (error) {
    console.error(error);
    if (errorId && $(errorId)) setText(errorId, friendly(error));
    else toast(friendly(error), true);
  } finally {
    if (button) { button.disabled = false; button.classList.remove('loading'); }
  }
}

function on(target, type, handler) {
  const node = typeof target === 'string' ? $(target) : target;
  node?.addEventListener(type, (event) => {
    Promise.resolve()
      .then(() => handler(event))
      .catch((error) => { console.error(error); toast(friendly(error), true); });
  });
}

function onSubmit(formId, errorId, task) {
  const form = $(formId);
  form?.addEventListener('submit', (event) => {
    event.preventDefault();
    run(form.querySelector('[type="submit"]'), errorId, () => task(form));
  });
}

/* --------------------------- Pending OTP --------------------------- */

const cookiePath = () => location.pathname.replace(/[^/]*$/, '') || '/';

function writeCookie(value, maxAge) {
  document.cookie = `tl_pending=${value}; Max-Age=${maxAge}; Path=${cookiePath()}; SameSite=Lax; Secure`;
}

function setPending(pending) {
  try {
    if (pending) sessionStorage.setItem(PENDING_KEY, JSON.stringify(pending));
    else sessionStorage.removeItem(PENDING_KEY);
  } catch { /* storage blocked */ }
  if (pending && MIRROR_PENDING_COOKIE) writeCookie(encodeURIComponent(JSON.stringify(pending)), PENDING_TTL / 1000);
  if (!pending) writeCookie('', 0);
  state.pending = pending;
}

function readPending() {
  try {
    let raw = sessionStorage.getItem(PENDING_KEY);
    if (!raw && MIRROR_PENDING_COOKIE) {
      const match = document.cookie.match(/(?:^|; )tl_pending=([^;]+)/);
      raw = match && decodeURIComponent(match[1]);
    }
    const pending = JSON.parse(raw);
    return pending && Date.now() - pending.sentAt < PENDING_TTL ? pending : null;
  } catch {
    return null;
  }
}

// Unlock only for sessions created by an emailed code (or email link)
function emailVerified(session) {
  try {
    const part = session.access_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
    const claims = JSON.parse(atob(part.padEnd(Math.ceil(part.length / 4) * 4, '=')));
    return (claims.amr || []).some((a) => ['otp', 'magiclink', 'email/signup'].includes(a.method || a));
  } catch {
    return false;
  }
}

/* ------------------------------ Auth ------------------------------ */

function ensureAuthModal() {
  if ($('signInForm') || $('signUpForm')) return $('signInForm')?.closest('dialog') || $('signUpForm').closest('dialog');
  const dialog = el('dialog', 'sheet');
  dialog.id = 'tlAuth';
  // Static markup only, no user data
  dialog.innerHTML = `
    <div class="sheet-head"><h2 id="tlAuthTitle">Sign In</h2>
      <button type="button" class="close" data-close aria-label="Close">&times;</button></div>
    <form id="signInForm" novalidate>
      <label>Username or email<input name="identifier" type="text" autocomplete="username" autocapitalize="none" required></label>
      <label>Password<input name="password" type="password" autocomplete="current-password" required></label>
      <p class="error" id="signInError" role="alert"></p>
      <button class="btn btn-primary btn-block" type="submit">Continue</button>
      <button class="btn btn-link" type="button" data-step="signup">New here? Create an account</button>
    </form>
    <form id="signUpForm" novalidate hidden>
      <label>Full name<input name="full_name" type="text" maxlength="80" autocomplete="name" required></label>
      <label>Username<input name="username" type="text" maxlength="20" autocomplete="username" autocapitalize="none" required></label>
      <label>Email<input name="email" type="email" autocomplete="email" required></label>
      <label>Password<input name="password" type="password" minlength="8" autocomplete="new-password" required></label>
      <p class="error" id="signUpError" role="alert"></p>
      <button class="btn btn-primary btn-block" type="submit">Sign Up</button>
      <button class="btn btn-link" type="button" data-step="signin">I already have an account</button>
    </form>
    <form id="otpForm" novalidate hidden>
      <p class="muted">Enter the 6-digit code sent to <strong id="sentTo"></strong></p>
      <label>Code<input id="otp" class="otp" type="text" inputmode="numeric" maxlength="6" autocomplete="one-time-code"></label>
      <p class="error" id="otpError" role="alert"></p>
      <button class="btn btn-primary btn-block" type="submit">Verify &amp; Sign In</button>
      <div class="row between">
        <button class="btn btn-link" type="button" id="otpCancelBtn">Start over</button>
        <button class="btn btn-link" type="button" id="resendBtn">Resend code</button>
      </div>
    </form>`;
  // Password inputs are not covered by the stylesheet's text-input rule
  dialog.querySelectorAll('input[type="password"]').forEach((i) => {
    i.style.cssText = 'width:100%;min-height:48px;padding:10px 14px;border:1px solid #c9cddb;border-radius:12px;font:inherit';
  });
  $('authModal')?.remove(); // replace the old email-only modal
  document.body.append(dialog);
  return dialog;
}

const authDialog = () => ($('signInForm') || $('signUpForm'))?.closest('dialog');

function showStep(step) {
  setHidden('signInForm', step !== 'signin');
  setHidden('signUpForm', step !== 'signup');
  setHidden('otpForm', step !== 'otp');
  setText('tlAuthTitle', { signin: 'Sign In', signup: 'Create Account', otp: 'Check Your Email' }[step]);
  ['signInError', 'signUpError', 'otpError'].forEach((id) => setText(id, ''));
}

function openAuth() {
  if (state.pending) showCodeStep(state.pending);
  else showStep('signin');
  openModal(authDialog());
}

function showCodeStep(pending) {
  setText('sentTo', pending.email);
  showStep('otp');
  clearInterval(state.timer);
  const tick = () => {
    const button = $('resendBtn');
    const left = Math.ceil((pending.sentAt + RESEND_MS - Date.now()) / 1000);
    if (button) {
      button.disabled = left > 0;
      button.textContent = left > 0 ? `Resend in ${left}s` : 'Resend code';
    }
    if (left <= 0) clearInterval(state.timer);
  };
  state.timer = setInterval(tick, 1000);
  tick();
}

async function sendCode(email) {
  const { error } = await db.auth.signInWithOtp({ email, options: { shouldCreateUser: false } });
  if (error) throw error;
  const pending = { email, sentAt: Date.now() };
  setPending(pending);
  showCodeStep(pending);
  const otp = $('otp');
  if (otp) { otp.value = ''; otp.focus(); }
  toast('Code sent. Check your email.');
}

async function lookupEmail(username) {
  const { data, error } = await db.rpc('get_email_by_username', { p_username: username });
  if (error) throw error;
  return data || null;
}

async function signUp(form) {
  const v = Object.fromEntries(new FormData(form));
  const fullName = v.full_name.trim();
  const username = v.username.trim().toLowerCase();
  const email = v.email.trim();
  if (!fullName) throw new Error('Enter your full name.');
  if (!/^[a-z0-9_]{3,20}$/.test(username)) throw new Error('Username: 3–20 letters, numbers or underscores.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error('Enter a valid email address.');
  if (v.password.length < 8) throw new Error('Password must be at least 8 characters.');
  if (await lookupEmail(username)) throw new Error('That username is taken.');

  const { data, error } = await db.auth.signUp({
    email,
    password: v.password,
    options: {
      data: { full_name: fullName, username, role: 'student' },
      emailRedirectTo: location.origin + location.pathname
    }
  });
  if (error) throw error;
  if (data.session) await db.auth.signOut({ scope: 'local' }); // "Confirm email" is off
  form.reset();
  showStep('signin');
  // Same message for new and existing emails, so accounts can't be probed
  toast('Check your email to confirm your account, then sign in.');
}

async function signIn(form) {
  const v = Object.fromEntries(new FormData(form));
  const identifier = v.identifier.trim();
  if (!identifier || !v.password) throw new Error('Enter your username or email and password.');

  const email = identifier.includes('@') ? identifier : await lookupEmail(identifier.toLowerCase());
  if (!email) throw new Error('Invalid login');

  // Check the password on a throwaway client, so no password-only session
  // is ever stored or unlocks the app
  const checker = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: 'tl-password-check' }
  });
  const { error } = await checker.auth.signInWithPassword({ email, password: v.password });
  if (error) throw error;
  await checker.auth.signOut({ scope: 'local' });

  form.reset();
  await sendCode(email);
}

async function verifyCode() {
  const token = $('otp')?.value.trim() || '';
  if (!state.pending) { showStep('signin'); throw new Error('Please enter your password again.'); }
  if (!/^\d{6}$/.test(token)) throw new Error('Enter all 6 digits.');
  const { data, error } = await db.auth.verifyOtp({ email: state.pending.email, token, type: 'email' });
  if (error) throw error;
  setPending(null);
  clearInterval(state.timer);
  const postNext = state.postAfterLogin;
  applySession(data.session);
  closeModal(authDialog());
  toast('Signed in');
  if (postNext) openListingForm();
}

function applySession(session) {
  if (session && emailVerified(session)) setPending(null);
  state.session = session && !state.pending && emailVerified(session) ? session : null;
  const user = state.session?.user || null;
  const changed = user?.id !== state.user?.id;
  state.user = user;
  if (changed) state.profile = null;

  setHidden('signInBtn', !!user);
  setHidden('userBox', !user);
  setHidden('signOutBtn', !user);
  if (!user) {
    closeModal($('listingModal'));
    closeModal($('confirmModal'));
  }
  renderUser();
  render();
  if (user && changed) loadProfile().catch((e) => { console.error(e); toast(friendly(e), true); });
}

async function loadProfile() {
  const id = state.user.id;
  const request = ++state.profileRequest;
  const { data, error } = await db.from('profiles').select('username, full_name, is_admin, role').eq('id', id).maybeSingle();
  if (request !== state.profileRequest || state.user?.id !== id) return; // stale
  if (error) throw error;
  state.profile = data;
  renderUser();
  render();
}

function renderUser() {
  if (!state.user) return;
  const label = state.profile?.username || state.user.email || '';
  setText('avatar', label.slice(0, 2).toUpperCase());
  setText('userEmail', label + (isAdmin() ? ' (admin)' : ''));
}

/* ---------------------------- Listings ---------------------------- */

const isAdmin = () => state.profile?.is_admin === true;
const canManage = (item) => !!state.user && (item.user_id === state.user.id || isAdmin());

async function loadListings() {
  if (state.loading) return;
  state.loading = true;
  state.loadError = '';
  setHidden('loading', false);
  setHidden('empty', true);
  try {
    const { data, error } = await db.from('listings').select('*').order('created_at', { ascending: false });
    if (error) throw error;
    state.listings = data || [];
  } catch (error) {
    console.error(error);
    state.loadError = friendly(error);
    toast(state.loadError, true);
  } finally {
    state.loading = false;
    setHidden('loading', true);
    render();
  }
  loadUsernames().catch(console.warn); // optional extra, hidden if RLS blocks it
}

async function loadUsernames() {
  const ids = [...new Set(state.listings.map((l) => l.user_id).filter(Boolean))];
  if (!ids.length) return;
  const { data, error } = await db.from('profiles').select('id, username').in('id', ids);
  if (error) throw error;
  state.usernames = new Map((data || []).map((p) => [p.id, p.username]));
  render();
}

function render() {
  const list = $('cards');
  if (!list || state.loading) return;
  const query = ($('search')?.value || '').trim().toLowerCase();
  const visible = state.listings.filter((l) =>
    (state.filter === 'all' || l.role === state.filter) &&
    (!query || [l.subject, l.full_name, l.city].some((x) => (x || '').toLowerCase().includes(query))));

  list.replaceChildren(...visible.map(card));

  const failed = !!state.loadError && !state.listings.length;
  setHidden('empty', !failed && visible.length > 0);
  setHidden('retryBtn', !failed);
  setText('emptyTitle', failed ? "Couldn't load listings" : state.listings.length ? 'No matches' : 'No listings yet');
  setText('emptyText', failed ? state.loadError : state.listings.length ? 'Try a different search or tab.' : 'Be the first to post one.');
}

function card(item) {
  const node = el('article', 'card');
  const teacher = item.role === 'teacher';
  const badges = el('div', 'badges');
  badges.append(
    el('span', 'badge ' + (teacher ? 'teacher' : 'student'), teacher ? 'Teacher' : 'Student'),
    el('span', 'badge', item.mode || 'Online'));
  const username = state.usernames.get(item.user_id);
  node.append(badges, el('h3', '', item.subject),
    el('p', 'name', item.full_name + (username ? ` · @${username}` : '')));

  const meta = el('div', 'meta');
  if (item.rate) meta.append(el('span', '', '💰 ' + item.rate));
  if (item.city) meta.append(el('span', '', '📍 ' + item.city));
  if (meta.childElementCount) node.append(meta);
  if (item.bio) node.append(el('p', 'bio', item.bio));

  const actions = el('div', 'actions');
  actions.append(contactNode(item.contact || ''));
  if (canManage(item)) {
    const row = el('div', 'row owner');
    const edit = el('button', 'btn btn-ghost grow', 'Edit');
    const del = el('button', 'btn btn-ghost grow delete', 'Delete');
    edit.type = del.type = 'button';
    on(edit, 'click', () => openListingForm(item));
    on(del, 'click', () => askDelete(item));
    row.append(edit, del);
    actions.append(row);
  }
  node.append(actions);
  return node;
}

function contactNode(raw) {
  const value = raw.trim();
  let href = '';
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) href = 'mailto:' + value;
  else if (/^\+?[\d\s()-]{7,}$/.test(value)) href = 'tel:' + value.replace(/[^\d+]/g, '');
  else if (/^https?:\/\/\S+$/i.test(value)) href = value;
  if (!href) return el('p', 'btn btn-soft contact', 'Contact: ' + value);
  const link = el('a', 'btn btn-soft contact', 'Contact: ' + value);
  link.href = href;
  if (href.startsWith('http')) { link.target = '_blank'; link.rel = 'noopener noreferrer'; }
  return link;
}

function openListingForm(item = null) {
  const form = $('listingForm');
  if (!form) return toast('The listing form is missing from this page.', true);
  if (!state.user) { openAuth(); state.postAfterLogin = true; return; }
  state.postAfterLogin = false;
  form.reset();
  setText('listingError', '');
  state.editingId = item?.id || null;
  setText('listingTitle', item ? 'Edit Listing' : 'Post Listing');
  const submit = form.querySelector('[type="submit"]');
  if (submit) submit.textContent = item ? 'Save Changes' : 'Publish';
  const source = item || { full_name: state.profile?.full_name };
  for (const key of FIELDS) {
    if (source[key] && form.elements[key]) form.elements[key].value = source[key];
  }
  openModal($('listingModal'));
}

async function saveListing(form) {
  if (!state.user) throw new Error('Please sign in again.');
  const data = new FormData(form);
  const values = {};
  for (const key of FIELDS) values[key] = String(data.get(key) || '').trim();
  values.role = values.role || 'student';
  values.mode = values.mode || 'Online';
  if (!values.full_name || !values.subject || !values.contact) throw new Error('Name, subject and contact are required.');
  for (const key of ['rate', 'city', 'bio']) values[key] = values[key] || null;

  const id = state.editingId;
  // user_id is never sent on update, so an admin edit keeps the original owner
  const query = id
    ? db.from('listings').update(values).eq('id', id)
    : db.from('listings').insert({ ...values, user_id: state.user.id });
  const { data: rows, error } = await query.select();
  if (error) throw error;
  if (!rows?.length) throw new Error("You don't have permission to do that.");

  state.listings = id ? state.listings.map((l) => (l.id === id ? rows[0] : l)) : [rows[0], ...state.listings];
  closeModal($('listingModal'));
  render();
  toast(id ? 'Listing updated' : 'Listing published');
}

async function deleteListing(id) {
  if (!state.user) throw new Error('Please sign in again.');
  const { data, error } = await db.from('listings').delete().eq('id', id).select();
  if (error) throw error;
  if (!data?.length) throw new Error("You don't have permission to do that.");
  state.listings = state.listings.filter((l) => l.id !== id);
  render();
  toast('Listing deleted');
}

function askDelete(item) {
  state.deletingId = item.id;
  if (!$('confirmModal') || !$('confirmDeleteBtn')) {
    if (window.confirm(`Delete "${item.subject}"?`)) return deleteListing(item.id);
    return;
  }
  setText('confirmText', `"${item.subject}" by ${item.full_name} will be removed permanently.`);
  openModal($('confirmModal'));
}

/* ------------------------------ Start ------------------------------ */

function bind() {
  on(document, 'click', (event) => {
    const close = event.target.closest('[data-close]');
    if (close) closeModal(close.closest('dialog'));
    const step = event.target.closest('[data-step]');
    if (step) showStep(step.dataset.step);
  });

  on('signInBtn', 'click', openAuth);
  on('postBtn', 'click', () => openListingForm());
  on('signOutBtn', 'click', () => run($('signOutBtn'), null, async () => {
    const { error } = await db.auth.signOut({ scope: 'local' });
    if (error) throw error;
    setPending(null);
    applySession(null);
    toast('Signed out');
  }));

  onSubmit('signUpForm', 'signUpError', signUp);
  onSubmit('signInForm', 'signInError', signIn);
  onSubmit('otpForm', 'otpError', verifyCode);
  onSubmit('listingForm', 'listingError', saveListing);

  on('otp', 'input', (e) => { e.target.value = e.target.value.replace(/\D/g, ''); });
  on('otp', 'paste', (e) => {
    e.preventDefault();
    e.target.value = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
  });
  on('resendBtn', 'click', async () => {
    const button = $('resendBtn');
    if (!state.pending || button.disabled) return;
    button.disabled = true;
    try {
      await sendCode(state.pending.email);
    } catch (error) {
      button.disabled = false;
      setText('otpError', friendly(error));
    }
  });
  on('otpCancelBtn', 'click', () => {
    clearInterval(state.timer);
    setPending(null);
    showStep('signin');
  });
  on(authDialog(), 'close', () => { state.postAfterLogin = false; });

  on('confirmDeleteBtn', 'click', () => run($('confirmDeleteBtn'), null, async () => {
    try { await deleteListing(state.deletingId); }
    finally { closeModal($('confirmModal')); }
  }));

  document.querySelectorAll('.tab[data-filter]').forEach((tab) => on(tab, 'click', () => {
    state.filter = tab.dataset.filter;
    document.querySelectorAll('.tab[data-filter]').forEach((t) => t.setAttribute('aria-pressed', String(t === tab)));
    render();
  }));
  on('search', 'input', render);
  on('retryBtn', 'click', loadListings);
}

async function init() {
  if (window.__teachLearnStarted) return; // no duplicate listeners
  window.__teachLearnStarted = true;

  if (SUPABASE_URL.startsWith('PASTE_') || SUPABASE_ANON_KEY.startsWith('PASTE_')) {
    setHidden('loading', true);
    toast('Add your Supabase URL and key at the top of app.js.', true);
    return;
  }
  db = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);
  ensureAuthModal();
  state.pending = readPending();
  bind();

  // Deferred: calling Supabase inside this callback can deadlock
  db.auth.onAuthStateChange((_event, session) => setTimeout(() => applySession(session), 0));

  const { data, error } = await db.auth.getSession();
  if (error) console.warn(error);
  if (CONFIRMED_REDIRECT && data?.session) {
    await db.auth.signOut({ scope: 'local' });
    history.replaceState(null, '', location.pathname);
    applySession(null);
    toast('Email confirmed. Now sign in.');
  } else {
    applySession(data?.session || null);
    if (state.pending) openAuth();
  }
  await loadListings();
}

init().catch((error) => {
  console.error(error);
  setHidden('loading', true);
  toast(friendly(error), true);
});
