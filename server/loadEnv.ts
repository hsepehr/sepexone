import dotenv from 'dotenv';

// Imported first by server.ts so every module sees the final environment.
dotenv.config();

// Firebase App Hosting: all server settings copied from Cloud Run live in ONE Secret Manager secret
// (sepex-server-env, a JSON object {"NAME": "value"}), exposed as SERVER_ENV_JSON. Variables set
// directly (apphosting.yaml, console, Cloud Run) always win over values from this secret.
const blob = (process.env.SERVER_ENV_JSON || '').trim();
/**
 * Normally one JSON object. Also accepts several objects and NAME=value lines mixed together
 * (after manual edits of the secret); later values win. Returns null if nothing readable.
 */
export function parseEnvBlob(text: string): Record<string, unknown> | null {
  try {
    const one = JSON.parse(text) as unknown;
    if (one && typeof one === 'object' && !Array.isArray(one)) return one as Record<string, unknown>;
  } catch {
    // fall through to the tolerant reader
  }
  const out: Record<string, unknown> = {};
  let found = 0;
  let i = 0;
  while (i < text.length) {
    if (' \t\r\n,'.includes(text[i])) {
      i++;
      continue;
    }
    if (text[i] === '{') {
      // find the end of this object: try every closing brace until it parses
      let parsed = false;
      for (let j = text.indexOf('}', i); j >= 0; j = text.indexOf('}', j + 1)) {
        try {
          const obj = JSON.parse(text.slice(i, j + 1)) as unknown;
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
            Object.assign(out, obj);
            found++;
          }
          i = j + 1;
          parsed = true;
          break;
        } catch {
          // keep looking
        }
      }
      if (parsed) continue;
    }
    let end = text.indexOf('\n', i);
    if (end < 0) end = text.length;
    const m = /^(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=\s*(.*)$/.exec(text.slice(i, end).trim());
    if (m) {
      let v = m[2].trim();
      if (v.length >= 2 && v[0] === v[v.length - 1] && (v[0] === '"' || v[0] === "'")) v = v.slice(1, -1);
      out[m[1]] = v;
      found++;
    }
    i = end;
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
