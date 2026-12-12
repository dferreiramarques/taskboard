// ─── TASKBOARDS — Google OAuth App Registration ───────────────────────────────
//
// This Client ID identifies THIS APP to Google — it is NOT a secret and
// is safe to be public/committed to git.
//
// Every user signs in with their OWN Google account.
// Each user's boards are saved to THEIR OWN Google Drive (private appDataFolder).
//
// SETUP (one-time, done by the app developer):
//  1. console.cloud.google.com → New Project
//  2. APIs & Services → Library → enable "Google Drive API"
//  3. APIs & Services → Credentials → Create OAuth 2.0 Client ID
//     Type: Web application
//     Authorized JavaScript origins:
//       https://your-app.railway.app
//       http://localhost:3000
//  4. Paste the Client ID below and deploy. Done.
//
window.TASKBOARDS_CONFIG = {
  GOOGLE_CLIENT_ID: '56980482877-s9ueo6802dlvbf88qqkic21rddgmj0ic.apps.googleusercontent.com',   // ← paste your Client ID here, e.g. '123456.apps.googleusercontent.com'

  // ─── Long-lived sessions (optional) ───────────────────────────────────────
  // URL of the Taskboards session server (auth.js, deployed with server.js).
  // It keeps a Google refresh token in an encrypted cookie so you stay signed in
  // without Google re-asking every hour. It never sees or stores your boards.
  // Leave blank to use Google's browser-only sign-in (re-auth about every hour).
  // Must share a "site" with this page, e.g. https://auth.monco.io for taskboards.monco.io.
  AUTH_API: location.hostname.endsWith('monco.io') ? 'https://auth.monco.io' : '',

  // ─── Board sharing (optional) ─────────────────────────────────────────────
  // Public API key used by view.html to download a shared board without signing in.
  // Not a secret, but restrict it in Google Cloud: Credentials → API key →
  //   Application restrictions: HTTP referrers (https://taskboards.monco.io/*)
  //   API restrictions: Google Drive API
  // Leave blank to switch the viewer off.
  DRIVE_API_KEY: 'AIzaSyBd5VnGL_eTpuKLwrdclLCmakzVXqsu2Og',

  // ─── Team boards (beta) ───────────────────────────────────────────────────
  // Invite people by email to edit (or just view) a board together. The board is a file in the owner's
  // Drive shared with them; Taskboards still has no database. Needs: Google Picker API enabled in the
  // Cloud project (APIs & Services → Library) and DRIVE_API_KEY allowed to call it. Only on localhost
  // until it is switched on for real: set to true (or a hostname test) to open it up.
  TEAMS_ENABLED: ['localhost', '127.0.0.1'].includes(location.hostname),

  // ─── Waitlist / demo requests on the landing page (optional) ──────────────
  // A form endpoint that accepts a JSON POST (Formspree, for example). Leave blank to
  // hide the waitlist form. Submissions are tagged "Taskboards: waitlist / demo request".
  WAITLIST_URL: 'https://formspree.io/f/xoejrvnj',

  // ─── monco projects (optional) ────────────────────────────────────────────
  // /app?projecto=<uuid> opens a monco project's boards; the Casca (nimble.monco.io) hands over the session.
  // The URL and the publishable key are not secrets; the service role never goes here.
  // On localhost: the fake Supabase and the local Casca (nimble/app: dev/supabase-falso.js 54399, Casca on 5182).
  MONCO: ['localhost', '127.0.0.1'].includes(location.hostname)
    ? { supabaseUrl: 'http://127.0.0.1:54399', supabaseKey: 'falsa', cascaUrl: 'http://127.0.0.1:5182' }
    : { supabaseUrl: 'https://lnvnfksaoirhpgdmxdpn.supabase.co', supabaseKey: 'sb_publishable_-tfgDWqIqOv2q9aQKmRZGA_jRgpoM_Q', cascaUrl: 'https://nimble.monco.io' },

  // ─── Anonymous unique-sign-in counter (optional) ──────────────────────────
  // Not a secret — this key can only insert/update a one-way hash of the
  // signed-in user's Google id (see users_seen table RLS policies). It can
  // never read, list or delete data. Leave blank to disable the counter.
  SUPABASE_URL: 'https://rhmxshbfyamctrblfvse.supabase.co',
  SUPABASE_ANON_KEY: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InJobXhzaGJmeWFtY3RyYmxmdnNlIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODcyNjI5OTUsImV4cCI6MjEwMjgzODk5NX0.SRk046hN2jF3F7uImkwQqaFC7lMP-4ubSatSuHjmtKQ'
};
