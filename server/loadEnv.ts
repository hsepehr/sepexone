import dotenv from 'dotenv';

// Imported first by server.ts so every module sees the final environment.
dotenv.config();

// Firebase App Hosting: all server settings copied from Cloud Run live in ONE Secret Manager secret
// (sepex-server-env, a JSON object {"NAME": "value"}), exposed as SERVER_ENV_JSON. Variables set
// directly (apphosting.yaml, console, Cloud Run) always win over values from this secret.
const blob = (process.env.SERVER_ENV_JSON || '').trim();
/** One JSON object, or several written one after another (merged; later values win). */
export function parseEnvBlob(text: string): Record<string, unknown> | null {
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    // fall through: maybe several objects, e.g. "{...}\n{...}" after a manual edit
  }
  const out: Record<string, unknown> = {};
  let found = 0;
  for (const chunk of text.split(/(?<=\})\s*[\r\n,]+\s*(?=\{)/)) {
    try {
      const obj = JSON.parse(chunk) as unknown;
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
        Object.assign(out, obj);
        found++;
      }
    } catch {
      return null;
    }
  }
  return found ? out : null;
}

if (blob) {
  const parsed = parseEnvBlob(blob);
  if (parsed) {
    let added = 0;
    for (const [name, value] of Object.entries(parsed)) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(name) || value === null || value === undefined) continue;
      if (process.env[name] !== undefined && process.env[name] !== '') continue;
      process.env[name] = String(value);
      added++;
    }
    console.log(`[env] loaded ${added} settings from SERVER_ENV_JSON`);
  } else {
    console.error('[env] SERVER_ENV_JSON is not valid JSON; ignoring it');
  }
  delete process.env.SERVER_ENV_JSON;
}
