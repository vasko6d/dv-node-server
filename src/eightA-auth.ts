import { chromium } from 'patchright';
import * as crypto from 'crypto';
import * as path from 'path';

const KEYCLOAK_REALM = 'https://vlatka.vertical-life.info/auth/realms/Vertical-Life';
const KEYCLOAK_AUTH_URL = `${KEYCLOAK_REALM}/protocol/openid-connect/auth`;
const REDIRECT_URI = 'https://www.8a.nu/callback';
const CLIENT_ID = '8a-nu';

// Dedicated Chrome profile for this server (gitignored). Kept separate from
// your everyday Chrome profile so both can run side by side, and persisted
// between runs so the 8a.nu login and Cloudflare clearance carry over instead
// of starting from scratch (and re-triggering a challenge) every time.
export const CHROME_PROFILE_DIR = path.join(__dirname, '..', '.chrome-profile');

// How long to wait for a human to click a Cloudflare checkbox (or for a
// login to finish) before giving up.
const HUMAN_WAIT_TIMEOUT_MS = 5 * 60 * 1000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let context: any = null;
// Set when an API call comes back 401/403 so the next call logs in again
// even if the saved session cookie still looks valid locally.
let forceRelogin = false;

// The whole www.8a.nu domain (including the JSON API) sits behind Cloudflare
// bot detection. Plain HTTP clients, headless Chromium and - as of late 2026 -
// stock Playwright driving a visible bundled Chromium (stuck in a Turnstile
// loop) are all blocked. What works: Patchright (a Playwright fork that hides
// the CDP/webdriver automation traces) driving the real installed Google
// Chrome, visible, with a persistent profile. If Cloudflare still shows a
// checkbox, we pause and ask the human at the keyboard to click it once.
// This only works on a machine with a real display, not a headless server.

function log(message: string): void {
  // eslint-disable-next-line no-console
  console.log(`[8a-auth] ${message}`);
}

