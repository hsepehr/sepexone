/**
 * HTTP routes for BNB Smart Chain (BEP20): EVM wallet verification, deposits by tx hash, and the admin
 * side of the BSC hot wallet (listings, limits, deposit address, emergency stop). No key is ever here.
 */
import type { Express, Response } from 'express';
import { checkProofPayload, createProofPayload } from '../chain/tonProof.ts';
import { createBscClient, normalizeEvmAddress, type BscClient } from '../chain/bscClient.ts';
import { getPool } from '../ledger/db.ts';
import { requireUser, type SecureRouteDeps } from '../secureRoutes.ts';
import {
  bscHotBalance,
  bscSettings,
  claimBscDeposit,
  claimUnmatchedBscDeposits,
  evmVerifyMessage,
  loadBscListings,
  loadListings,
  setBscDepositAddress,
  setBscPaused,
  toLedger,
  BSC_DEPOSIT_CONFIRMATIONS,
} from './bsc.ts';
import { BSC_HEARTBEAT_KEY, CRON_HEARTBEAT_KEY, readHeartbeat } from './hotWallet.ts';
import { claimUnmatchedFuturesDeposits } from './futures.ts';
import { fail, proofSecret, requireAdmin } from './routes.ts';
import { wakeSigner } from './signerWake.ts';
import { linkWallet, parseAmount, WithdrawalError } from './withdrawals.ts';
import { confirmable } from '../security/routes.ts';
import { alertUser, newWalletAlert } from '../auth/securityAlerts.ts';

let clientOverride: BscClient | null = null;
/** Tests replace the chain with a fake. */
export function setBscClientForTests(c: BscClient | null) {
  clientOverride = c;
}
const bscClient = () => clientOverride || createBscClient();

/** Balances of a wallet in the BEP20 tokens open for deposit, by ledger code, in ledger units. */
export async function bscWalletBalances(input: string): Promise<Record<string, string>> {
  const address = normalizeEvmAddress(input);
  if (!address) throw new WithdrawalError(400, 'Invalid wallet address');
  const client = bscClient();
  const listings = (await loadBscListings(getPool())).filter((l) => l.deposits_enabled);
  const units = await Promise.all(listings.map((l) => (l.contract_address ? client.getTokenBalance(l.contract_address, address) : client.getBalance(address))));
  return Object.fromEntries(listings.map((l, i) => [l.asset, toLedger(units[i], l).toString()]));
}

const CODE_RE = /^[A-Z0-9]{2,16}$/;
const AMOUNT_FIELDS = ['min_deposit', 'min_withdrawal', 'withdrawal_fee', 'auto_approve_max', 'hot_daily_cap', 'hot_low_balance'] as const;
const FLAG_FIELDS = ['deposits_enabled', 'withdrawals_enabled'] as const;

function units(value: unknown, decimals: number, field: string): bigint {
  try {
    return parseAmount(String(value), decimals);
  } catch (err) {
    throw new WithdrawalError(400, `${field}: ${(err as Error).message}`);
  }
}

/** Switches and limits of one listing; amounts in whole tokens. daily_withdrawal_cap is per user, on the asset. */
export async function patchListing(network: 'BSC' | 'FUTURES', code: string, patch: Record<string, unknown>, adminUid: string): Promise<void> {
  const pool = getPool();
  const l = (await loadListings(pool, network, { includeInactive: true })).find((x) => x.asset === code);
  if (!l) throw new WithdrawalError(404, `${code} is not listed on ${network}`);
  const sets: string[] = [];
  const vals: unknown[] = [code];
  const add = (col: string, v: unknown) => {
    vals.push(v);
    sets.push(`${col} = $${vals.length}`);
  };
  for (const f of FLAG_FIELDS) {
    if (patch[f] === undefined) continue;
    if (typeof patch[f] !== 'boolean') throw new WithdrawalError(400, `${f} must be true or false`);
    add(f, patch[f]);
  }
  for (const f of AMOUNT_FIELDS) if (patch[f] !== undefined) add(f, units(patch[f], l.decimals, f).toString());
  const cap = patch.daily_withdrawal_cap !== undefined ? units(patch.daily_withdrawal_cap, l.decimals, 'daily_withdrawal_cap') : null;
  if (!sets.length && cap === null) throw new WithdrawalError(400, 'Nothing to change');
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    if (sets.length) {
      add('updated_by', adminUid);
      sets.push('updated_at = now()');
      await c.query(`UPDATE asset_networks SET ${sets.join(', ')} WHERE asset = $1 AND network = '${network}'`, vals);
    }
    if (cap !== null) {
      await c.query('UPDATE assets SET daily_withdrawal_cap = $2, updated_by = $3 WHERE code = $1', [code, cap.toString(), adminUid]);
    }
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    c.release();
  }
}

