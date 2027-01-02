import type { Express, Request, Response } from 'express';
import { isLedgerConfigured } from '../ledger/db.ts';
import { fail, requireAdmin } from '../payments/routes.ts';
import type { SecureRouteDeps } from '../secureRoutes.ts';
import { TokenBoard, TokenError } from './tokens.ts';

export function registerTokenRoutes(app: Express, deps: SecureRouteDeps): void {
  const board = new TokenBoard();
  const route = (method: 'get' | 'post', path: string, fallback: string, run: (req: Request) => Promise<unknown>, cache = 'private, no-store') =>
    app[method](path, async (req: Request, res: Response) => {
      try {
        if (!isLedgerConfigured()) throw new TokenError(503, 'The database is not configured yet');
        const out = await run(req);
        res.setHeader('Cache-Control', cache);
        res.json(out);
      } catch (err) {
        fail(res, err, fallback);
      }
    });

  route('get', '/api/tokens', 'Could not load the tokens', () => board.list(), 'public, max-age=15');
  route('get', '/api/tokens/:address/trades', 'Could not load the trades', (req) => board.trades(req.params.address), 'public, max-age=15');
  route('get', '/api/tokens/:address', 'Could not load the token', (req) => board.one(req.params.address), 'public, max-age=15');

  route('get', '/api/admin/tokens', 'Could not load the tokens', async (req) => {
    await requireAdmin(req, deps);
    return board.adminList();
  });
  const admin = (path: string, fallback: string, run: (body: Record<string, unknown>, uid: string) => Promise<unknown>) =>
    route('post', `/api/admin/tokens/${path}`, fallback, async (req) => {
      const { uid } = await requireAdmin(req, deps);
      await run(req.body || {}, uid);
      return board.adminList();
    });
  admin('add', 'Could not add the token', (b, uid) => board.add(b.address, uid));
  admin('save', 'Could not save the token', (b, uid) => board.save(b, uid));
  admin('visible', 'Could not change the token', (b, uid) => board.setVisible(b.address, b.visible, uid));
  admin('move', 'Could not move the token', (b, uid) => board.move(b.address, b.up, uid));
  admin('remove', 'Could not remove the token', (b) => board.remove(b.address));
  admin('check', 'Could not check the token', (b) => board.recheck(b.address));
}
