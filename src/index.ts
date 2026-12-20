import express from 'express';
import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import { closeEightABrowser, fetchAllAscents, sleepJitter } from './eightA-auth';
import { checkAndRecordUpdate } from './update-rate-limit';
import { processScorecard } from './scorecard-processor';

dotenv.config({ quiet: true });

const app = express();
const port = 8091; // default port to listen

const rawJsonDir = path.join(__dirname, '..', 'raw-8a-json');
const outJsonDir = path.join(__dirname, '..', 'out-json');

interface Friend {
  userSlug: string;
  enabled: boolean;
}

const friends: Friend[] = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'friends.json'), 'utf-8'));

function loadUserTokens(): Record<string, string> {
  try {
    return JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'user-tokens.json'), 'utf-8'));
  } catch (e) {
    return {};
  }
}

// Writes both the raw API response (a backup, and an input scraper.py can
// still process manually via --use_manual_json) and the fully processed,
// sorted/deduped file ready to copy into personal-site-vue - no separate
// scraper.py run needed for the normal path anymore.
function writeScorecard(userId: string, data: any): void {
  fs.mkdirSync(rawJsonDir, { recursive: true });
  fs.writeFileSync(path.join(rawJsonDir, `${userId}.json`), JSON.stringify(data));

  fs.mkdirSync(outJsonDir, { recursive: true });
  fs.writeFileSync(path.join(outJsonDir, `${userId}.json`), processScorecard(data));
}

function requireBearerToken(expected: string | undefined, req: any): boolean {
  const auth = req.headers.authorization;
  return !!expected && auth === `Bearer ${expected}`;
}

app.get('/:userId', (req: any, res: any) => {
  // eslint-disable-next-line no-console
  console.log(`Request Path: ${req.url}`);
  fetchAllAscents(req.params.userId)
    .then((data: unknown) => res.send(data))
    .catch((e: Error) => res.send({ statusCode: 500, error: e.message }));
});

// Admin-only: refresh every enabled friend's scorecard in one batch,
// replacing the old manual "log in, visit each URL, save the JSON" workflow.
// Runs as a fire-and-forget background job (see below) rather than being
// awaited inline, since a full sweep of the friend list - now with jitter
// between calls - can take a while and there's no need to hold the HTTP
// request open for it.
interface UpdateAllJob {
  status: 'running' | 'completed';
  startedAt: number;
  finishedAt?: number;
  results: Record<string, string>;
}

let currentJob: UpdateAllJob | null = null;

async function runUpdateAllJob(userIds: string[]): Promise<void> {
  // eslint-disable-next-line no-restricted-syntax
  for (const [index, userId] of userIds.entries()) {
    if (index > 0) {
      // eslint-disable-next-line no-await-in-loop
      await sleepJitter();
    }
    try {
      // eslint-disable-next-line no-await-in-loop
      const data = await fetchAllAscents(userId);
      writeScorecard(userId, data);
      currentJob!.results[userId] = 'ok';
    } catch (e) {
      currentJob!.results[userId] = `error: ${(e as Error).message}`;
    }
  }
  // Close Chrome cleanly before reporting completion: that flushes the
  // persistent profile's cookies to disk, so the next run reuses the login
  // and Cloudflare clearance even if this process is then killed hard.
  try {
    await closeEightABrowser();
  } catch (e) {
    // eslint-disable-next-line no-console
    console.error('Failed to close the 8a.nu browser:', e);
  }
  currentJob!.status = 'completed';
  currentJob!.finishedAt = Date.now();
}

app.post('/admin/update-all', (req: any, res: any) => {
  if (!requireBearerToken(process.env.EIGHTA_ADMIN_API_TOKEN, req)) {
    res.status(401).send({ error: 'unauthorized' });
    return;
  }

  if (currentJob && currentJob.status === 'running') {
    res.status(409).send({ error: 'update-all already running', job: currentJob });
    return;
  }

  const enabledUserIds = friends.filter((f) => f.enabled).map((f) => f.userSlug);
  const results: Record<string, string> = {};
  friends.forEach((f) => {
    results[f.userSlug] = f.enabled ? 'pending' : 'skipped (disabled)';
  });

  currentJob = { status: 'running', startedAt: Date.now(), results };
  res.status(202).send({ status: 'started', totalUsers: enabledUserIds.length });

  runUpdateAllJob(enabledUserIds).catch((e) => {
    // eslint-disable-next-line no-console
    console.error('update-all job crashed:', e);
  });
});

// Admin-only: poll progress/results of the current or most recent
// /admin/update-all run.
app.get('/admin/update-all/status', (req: any, res: any) => {
  if (!requireBearerToken(process.env.EIGHTA_ADMIN_API_TOKEN, req)) {
    res.status(401).send({ error: 'unauthorized' });
    return;
  }

  if (!currentJob) {
    res.status(404).send({ error: 'no update-all job has run yet' });
    return;
  }

  res.send(currentJob);
});

// Scaffolded self-serve refresh for a single user, gated by a per-user token
// (see user-tokens.json) and rate-limited (see src/update-rate-limit.ts).
// Not exposed publicly yet - localhost only until that's a deliberate decision.
app.post('/update/:userId', (req: any, res: any) => {
  const { userId } = req.params;
  const userTokens = loadUserTokens();

  if (!requireBearerToken(userTokens[userId], req)) {
    res.status(401).send({ error: 'unauthorized' });
    return;
  }

  const rateLimitCheck = checkAndRecordUpdate(userId);
  if (!rateLimitCheck.allowed) {
    res.status(429).send({ error: rateLimitCheck.reason });
    return;
  }

  fetchAllAscents(userId)
    .then((data: unknown) => {
      writeScorecard(userId, data);
      res.send({ status: 'ok' });
    })
    .catch((e: Error) => res.status(500).send({ error: e.message }));
});

// Close Chrome cleanly on shutdown so the persistent profile's cookies are
// flushed to disk (see closeEightABrowser).
(['SIGINT', 'SIGTERM'] as NodeJS.Signals[]).forEach((signal) => {
  process.once(signal, () => {
    closeEightABrowser()
      .catch(() => undefined)
      .then(() => process.exit(0));
  });
});

// start the Express server
app.listen(port, () => {
  // eslint-disable-next-line no-console
  console.log(`server started at http://localhost:${port}`);
});
