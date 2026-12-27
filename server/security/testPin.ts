/** For tests only: a PIN for an account, already entered, for tests that are about something else. */
import crypto from 'node:crypto';
import type pg from 'pg';
import type { Proof } from './guard.ts';

export async function withPin(uid: string, pool: pg.Pool, proof: Proof = {}): Promise<Proof> {
  await pool.query('INSERT INTO user_pins (uid, key_id, salt, hash) VALUES ($1, 1, $2, $2) ON CONFLICT (uid) DO NOTHING', [uid, crypto.randomBytes(32)]);
  return { pin: (await pool.query<{ hash: Buffer }>('SELECT hash FROM user_pins WHERE uid = $1', [uid])).rows[0].hash, ...proof };
}
