const SUPABASE_URL = 'https://bvqxxksrzjqefeysystc.supabase.co';
const SUPABASE_ANON_KEY = 'sb_publishable_uicdqGyNLqa8fsn1dYS7ZA_NfOI4iqq';

(() => {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const RESEND_SECONDS = 60;
  const PENDING_KEY = 'teachlearn.pendingOtp';

  let db = null;
  let currentUser = null;
  let listings = [];
  let filter = 'all';
  let editingId = null;
  let deletingId = null;
  let pendingEmail = '';
  let postAfterLogin = false;
  let timer = null;
  let loadError = '';

  /* ---------- Helpers ---------- */

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text; // textContent keeps user input safe
    return node;
  }

  function toast(message, isError = false) {
    const box = $('toasts');
    const item = el('div', 'toast' + (isError ? ' error-toast' : ''), message);
    box.append(item);
    // Re-opening the popover keeps toasts above any open modal
    if (box.showPopover) {
      if (box.matches(':popover-open')) box.hidePopover();
      box.showPopover();
    }
    setTimeout(() => {
      item.remove();
      if (!box.children.length && box.hidePopover && box.matches(':popover-open')) box.hidePopover();
    }, 3500);
  }

  function friendlyError(error) {
    const msg = (error && error.message) || '';
    if (!navigator.onLine || /fetch|network/i.test(msg)) return 'Network error. Check your connection and try again.';
    if (/invalid api key|no api key/i.test(msg)) return 'Invalid Supabase key. Check the key at the top of app.js.';
    if (/expired|invalid.*(token|otp|code)|(token|otp).*invalid/i.test(msg)) return 'That code is wrong or has expired. Try again or resend it.';
    if (/rate limit|security purposes|too many/i.test(msg)) return 'Too many requests. Please wait a while and try again.';
    if (/row-level security|permission denied/i.test(msg)) return "You don't have permission to do that.";
    return msg || 'Something went wrong. Please try again.';
  }

  async function busy(button, task) {
    if (button.disabled) return;
    button.disabled = true;
    button.classList.add('loading');
    try {
      await task();
    } finally {
      button.disabled = false;
      button.classList.remove('loading');
    }
  }

  function openModal(dialog) { if (!dialog.open) dialog.showModal(); }
  function closeModal(dialog) { if (dialog.open) dialog.close(); }

  /* ---------- Listings ---------- */

  async function loadListings() {
    $('loading').hidden = false;
    $('empty').hidden = true;
    loadError = '';
    try {
      const { data, error } = await db.from('listings').select('*').order('created_at', { ascending: false });
      if (error) throw error;
      listings = data || [];
    } catch (error) {
      loadError = friendlyError(error);
      toast(loadError, true);
    }
    $('loading').hidden = true;
    render();
  }

  function render() {
    if (!$('loading').hidden) return;
    const query = $('search').value.trim().toLowerCase();
    const visible = listings.filter((item) =>
      (filter === 'all' || item.role === filter) &&
      (!query || [item.subject, item.full_name, item.city].some((v) => (v || '').toLowerCase().includes(query)))
    );

    $('cards').replaceChildren(...visible.map(card));

    const showError = loadError && !listings.length;
    $('empty').hidden = !showError && visible.length > 0;
    $('retryBtn').hidden = !showError;
    if (showError) {
      $('emptyTitle').textContent = "Couldn't load listings";
      $('emptyText').textContent = loadError;
    } else if (!listings.length) {
      $('emptyTitle').textContent = 'No listings yet';
      $('emptyText').textContent = 'Be the first to post one.';
    } else {
      $('emptyTitle').textContent = 'No matches';
      $('emptyText').textContent = 'Try a different search or tab.';
    }
  }

  function card(item) {
    const node = el('article', 'card');

    const badges = el('div', 'badges');
    badges.append(
      el('span', 'badge ' + (item.role === 'teacher' ? 'teacher' : 'student'), item.role === 'teacher' ? 'Teacher' : 'Student'),
      el('span', 'badge', item.mode || 'Online')
    );
    node.append(badges, el('h3', '', item.subject), el('p', 'name', item.full_name));

    const meta = el('div', 'meta');
    if (item.rate) meta.append(el('span', '', '💰 ' + item.rate));
    if (item.city) meta.append(el('span', '', '📍 ' + item.city));
    if (meta.children.length) node.append(meta);
    if (item.bio) node.append(el('p', 'bio', item.bio));

    const actions = el('div', 'actions');
    actions.append(contactControl(item.contact || ''));

    if (currentUser && item.user_id === currentUser.id) {
      const owner = el('div', 'row owner');
      const edit = el('button', 'btn btn-ghost grow', 'Edit');
      const del = el('button', 'btn btn-ghost grow delete', 'Delete');
      edit.type = del.type = 'button';
      edit.addEventListener('click', () => openListingForm(item));
      del.addEventListener('click', () => askDelete(item));
      owner.append(edit, del);
      actions.append(owner);
    }
    node.append(actions);
    return node;
  }

  function contactControl(contact) {
    const value = contact.trim();
    let href = '';
    if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) href = 'mailto:' + value;
    else if (/^\+?[\d\s()-]{7,}$/.test(value)) href = 'tel:' + value.replace(/[^\d+]/g, '');
    else if (/^https?:\/\/\S+$/i.test(value)) href = value;

    if (href) {
      const link = el('a', 'btn btn-soft contact', 'Contact: ' + value);
      link.href = href;
      if (href.startsWith('http')) {
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
      }
      return link;
    }

    const button = el('button', 'btn btn-soft contact', 'Contact: ' + value);
    button.type = 'button';
    button.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(value);
        toast('Contact copied');
      } catch {
        toast('Press and hold the text to copy it', true);
      }
    });
    return button;
  }

  /* ---------- Create / edit ---------- */

  function openListingForm(item) {
    const form = $('listingForm');
    form.reset();
    $('listingError').textContent = '';
    editingId = item ? item.id : null;
    $('listingTitle').textContent = item ? 'Edit Listing' : 'Post Listing';
    form.querySelector('[type="submit"]').textContent = item ? 'Save Changes' : 'Publish';
    if (item) {
      for (const key of ['role', 'full_name', 'subject', 'rate', 'mode', 'city', 'bio', 'contact']) {
        form.elements[key].value = item[key] || (key === 'mode' ? 'Online' : '');
      }
    }
    openModal($('listingModal'));
  }

  // listings.user_id points to profiles, so make sure this user has a profile row
  async function ensureProfile(role, fullName) {
    const { data, error } = await db.from('profiles').select('id').eq('id', currentUser.id).maybeSingle();
    if (error) throw error;
    if (data) return;
    const { error: insertError } = await db.from('profiles').insert({
      id: currentUser.id, email: currentUser.email, full_name: fullName, role
    });
    if (insertError && insertError.code !== '23505') throw insertError; // 23505 = already exists
  }

  async function saveListing(event) {
    event.preventDefault();
    const form = $('listingForm');
    const errorBox = $('listingError');
    errorBox.textContent = '';

    const values = Object.fromEntries(new FormData(form));
    for (const key in values) values[key] = values[key].trim();

    const missing = [['full_name', 'full name'], ['subject', 'subject'], ['contact', 'contact']].filter(([k]) => !values[k]);
    if (missing.length) {
      errorBox.textContent = 'Please add your ' + missing.map((m) => m[1]).join(', ') + '.';
      form.elements[missing[0][0]].focus();
      return;
    }
    for (const key of ['rate', 'city', 'bio']) values[key] = values[key] || null;

    if (!currentUser) {
      errorBox.textContent = 'Your session has ended. Please sign in again.';
      return;
    }

    const id = editingId;
    await busy(form.querySelector('[type="submit"]'), async () => {
      try {
        let result;
        if (id) {
          result = await db.from('listings').update(values).eq('id', id).eq('user_id', currentUser.id).select();
        } else {
          await ensureProfile(values.role, values.full_name);
          result = await db.from('listings').insert({ ...values, user_id: currentUser.id }).select();
        }
        if (result.error) throw result.error;
        // RLS can block a write without an error, so check that a row came back
        if (!result.data.length) throw new Error("That listing couldn't be saved. You may not own it.");

        const saved = result.data[0];
        listings = id ? listings.map((l) => (l.id === id ? saved : l)) : [saved, ...listings];
        closeModal($('listingModal'));
        render();
        toast(id ? 'Listing updated' : 'Listing published');
      } catch (error) {
        errorBox.textContent = friendlyError(error);
      }
    });
  }

  /* ---------- Delete ---------- */

  function askDelete(item) {
    deletingId = item.id;
    $('confirmText').textContent = `"${item.subject}" by ${item.full_name} will be removed permanently.`;
    openModal($('confirmModal'));
  }

  async function confirmDelete() {
    const id = deletingId;
    await busy($('confirmDeleteBtn'), async () => {
      try {
        const { data, error } = await db.from('listings').delete().eq('id', id).eq('user_id', currentUser.id).select();
        if (error) throw error;
        if (!data.length) throw new Error("That listing couldn't be deleted.");
        listings = listings.filter((l) => l.id !== id);
        render();
        toast('Listing deleted');
      } catch (error) {
        toast(friendlyError(error), true);
      }
      closeModal($('confirmModal'));
    });
  }

  /* ---------- Email OTP auth ---------- */

  // Remembered so the code screen survives a reload while you check your email
  function savePending(value) {
    try {
      if (value) sessionStorage.setItem(PENDING_KEY, JSON.stringify(value));
      else sessionStorage.removeItem(PENDING_KEY);
    } catch { /* storage unavailable */ }
  }

  function showStep(step) {
    $('emailForm').hidden = step !== 'email';
    $('otpForm').hidden = step !== 'otp';
    $('emailError').textContent = '';
    $('otpError').textContent = '';
  }

  function startCountdown(sentAt = Date.now()) {
    clearInterval(timer);
    const button = $('resendBtn');
    const tick = () => {
      const left = Math.ceil((sentAt + RESEND_SECONDS * 1000 - Date.now()) / 1000);
      button.disabled = left > 0;
      button.textContent = left > 0 ? `Resend in ${left}s` : 'Resend code';
      if (left <= 0) clearInterval(timer);
    };
    timer = setInterval(tick, 1000);
    tick();
  }

  async function sendCode(email) {
    const { error } = await db.auth.signInWithOtp({ email, options: { shouldCreateUser: true } });
    if (error) throw error;
    pendingEmail = email;
    const sentAt = Date.now();
    savePending({ email, sentAt });
    $('sentTo').textContent = email;
    $('otp').value = '';
    showStep('otp');
    startCountdown(sentAt);
    $('otp').focus();
    toast('Code sent. Check your email.');
  }

  function openAuth() {
    openModal($('authModal'));
    if (!pendingEmail) showStep('email');
  }

  function bindAuth() {
    $('emailForm').addEventListener('submit', (event) => {
      event.preventDefault();
      const input = $('email');
      const email = input.value.trim();
      $('emailError').textContent = '';
      if (!email || !input.checkValidity()) {
        $('emailError').textContent = 'Enter a valid email address.';
        return;
      }
      busy(event.target.querySelector('[type="submit"]'), async () => {
        try { await sendCode(email); }
        catch (error) { $('emailError').textContent = friendlyError(error); }
      });
    });

    $('otpForm').addEventListener('submit', (event) => {
      event.preventDefault();
      const token = $('otp').value;
      $('otpError').textContent = '';
      if (!/^\d{6}$/.test(token)) {
        $('otpError').textContent = 'Enter all 6 digits.';
        return;
      }
      busy(event.target.querySelector('[type="submit"]'), async () => {
        try {
          const { error } = await db.auth.verifyOtp({ email: pendingEmail, token, type: 'email' });
          if (error) throw error;
          resetAuth();
          closeModal($('authModal'));
          toast('Signed in');
          if (postAfterLogin) {
            postAfterLogin = false;
            openListingForm();
          }
        } catch (error) {
          $('otpError').textContent = friendlyError(error);
        }
      });
    });

    $('otp').addEventListener('input', (e) => { e.target.value = e.target.value.replace(/\D/g, ''); });
    // Handles codes pasted with spaces, e.g. "123 456"
    $('otp').addEventListener('paste', (e) => {
      e.preventDefault();
      e.target.value = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, 6);
    });

    $('resendBtn').addEventListener('click', async () => {
      const button = $('resendBtn');
      button.disabled = true;
      try {
        await sendCode(pendingEmail);
      } catch (error) {
        $('otpError').textContent = friendlyError(error);
        button.disabled = false;
      }
    });

    $('changeEmailBtn').addEventListener('click', () => {
      resetAuth();
      $('email').focus();
    });
  }

  function resetAuth() {
    clearInterval(timer);
    pendingEmail = '';
    savePending(null);
    $('otp').value = '';
    showStep('email');
  }

  function setUser(user) {
    currentUser = user;
    $('signInBtn').hidden = !!user;
    $('userBox').hidden = !user;
    if (user) {
      const email = user.email || '';
      $('avatar').textContent = email.slice(0, 2).toUpperCase();
      $('avatar').title = email;
      $('userEmail').textContent = email;
    } else {
      closeModal($('listingModal'));
      closeModal($('confirmModal'));
    }
    render();
  }

  /* ---------- Start ---------- */

  function init() {
    document.querySelectorAll('[data-close]').forEach((button) =>
      button.addEventListener('click', () => button.closest('dialog').close()));
    $('authModal').addEventListener('close', () => { postAfterLogin = false; });

    document.querySelectorAll('.tab').forEach((tab) =>
      tab.addEventListener('click', () => {
        filter = tab.dataset.filter;
        document.querySelectorAll('.tab').forEach((t) => t.setAttribute('aria-pressed', String(t === tab)));
        render();
      }));
    $('search').addEventListener('input', render);

    if (!window.supabase) {
      $('loading').hidden = true;
      $('empty').hidden = false;
      $('emptyTitle').textContent = "Couldn't connect";
      $('emptyText').textContent = 'The Supabase library did not load. Check your connection and reload.';
      $('signInBtn').disabled = $('postBtn').disabled = true;
      return;
    }
    db = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

    $('signInBtn').addEventListener('click', openAuth);
    $('postBtn').addEventListener('click', () => {
      if (currentUser) return openListingForm();
      openAuth();
      postAfterLogin = true;
    });
    $('signOutBtn').addEventListener('click', () => busy($('signOutBtn'), async () => {
      const { error } = await db.auth.signOut({ scope: 'local' });
      if (error) toast(friendlyError(error), true);
      else toast('Signed out');
    }));
    $('listingForm').addEventListener('submit', saveListing);
    $('confirmDeleteBtn').addEventListener('click', confirmDelete);
    $('retryBtn').addEventListener('click', loadListings);
    bindAuth();

    // Fires on page load (restored session), sign in, sign out and token refresh
    db.auth.onAuthStateChange((_event, session) => setUser(session ? session.user : null));

    // Return to the code screen if the page reloaded mid sign-in
    try {
      const saved = JSON.parse(sessionStorage.getItem(PENDING_KEY));
      if (saved && Date.now() - saved.sentAt < 10 * 60 * 1000) {
        db.auth.getSession().then(({ data }) => {
          if (data.session) return savePending(null);
          pendingEmail = saved.email;
          $('sentTo').textContent = saved.email;
          showStep('otp');
          startCountdown(saved.sentAt);
          openAuth();
        });
      }
    } catch { /* storage unavailable */ }

    loadListings();
  }

  init();
})();