function base64url(input: Buffer): string {
  return input.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomString(bytes: number): string {
  return base64url(crypto.randomBytes(bytes));
}

function buildAuthUrl(): string {
  const codeVerifier = randomString(32);
  const codeChallenge = base64url(crypto.createHash('sha256').update(codeVerifier).digest());
  const state = randomString(16);

  const url = new URL(KEYCLOAK_AUTH_URL);
  url.searchParams.set('client_id', CLIENT_ID);
  url.searchParams.set('scope', 'openid email profile');
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('redirect_uri', REDIRECT_URI);
  url.searchParams.set('state', state);
  url.searchParams.set('code_challenge', codeChallenge);
  url.searchParams.set('code_challenge_method', 'S256');
  return url.toString();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function getContext(): Promise<any> {
  if (!context) {
    // No custom user agent / headers on purpose: Patchright documents those
    // as a detection signal. viewport: null uses the real window size.
    context = await chromium.launchPersistentContext(CHROME_PROFILE_DIR, {
      channel: 'chrome',
      headless: false,
      viewport: null,
    });
  }
  return context;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isChallengeResponse(response: any): boolean {
  return !!response && response.headers()['cf-mitigated'] === 'challenge';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function isChallengePage(page: any): Promise<boolean> {
  try {
    const title: string = await page.title();
    if (/just a moment/i.test(title)) {
      return true;
    }
    const challengeFrame = await page.$('iframe[src*="challenges.cloudflare.com"]');
    return !!challengeFrame;
  } catch (e) {
    // The page navigated mid-check (e.g. the challenge just cleared) - treat
    // as "not a challenge" and let the caller re-check on its next poll.
    return false;
  }
}

// If the page is showing a Cloudflare challenge, wait (up to
// HUMAN_WAIT_TIMEOUT_MS) for it to clear - either on its own or because the
// human clicked the checkbox in the Chrome window.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function waitForHumanIfChallenged(page: any, response?: any): Promise<void> {
  if (!isChallengeResponse(response) && !(await isChallengePage(page))) {
    return;
  }
  log('Cloudflare challenge detected - please click the checkbox in the Chrome window.');
  const start = Date.now();
  while (Date.now() - start < HUMAN_WAIT_TIMEOUT_MS) {
    // eslint-disable-next-line no-await-in-loop
    await sleep(1000);
    // eslint-disable-next-line no-await-in-loop
    if (!(await isChallengePage(page))) {
      log('Cloudflare challenge cleared.');
      return;
    }
  }
  throw new Error(`Cloudflare challenge was not solved within ${HUMAN_WAIT_TIMEOUT_MS / 1000}s`);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function findSessionCookie(ctx: any): Promise<any> {
  const cookies = await ctx.cookies('https://www.8a.nu');
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return cookies.find((c: any) => c.name === 'nu8a_session');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function isCookieStillValid(cookie: any): boolean {
  // Playwright reports expires in seconds since epoch, or -1 for a session
  // cookie (valid for as long as this browser process lives).
  return !!cookie && (cookie.expires === -1 || cookie.expires * 1000 > Date.now() + 60 * 1000);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function pollForSessionCookie(ctx: any, page: any, timeoutMs: number): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    // eslint-disable-next-line no-await-in-loop
    const found = await findSessionCookie(ctx);
    if (found) {
      return found;
    }
    // eslint-disable-next-line no-await-in-loop
    await waitForHumanIfChallenged(page);
    // eslint-disable-next-line no-await-in-loop
    await sleep(500);
  }
  return undefined;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function login(ctx: any, username: string, password: string): Promise<void> {
  log('Logging in to 8a.nu...');
  const page = await ctx.newPage();
  try {
    const response = await page.goto(buildAuthUrl());
    await waitForHumanIfChallenged(page, response);

    // A persisted Keycloak SSO cookie in the profile may redirect straight
    // through without showing the form at all.
    const usernameField = await page.$('#username');
    if (usernameField) {
      await page.fill('#username', username);
      await page.fill('#password', password);
      await page.click('#kc-login');
    }

    // The flow can bounce through Keycloak twice before landing (the first
    // pass appears to prime Cloudflare's clearance on www.8a.nu, the second
    // completes) so poll for the cookie rather than trusting a single
    // navigation/load-state heuristic.
    const sessionCookie = await pollForSessionCookie(ctx, page, HUMAN_WAIT_TIMEOUT_MS);
    if (!sessionCookie) {
      throw new Error('Login timed out without a nu8a_session cookie appearing - check credentials or whether the login page shape changed');
    }
    log('Logged in.');
  } finally {
    await page.close();
  }
}

async function ensureSession(): Promise<void> {
  const ctx = await getContext();

  if (!forceRelogin && isCookieStillValid(await findSessionCookie(ctx))) {
    return;
  }

  const username = process.env.EIGHTA_ADMIN_USER;
  const password = process.env.EIGHTA_ADMIN_PASSWORD;
  if (!username || !password) {
    throw new Error('EIGHTA_ADMIN_USER and EIGHTA_ADMIN_PASSWORD must be set in the environment');
  }

  await login(ctx, username, password);
  forceRelogin = false;
}

export async function fetchAscents(userId: string, pageSize: number): Promise<any> {
  await ensureSession();
  const page = await context!.newPage();
  try {
    const url = `https://www.8a.nu/api/unification/ascent/v1/web/users/${userId}/ascents?category=bouldering&pageIndex=0&pageSize=${pageSize}`;
    let response = await page.goto(url);
    if (isChallengeResponse(response)) {
      await waitForHumanIfChallenged(page, response);
      response = await page.goto(url);
    }
    if (!response) {
      throw new Error(`No response navigating to ${url}`);
    }
    const isAuthFailure = response.status() === 401 || response.status() === 403;
    if (isAuthFailure && !isChallengeResponse(response)) {
      // Session may have expired server-side even though the cookie still
      // looks valid locally - force a fresh login on the next call.
      forceRelogin = true;
    }
    if (!response.ok()) {
      throw new Error(`Ascents fetch for ${userId} failed: HTTP ${response.status()}`);
    }
    return await response.json();
  } finally {
    await page.close();
  }
}

// pageSize=0 (intended to discover a true grand total before re-fetching)
// returns a hard HTTP 500 from 8a.nu's API, and a small pageSize just echoes
// itself back as `totalItems` rather than the real count - so there's no
// working way to discover the total up front. Matching the manual workflow's
// own approach: just request a single page comfortably larger than anyone's
// real ticklist.
const MAX_ASCENTS_PAGE_SIZE = 10000;

export async function fetchAllAscents(userId: string): Promise<any> {
  return fetchAscents(userId, MAX_ASCENTS_PAGE_SIZE);
}

const DEFAULT_JITTER_MIN_MS = 500;
const DEFAULT_JITTER_MAX_MS = 5000;

// Small random delay to insert between consecutive 8a.nu calls (e.g. when
// looping over many users in a batch) so the traffic pattern doesn't look
// like a metronomic bot hammering the API back-to-back.
export function sleepJitter(
  minMs: number = DEFAULT_JITTER_MIN_MS,
  maxMs: number = DEFAULT_JITTER_MAX_MS,
): Promise<void> {
  const delay = minMs + Math.random() * (maxMs - minMs);
  return sleep(delay);
}

// Closing the persistent context cleanly makes Chrome flush cookies to disk,
// so the next run can reuse the saved login/clearance. Always prefer this to
// killing the process.
export async function closeEightABrowser(): Promise<void> {
  if (context) {
    const ctx = context;
    context = null;
    await ctx.close();
  }
}
