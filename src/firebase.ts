import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import { doc, getDocFromServer, getFirestore } from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

const app = initializeApp(firebaseConfig);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const auth = getAuth(app);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null,
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function testFirestoreConnection(): Promise<boolean> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
    return false;
  }
}

/**
 * POST JSON to our own API with the signed-in user's Firebase ID token.
 * The server verifies the token; never send uid/role from the client.
 */
export async function authedPost<T = Record<string, unknown>>(
  url: string,
  body: unknown,
): Promise<{ ok: boolean; status: number; data: T & { error?: string } }> {
  const current = auth.currentUser;
  if (!current) throw new Error('Please sign in first.');
  const idToken = await current.getIdToken();
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
    body: JSON.stringify(body ?? {}),
  });
  let data = {} as T & { error?: string };
  try {
    data = (await res.json()) as T & { error?: string };
  } catch {
    // non-JSON error body
  }
  return { ok: res.ok, status: res.status, data };
}

/** GET our own API with the signed-in user's Firebase ID token. */
export async function authedGet<T = Record<string, unknown>>(
  url: string,
): Promise<{ ok: boolean; status: number; data: T & { error?: string } }> {
  const current = auth.currentUser;
  if (!current) throw new Error('Please sign in first.');
  const idToken = await current.getIdToken();
  const res = await fetch(url, { headers: { Authorization: `Bearer ${idToken}` } });
  let data = {} as T & { error?: string };
  try {
    data = (await res.json()) as T & { error?: string };
  } catch {
    // non-JSON error body
  }
  return { ok: res.ok, status: res.status, data };
}

/** PATCH JSON to our own API with the signed-in user's Firebase ID token. */
export async function authedPatch<T = Record<string, unknown>>(
  url: string,
  body: unknown,
): Promise<{ ok: boolean; status: number; data: T & { error?: string } }> {
  const current = auth.currentUser;
  if (!current) throw new Error('Please sign in first.');
  const idToken = await current.getIdToken();
  const res = await fetch(url, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
    body: JSON.stringify(body ?? {}),
  });
  let data = {} as T & { error?: string };
  try {
    data = (await res.json()) as T & { error?: string };
  } catch {
    // non-JSON error body
  }
  return { ok: res.ok, status: res.status, data };
}

/** DELETE on our own API with the signed-in user's Firebase ID token. */
export async function authedDelete<T = Record<string, unknown>>(
  url: string,
): Promise<{ ok: boolean; status: number; data: T & { error?: string } }> {
  const current = auth.currentUser;
  if (!current) throw new Error('Please sign in first.');
  const idToken = await current.getIdToken();
  const res = await fetch(url, { method: 'DELETE', headers: { Authorization: `Bearer ${idToken}` } });
  let data = {} as T & { error?: string };
  try {
    data = (await res.json()) as T & { error?: string };
  } catch {
    // non-JSON error body
  }
  return { ok: res.ok, status: res.status, data };
}
