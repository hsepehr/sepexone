import type { IncomingMessage, ServerResponse } from 'node:http';
import { createApp } from '../server.ts';

// One Vercel Function serves every /api/* route (and the two small JSON/SVG routes) with the same
// Express app Cloud Run runs. The app is built once per warm instance and reused.
let appPromise: ReturnType<typeof createApp> | null = null;

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (!appPromise) {
    appPromise = createApp().catch((err) => {
      appPromise = null;
      throw err;
    });
  }
  const app = await appPromise;
  app(req as Parameters<typeof app>[0], res as Parameters<typeof app>[1]);
}
