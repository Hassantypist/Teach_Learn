// auth.js — Full Sign Up (Name, Username, Email, Password + Email Confirmation)
// and Sign In (Username/Email + Password + 6-digit OTP + optional cookie mirror)

import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";

const SUPABASE_URL = "https://bvqxxksrzjqefeysystc.supabase.co";       // Copy from your current app.js
const SUPABASE_ANON_KEY = "sb_publishable_uicdqGyNLqa8fsn1dYS7ZA_NfOI4iqq"; // Copy from your current app.js

export const sb = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    persistSession: true,
    autoRefreshToken: true,
    detectSessionInUrl: true,
  },
});

const OTP_PENDING_KEY = "tl_otp_pending_email";

// Optional UI cookie mirror (NOT a security boundary; Supabase manages real tokens)
function setSessionCookie(isLoggedIn) {
  if (isLoggedIn) {
    document.cookie = "tl_auth=1; Max-Age=2592000; Path=/; SameSite=Lax; Secure";
  } else {
    document.cookie = "tl_auth=; Max-Age=0; Path=/; SameSite=Lax; Secure";
  }
}

export function getPendingOtpEmail() {
  return sessionStorage.getItem(OTP_PENDING_KEY) || "";
}

export function clearPendingOtpEmail() {
  sessionStorage.removeItem(OTP_PENDING_KEY);
}

// 1. SIGN UP: Full Name + Username + Email + Password -> Confirmation Email
export async function signUpWithEmail({ fullName, username, email, password }) {
  const cleanName = fullName.trim();
  const cleanUsername = username.trim().toLowerCase();
  const cleanEmail = email.trim().toLowerCase();

  if (!cleanName || !cleanUsername || !cleanEmail || password.length < 8) {
    throw new Error("Enter name, username, valid email, and an 8+ char password.");
  }

  // Optional fast check so users don't waste time if username is taken
  const { data: existingEmail } = await sb.rpc("get_email_by_username", {
    p_username: cleanUsername,
  });
  if (existingEmail) {
    throw new Error("That username is already taken.");
  }

  const { data, error } = await sb.auth.signUp({
    email: cleanEmail,
    password,
    options: {
      emailRedirectTo: window.location.origin + window.location.pathname,
      data: {
        full_name: cleanName,
        username: cleanUsername,
      },
    },
  });

  if (error) throw error;
  return data;
}

// 2. SIGN IN STEP 1: Username OR Email + Password -> Send 6-digit Email OTP
export async function signInStep1({ identifier, password }) {
  let email = identifier.trim().toLowerCase();
  if (!email || !password) {
    throw new Error("Enter your username/email and password.");
  }

  if (!email.includes("@")) {
    const { data: resolvedEmail, error: rpcError } = await sb.rpc(
      "get_email_by_username",
      { p_username: email }
    );
    if (rpcError || !resolvedEmail) {
      throw new Error("Username not found.");
    }
    email = resolvedEmail.toLowerCase();
  }

  // Step A: verify password
  const { error: pwError } = await sb.auth.signInWithPassword({
    email,
    password,
  });
  if (pwError) throw pwError;

  // Step B: require OTP verification before unlocking app actions in this tab
  sessionStorage.setItem(OTP_PENDING_KEY, email);

  const { error: otpError } = await sb.auth.signInWithOtp({
    email,
    options: { shouldCreateUser: false },
  });
  if (otpError) throw otpError;

  return email;
}

// 3. SIGN IN STEP 2: Verify 6-digit OTP code
export async function verifyLoginOtp({ email, token }) {
  const cleanEmail = (email || getPendingOtpEmail()).trim().toLowerCase();
  const cleanToken = token.trim();

  if (!cleanEmail || !/^\d{6}$/.test(cleanToken)) {
    throw new Error("Enter the 6-digit code from your email.");
  }

  const { data, error } = await sb.auth.verifyOtp({
    email: cleanEmail,
    token: cleanToken,
    type: "email",
  });

  if (error) throw error;

  clearPendingOtpEmail();
  setSessionCookie(true);
  return data.session;
}

// 4. Current verified user helper (locks UI if OTP step is still pending)
export async function getVerifiedSession() {
  const { data, error } = await sb.auth.getSession();
  if (error) throw error;

  const session = data.session;
  if (!session) {
    setSessionCookie(false);
    return null;
  }

  if (getPendingOtpEmail()) {
    return { session, otpPending: true };
  }

  setSessionCookie(true);
  return { session, otpPending: false };
}

// 5. Admin check from profiles.is_admin
export async function isCurrentUserAdmin(userId) {
  if (!userId) return false;
  const { data, error } = await sb
    .from("profiles")
    .select("is_admin")
    .eq("id", userId)
    .single();
  if (error || !data) return false;
  return Boolean(data.is_admin);
}

// 6. Sign out
export async function signOutUser() {
  clearPendingOtpEmail();
  setSessionCookie(false);
  const { error } = await sb.auth.signOut();
  if (error) throw error;
}

