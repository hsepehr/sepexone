import dotenv from 'dotenv';

// Imported first by server.ts so every module sees the final environment.
dotenv.config();

// Firebase App Hosting: all server settings copied from Cloud Run live in ONE Secret Manager secret
// (sepex-server-env, a JSON object {"NAME": "value"}), exposed as SERVER_ENV_JSON. Variables set
// directly (apphosting.yaml, console, Cloud Run) always win over values from this secret.
const blob = (process.env.SERVER_ENV_JSON || '').trim();
if (blob) {
  try {
    const parsed = JSON.parse(blob) as Record<string, unknown>;
    let added = 0;
    for (const [name, value] of Object.entries(parsed)) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(name) || value === null || value === undefined) continue;
      if (process.env[name] !== undefined && process.env[name] !== '') continue;
      process.env[name] = String(value);
      added++;
    }
    console.log(`[env] loaded ${added} settings from SERVER_ENV_JSON`);
  } catch {
    console.error('[env] SERVER_ENV_JSON is not valid JSON; ignoring it');
  }
  delete process.env.SERVER_ENV_JSON;
}