export function registerBscRoutes(app: Express, deps: SecureRouteDeps, needLedger: (res: Response) => boolean): void {
  /* ---------- EVM wallet verification (personal_sign of a one-time code) ---------- */
  app.get('/api/wallet/evm/payload', async (req, res) => {
    try {
      const user = await requireUser(req, deps);
      const address = normalizeEvmAddress(String(req.query.address || ''));
      if (!address) throw new WithdrawalError(400, 'Invalid wallet address');
      const payload = createProofPayload(proofSecret(), user.uid);
      res.json({ payload, message: evmVerifyMessage(address, payload) });
    } catch (err) {
      fail(res, err, 'Could not create verification message');
    }
  });

  app.post('/api/wallet/evm/verify', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const body = req.body as { address?: unknown; payload?: unknown; signature?: unknown };
      const address = normalizeEvmAddress(String(body.address || ''));
      const payload = String(body.payload || '');
      const signature = String(body.signature || '');
      if (!address) throw new WithdrawalError(400, 'Invalid wallet address');
      if (!/^0x[0-9a-fA-F]{130,}$/.test(signature) || signature.length > 20_000) throw new WithdrawalError(400, 'Invalid signature');
      if (!checkProofPayload(proofSecret(), user.uid, payload)) throw new WithdrawalError(400, 'The verification code expired, please try again');
      const ok = await bscClient()
        .verifyMessage(address, evmVerifyMessage(address, payload), signature)
        .catch(() => false);
      if (!ok) throw new WithdrawalError(400, 'The signature does not match this wallet');
      const pool = getPool();
      const isNew = await confirmable(user.uid, req.body, deps, (proof) => linkWallet(user.uid, 'BSC', address, null, proof));
      if (!isNew) {
        const owner = await pool.query<{ uid: string }>(`SELECT uid FROM wallet_links WHERE chain = 'BSC' AND address = $1`, [address]);
        if (owner.rows[0]?.uid !== user.uid) throw new WithdrawalError(409, 'This wallet is already linked to another account');
      } else {
        await alertUser(user.uid, newWalletAlert('BSC', address), deps);
      }
      const claimed = (await claimUnmatchedBscDeposits(pool, user.uid, address)) + (await claimUnmatchedFuturesDeposits(pool, user.uid, address));
      res.json({ verified: true, address, claimedDeposits: claimed });
    } catch (err) {
      fail(res, err, 'Wallet verification failed');
    }
  });

  /* ---------- user: BSC deposit/withdrawal settings, deposits by tx hash ---------- */
  app.get('/api/bsc/info', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireUser(req, deps);
      const pool = getPool();
      const settings = await bscSettings(pool);
      const listings = await loadBscListings(pool);
      res.json({
        depositAddress: settings.depositAddress,
        confirmations: Number(BSC_DEPOSIT_CONFIRMATIONS),
        assets: listings
          .filter((l) => l.deposits_enabled || l.withdrawals_enabled)
          .map((l) => ({
            code: l.asset,
            decimals: l.decimals,
            contract: l.contract_address,
            onchainDecimals: l.onchain_decimals,
            depositsEnabled: l.deposits_enabled && Boolean(settings.depositAddress),
            withdrawalsEnabled: l.withdrawals_enabled,
            minDeposit: l.min_deposit,
            min: l.min_withdrawal,
            fee: l.withdrawal_fee,
            dailyCap: l.daily_withdrawal_cap,
          })),
      });
    } catch (err) {
      fail(res, err, 'Could not load BSC settings');
    }
  });

  // Per instance: one claim per user every 3 seconds is plenty (each claim is a few RPC calls).
  const lastClaim = new Map<string, number>();
  app.post('/api/bsc/deposits/claim', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const user = await requireUser(req, deps);
      const t = lastClaim.get(user.uid) || 0;
      if (Date.now() - t < 3000) throw new WithdrawalError(429, 'Please wait a moment and try again');
      lastClaim.set(user.uid, Date.now());
      if (lastClaim.size > 5000) lastClaim.clear();
      const result = await claimBscDeposit(getPool(), bscClient(), user.uid, String((req.body as { txHash?: unknown }).txHash || ''));
      res.json(result);
    } catch (err) {
      fail(res, err, 'Could not check the deposit');
    }
  });

  /* ---------- admin ---------- */
  app.get('/api/admin/bsc', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      await requireAdmin(req, deps);
      const pool = getPool();
      const hot = normalizeEvmAddress(process.env.BSC_HOT_WALLET_ADDRESS || '');
      const settings = await bscSettings(pool);
      const listings = await loadBscListings(pool, { includeInactive: true });
      const usage = await pool.query<{ asset: string; used: string }>(
        `SELECT asset, coalesce(sum(net_amount), 0)::text AS used FROM withdrawals
          WHERE network = 'BSC' AND auto_approved_at > now() - interval '24 hours' AND status NOT IN ('cancelled', 'rejected') GROUP BY asset`,
      );
      const waiting = await pool.query<{ asset: string; n: string }>(
        `SELECT asset, count(*)::text AS n FROM withdrawals WHERE network = 'BSC' AND status IN ('approved', 'signing') GROUP BY asset`,
      );
      const client = bscClient();
      const cache = new Map<string, bigint>();
      let balanceError: string | null = null;
      let bnb: string | null = null;
      if (hot) {
        try {
          bnb = (await bscHotBalance(client, hot, { asset: 'BNB', contract_address: null }, cache)).toString();
        } catch (err) {
          balanceError = String((err as Error).message || err).slice(0, 200);
        }
      }
      const assets = [];
      for (const l of listings) {
        let balance: string | null = null;
        if (hot && !balanceError) {
          try {
            balance = toLedger(await bscHotBalance(client, hot, l, cache), l).toString();
          } catch (err) {
            balanceError = String((err as Error).message || err).slice(0, 200);
          }
        }
        assets.push({
          code: l.asset,
          decimals: l.decimals,
          contract: l.contract_address,
          onchainDecimals: l.onchain_decimals,
          depositsEnabled: l.deposits_enabled,
          withdrawalsEnabled: l.withdrawals_enabled,
          minDeposit: l.min_deposit,
          minWithdrawal: l.min_withdrawal,
          withdrawalFee: l.withdrawal_fee,
          dailyWithdrawalCap: l.daily_withdrawal_cap,
          autoApproveMax: l.auto_approve_max,
          hotDailyCap: l.hot_daily_cap,
          lowBalance: l.hot_low_balance,
          balance,
          usedToday: usage.rows.find((r) => r.asset === l.asset)?.used || '0',
          queued: Number(waiting.rows.find((r) => r.asset === l.asset)?.n || 0),
        });
      }
      const hb = await readHeartbeat(pool, BSC_HEARTBEAT_KEY);
      const cron = await readHeartbeat(pool, CRON_HEARTBEAT_KEY);
      res.json({
        address: hot,
        bnbBalance: bnb,
        depositAddress: settings.depositAddress,
        paused: settings.paused,
        signer: hb
          ? {
              lastSeen: hb.at,
              secondsAgo: Math.max(0, Math.round((Date.now() - new Date(hb.at).getTime()) / 1000)),
              result: hb.result,
              error: hb.error,
              version: hb.version || null,
              intervalSeconds: Math.round((hb.intervalMs || 1_800_000) / 1000),
              cronSecondsAgo: cron?.at ? Math.max(0, Math.round((Date.now() - new Date(cron.at).getTime()) / 1000)) : null,
              address: hb.address,
              addressMatches: !hot || !hb.address || hb.address.toLowerCase() === hot,
            }
          : null,
        balanceError,
        assets,
      });
    } catch (err) {
      fail(res, err, 'Could not load the BSC hot wallet');
    }
  });

  app.post('/api/admin/bsc/pause', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const paused = (req.body as { paused?: unknown }).paused;
      if (typeof paused !== 'boolean') throw new WithdrawalError(400, 'paused must be true or false');
      await setBscPaused(getPool(), paused, admin.uid);
      if (!paused) wakeSigner('BSC payouts switched on');
      res.json({ paused: (await bscSettings(getPool())).paused });
    } catch (err) {
      fail(res, err, 'Could not change the BSC switch');
    }
  });

  app.post('/api/admin/bsc/deposit-address', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const address = String((req.body as { address?: unknown }).address || '');
      res.json({ depositAddress: await setBscDepositAddress(getPool(), address, admin.uid) });
    } catch (err) {
      fail(res, err, 'Could not save the deposit address');
    }
  });

  /**
   * Adds a token on BSC: { asset, contract } where contract is a BEP20 address or "native" (BNB).
   * Decimals are read from the token contract. A new asset code is created as a BSC asset; an existing
   * code (e.g. USDT) gets BSC as a second network with the same balance. Starts switched off.
   */
  app.post('/api/admin/bsc/networks', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      const body = req.body as { asset?: unknown; contract?: unknown; name?: unknown };
      const code = String(body.asset || '').trim().toUpperCase();
      if (!CODE_RE.test(code)) throw new WithdrawalError(400, 'Code must be 2-16 letters/digits');
      const contractText = String(body.contract || '').trim();
      const native = contractText.toLowerCase() === 'native' || contractText === '';
      const contract = native ? null : normalizeEvmAddress(contractText);
      if (!native && !contract) throw new WithdrawalError(400, 'Invalid BEP20 contract address');
      let onchainDecimals = 18;
      let symbol = 'BNB';
      if (contract) {
        try {
          ({ decimals: onchainDecimals, symbol } = await bscClient().tokenMeta(contract));
        } catch {
          throw new WithdrawalError(400, 'Could not read this token on BSC (is it a BEP20 contract on BNB Smart Chain?)');
        }
        if (!Number.isInteger(onchainDecimals) || onchainDecimals < 0 || onchainDecimals > 36) {
          throw new WithdrawalError(400, 'Token decimals are out of range');
        }
      }
      const pool = getPool();
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        const existing = await c.query<{ chain: string; decimals: number; contract_address: string | null; delisted_at: Date | null }>(
          'SELECT chain, decimals, contract_address, delisted_at FROM assets WHERE code = $1 FOR UPDATE',
          [code],
        );
        const old = existing.rows[0];
        let created = false;
        let restored = false;
        if (!existing.rowCount) {
          const name = String(body.name || '').trim().slice(0, 64) || symbol.slice(0, 64);
          await c.query(
            `INSERT INTO assets (code, name, chain, decimals, contract_address, updated_by) VALUES ($1, $2, 'BSC', $3, $4, $5)`,
            [code, name, Math.min(onchainDecimals, 18), contract, admin.uid],
          );
          created = true;
        } else if (old.delisted_at) {
          // Re-adding a deleted token with the same contract and decimals restores it, switched off like a new one.
          const same =
            old.chain === 'BSC' &&
            old.decimals === Math.min(onchainDecimals, 18) &&
            (old.contract_address?.trim().toLowerCase() || null) === contract;
          if (!same) throw new WithdrawalError(409, `${code} was used before with another contract or network; pick another code`);
          await c.query('UPDATE assets SET delisted_at = NULL, is_active = true, updated_by = $2 WHERE code = $1', [code, admin.uid]);
          const net = await c.query(
            `UPDATE asset_networks SET deposits_enabled = false, withdrawals_enabled = false, updated_by = $3
              WHERE asset = $1 AND network = 'BSC' AND contract_address IS NOT DISTINCT FROM $2 AND onchain_decimals = $4`,
            [code, contract, admin.uid, onchainDecimals],
          );
          restored = Boolean(net.rowCount);
        }
        if (!restored) {
          await c.query(
            `INSERT INTO asset_networks (asset, network, contract_address, onchain_decimals, updated_by) VALUES ($1, 'BSC', $2, $3, $4)`,
            [code, contract, onchainDecimals, admin.uid],
          );
        }
        await c.query('COMMIT');
        res.json({ asset: code, contract, onchainDecimals, symbol, createdAsset: created });
      } catch (err) {
        await c.query('ROLLBACK').catch(() => {});
        if ((err as { code?: string }).code === '23505') throw new WithdrawalError(409, 'This token (or this code) is already listed on BSC');
        throw err;
      } finally {
        c.release();
      }
    } catch (err) {
      fail(res, err, 'Could not add the token');
    }
  });

  app.patch('/api/admin/bsc/networks/:asset', async (req, res) => {
    try {
      if (!needLedger(res)) return;
      const admin = await requireAdmin(req, deps);
      await patchListing('BSC', String(req.params.asset || '').toUpperCase(), (req.body || {}) as Record<string, unknown>, admin.uid);
      res.json({ ok: true });
    } catch (err) {
      fail(res, err, 'Could not update the BSC token');
    }
  });
}
