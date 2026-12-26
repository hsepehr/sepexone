import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import {
  linkWithPopup,
  onAuthStateChanged,
  signInWithCustomToken,
  signInWithPopup,
  signOut,
  type User,
} from 'firebase/auth';
import {
  collection,
  deleteField,
  doc,
  getDoc,
  onSnapshot,
  orderBy,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { useAccount } from 'wagmi';
import { runWhenVisible } from '../lib/autoRefresh';
import { isTelegramMiniApp, openInExternalBrowser } from '../lib/telegram';
import { useTonAddress } from '@tonconnect/ui-react';
import {
  auth,
  authedDelete,
  authedGet,
  authedPost,
  db,
  googleProvider,
  handleFirestoreError,
  OperationType,
  testFirestoreConnection,
} from '../firebase';
import type {
  CustomPool,
  EvmBalanceItem,
  JettonBalanceItem,
  Language,
  ListedToken,
  OrderlyHoldingItem,
  OrderlyOrderItem,
  OrderlyPositionItem,
  StakingConfig,
  StakingEpoch,
  StakingPlan,
  StakingPool,
  StakingPosition,
  StakingRewardLog,
  StakingWithdrawal,
  StakeLedgerItem,
  TonBalanceInfo,
  TxHistoryItem,
  TxType,
  UserProfile,
} from '../types/exchange';
import {
  clearStoredOrderlySession,
  discoverOrderlyAccounts,
  fetchOrderlyHoldings,
  fetchOrderlyOpenOrders,
  fetchOrderlyPositions,
  getStoredBrokerId,
  hasStoredOrderlySecret,
  setStoredBrokerId,
} from '../utils/orderlyClient';

const BOOTSTRAPPED_ADMIN_EMAIL = 'hamayoon.sepehr@gmail.com';

interface TelegramUser {
  id: number;
  username?: string;
  first_name?: string;
  last_name?: string;
  photo_url?: string;
}

/** member = signed in (Google or Telegram, has a stored profile); guest = only a wallet connected. */
export type AccountKind = 'member' | 'guest' | 'none';

interface TelegramLoginApi {
  auth: (
    options: { bot_id: number; request_access?: string | boolean; lang?: string },
    callback: (data: Record<string, unknown> | false) => void,
  ) => void;
}

/** Website Telegram login popup. Returns the signed Telegram data, or an error message. */
async function telegramWidgetLogin(language: string): Promise<Record<string, unknown> | string> {
  const cfg = (await fetch('/api/auth/telegram/config').then((r) => r.json())) as { enabled?: boolean; botId?: number };
  if (!cfg.enabled || !cfg.botId) return 'Telegram login is not set up on the server yet.';
  const api = await loadTelegramLoginApi();
  const data = await new Promise<Record<string, unknown> | false>((resolve) =>
    api.auth({ bot_id: cfg.botId as number, request_access: 'write', lang: language }, resolve),
  );
  hideTelegramGlobal();
  return data || 'Telegram login was cancelled.';
}

/**
 * The login widget leaves window.Telegram behind, and the wallet libraries then believe the page runs
 * inside Telegram (see index.html): wallet links break for the rest of the visit. Outside the Telegram
 * app, keep the widget's object to ourselves once the login is over and put it back for the next one.
 */
let hiddenTelegram: unknown;
function hideTelegramGlobal() {
  const w = window as unknown as { Telegram?: { WebApp?: unknown }; TelegramWebviewProxy?: unknown };
  if (!w.Telegram || w.Telegram.WebApp || w.TelegramWebviewProxy) return;
  hiddenTelegram = w.Telegram;
  try {
    delete w.Telegram;
  } catch {
    w.Telegram = undefined;
  }
}
function restoreTelegramGlobal() {
  const w = window as unknown as { Telegram?: unknown };
  if (hiddenTelegram && !w.Telegram) w.Telegram = hiddenTelegram;
}

let telegramWidgetScript: Promise<TelegramLoginApi> | null = null;
function loadTelegramLoginApi(): Promise<TelegramLoginApi> {
  restoreTelegramGlobal();
  const existing = (window as unknown as { Telegram?: { Login?: TelegramLoginApi } }).Telegram?.Login;
  if (existing) return Promise.resolve(existing);
  if (!telegramWidgetScript) {
    telegramWidgetScript = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = 'https://telegram.org/js/telegram-widget.js?22';
      el.async = true;
      el.onload = () => {
        const api = (window as unknown as { Telegram?: { Login?: TelegramLoginApi } }).Telegram?.Login;
        if (api) resolve(api);
        else reject(new Error('Telegram login could not load'));
      };
      el.onerror = () => {
        telegramWidgetScript = null;
        reject(new Error('Telegram login could not load. Check your connection.'));
      };
      document.head.appendChild(el);
    });
  }
  return telegramWidgetScript;
}

/** Tokens a project held for this Telegram user, paid by the sign-in that just happened. */
export interface ReceivedTransfer {
  asset: string;
  amount: string;
  from: string;
}

interface AuthBridgeContextValue {
  receivedTransfers: ReceivedTransfer[];
  clearReceivedTransfers: () => void;
  language: Language;
  setLanguage: (lang: Language) => void;
  user: User | null;
  authReady: boolean;
  profile: UserProfile | null;
  isAdmin: boolean;
  evmAddress: string;
  tonAddress: string;
  /** Wallets connected right now (evmAddress/tonAddress also fall back to the addresses saved in the profile). */
  liveEvmAddress: string;
  liveTonAddress: string;
  orderlyAccountId: string;
  orderlyKeyPublic: string;
  hasOrderlySecret: boolean;
  orderlyKeyValid: boolean;
  orderlyStatusError: string;
  activeOrderlyBroker: string;
  discoveredBrokers: Array<{ brokerId: string; accountId: string }>;
  setOrderlySession: (accountId: string, publicKey: string, brokerId?: string) => void;
  telegramUser: TelegramUser | null;
  telegramInitData: string;
  signInWithGoogle: () => Promise<void>;
  verifyTelegramSession: () => Promise<{ ok: boolean; message: string }>;
  /** Telegram sign-in on the website (popup); inside the Mini App it uses the Mini App session. */
  signInWithTelegram: () => Promise<{ ok: boolean; message: string }>;
  linkTelegram: () => Promise<{ ok: boolean; message: string }>;
  linkGoogle: () => Promise<{ ok: boolean; message: string }>;
  forgetSavedWallet: (kind: 'ton' | 'evm') => Promise<void>;
  /** Last automatic Telegram sign-in / link error inside the Mini App. */
  telegramAuthError: string;
  accountKind: AccountKind;
  accountName: string;
  accountHandle: string;
  avatarUrl: string;
  /** True when avatarUrl is a photo the user chose here, not the Telegram or Google one. */
  hasCustomPhoto: boolean;
  /** Saves the nickname; throws with a message to show. */
  saveNickname: (name: string) => Promise<void>;
  /** Saves a prepared image (see lib/avatarImage), or removes the chosen one with null. */
  savePhoto: (image: Blob | null) => Promise<void>;
  signInMethod: 'google' | 'telegram' | 'other' | '';
  signOutUser: () => Promise<void>;
  syncWalletsToProfile: () => Promise<void>;
  tonBalance: TonBalanceInfo | null;
  jettonBalances: JettonBalanceItem[];
  evmBalances: EvmBalanceItem[];
  orderlyHoldings: OrderlyHoldingItem[];
  orderlyPositions: OrderlyPositionItem[];
  orderlyOrders: OrderlyOrderItem[];
  orderlyUsdcBalance: number;
  balancesLoading: boolean;
  refreshBalances: () => Promise<void>;
  /** after a sent transaction: refresh now and again while it confirms */
  refreshBalancesAfterTx: () => void;
  listedTokens: ListedToken[];
  customPools: CustomPool[];
  stakingPools: StakingPool[];
  stakingConfig: StakingConfig | null;
  stakingPlans: StakingPlan[];
  stakeLedger: StakeLedgerItem[];
  stakingEpochs: StakingEpoch[];
  stakingPositions: StakingPosition[];
  stakingWithdrawals: StakingWithdrawal[];
  stakingRewardLogs: StakingRewardLog[];
  txHistory: TxHistoryItem[];
  dataLoading: boolean;
  logTransaction: (params: {
    type: TxType;
    chain: 'TON' | 'EVM' | 'ORDERLY';
    assetIn: string;
    assetOut?: string;
    amountIn: string;
    amountOut?: string;
    txHash: string;
    status?: 'pending' | 'confirmed' | 'failed';
  }) => Promise<void>;
  authModalOpen: boolean;
  setAuthModalOpen: (open: boolean) => void;
}

/** Last shown nickname and photo, so a reload does not flash the Google name before the profile arrives. */
const SHOWN_KEY = 'sepex_shown_profile';
interface ShownProfile {
  uid: string;
  name: string;
  photo: string;
}
function readShown(uid: string | undefined): ShownProfile | null {
  try {
    const s = JSON.parse(localStorage.getItem(SHOWN_KEY) || 'null') as ShownProfile | null;
    return s && uid && s.uid === uid ? s : null;
  } catch {
    return null;
  }
}

const AuthBridgeContext = createContext<AuthBridgeContextValue | null>(null);

export function AuthBridgeProvider({ children }: { children: React.ReactNode }) {
  const [language, setLanguageState] = useState<Language>(() => {
    if (typeof window !== 'undefined') {
      const saved = localStorage.getItem('sepex_lang');
      if (saved === 'en' || saved === 'fa') return saved;
    }
    return 'en';
  });
  const [user, setUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  /** The photo this user chose; null until the server has answered. */
  const [customPhoto, setCustomPhoto] = useState<{ uid: string; url: string } | null>(null);

  const [orderlyAccountId, setOrderlyAccountId] = useState<string>(() =>
    typeof window !== 'undefined' ? localStorage.getItem('sepex_orderly_account_id') || '' : '',
  );
  const [orderlyKeyPublic, setOrderlyKeyPublic] = useState<string>(() =>
    typeof window !== 'undefined' ? localStorage.getItem('sepex_orderly_public_key') || '' : '',
  );
  const [activeOrderlyBroker, setActiveOrderlyBroker] = useState<string>(() => getStoredBrokerId());
  const [orderlyKeyValid, setOrderlyKeyValid] = useState<boolean>(false);
  const [orderlyStatusError, setOrderlyStatusError] = useState<string>('');
  const [discoveredBrokers, setDiscoveredBrokers] = useState<Array<{ brokerId: string; accountId: string }>>([]);

  const [telegramUser, setTelegramUser] = useState<TelegramUser | null>(null);
  const [telegramInitData, setTelegramInitData] = useState('');
  const [tokenClaims, setTokenClaims] = useState<Record<string, unknown>>({});

  // Live Multi-Chain Wallet Balances State
  const [tonBalance, setTonBalance] = useState<TonBalanceInfo | null>(null);
  const [jettonBalances, setJettonBalances] = useState<JettonBalanceItem[]>([]);
  const [evmBalances, setEvmBalances] = useState<EvmBalanceItem[]>([]);
  const [orderlyHoldings, setOrderlyHoldings] = useState<OrderlyHoldingItem[]>([]);
  const [orderlyPositions, setOrderlyPositions] = useState<OrderlyPositionItem[]>([]);
  const [orderlyOrders, setOrderlyOrders] = useState<OrderlyOrderItem[]>([]);
  const [balancesLoading, setBalancesLoading] = useState(false);

  const [listedTokens, setListedTokens] = useState<ListedToken[]>([]);
  const [customPools, setCustomPools] = useState<CustomPool[]>([]);
  const [stakingPools, setStakingPools] = useState<StakingPool[]>([]);
  const [stakingConfig, setStakingConfig] = useState<StakingConfig | null>(null);
  const [stakingPlans, setStakingPlans] = useState<StakingPlan[]>([]);
  const [stakeLedger, setStakeLedger] = useState<StakeLedgerItem[]>([]);
  const [stakingEpochs, setStakingEpochs] = useState<StakingEpoch[]>([]);
  const [stakingPositions, setStakingPositions] = useState<StakingPosition[]>([]);
  const [stakingWithdrawals, setStakingWithdrawals] = useState<StakingWithdrawal[]>([]);
  const [stakingRewardLogs, setStakingRewardLogs] = useState<StakingRewardLog[]>([]);
  const [txHistory, setTxHistory] = useState<TxHistoryItem[]>([]);
  const [dataLoading, setDataLoading] = useState(true);
  const [authModalOpen, setAuthModalOpen] = useState(false);

  const { address: wagmiAddress } = useAccount();
  const tonConnectAddress = useTonAddress();

  const evmAddress = wagmiAddress || profile?.evmAddress || '';
  const tonAddress = tonConnectAddress || profile?.tonAddress || '';

  const setLanguage = useCallback((lang: Language) => {
    setLanguageState(lang);
    if (typeof window !== 'undefined') {
      localStorage.setItem('sepex_lang', lang);
    }
  }, []);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.documentElement.lang = language;
      document.documentElement.dir = language === 'fa' ? 'rtl' : 'ltr';
    }
  }, [language]);

  useEffect(() => {
    testFirestoreConnection();

    const tg = (window as unknown as {
      Telegram?: {
        WebApp?: {
          ready?: () => void;
          expand?: () => void;
          initData?: string;
          initDataUnsafe?: { user?: TelegramUser };
        };
      };
    }).Telegram?.WebApp;

    if (tg) {
      tg.ready?.();
      tg.expand?.();
      if (tg.initData) {
        setTelegramInitData(tg.initData);
      }
      if (tg.initDataUnsafe?.user) {
        setTelegramUser(tg.initDataUnsafe.user);
      }
    }
  }, []);

  const refreshBalances = useCallback(async () => {
    setBalancesLoading(true);
    try {
      const tasks: Promise<void>[] = [];

      if (tonAddress) {
        tasks.push(
          fetch(`/api/balances/ton/${encodeURIComponent(tonAddress)}`)
            .then((r) => r.json())
            .then((d: { ton?: TonBalanceInfo; jettons?: JettonBalanceItem[] }) => {
              if (d.ton) setTonBalance(d.ton);
              if (Array.isArray(d.jettons)) setJettonBalances(d.jettons);
            })
            .catch(() => {}),
        );
      } else {
        setTonBalance(null);
        setJettonBalances([]);
      }

      if (evmAddress) {
        const extraParam = listedTokens
          .filter((tok) => tok.chain === 'EVM' && tok.isActive && /^0x[a-fA-F0-9]{40}$/.test(tok.contractAddress))
          .slice(0, 15)
          .map((tok) => `${tok.chainId || 56}:${tok.contractAddress}:${tok.symbol}:${tok.decimals}`)
          .join(',');
        const evmUrl = extraParam
          ? `/api/balances/evm/${encodeURIComponent(evmAddress)}?extra=${encodeURIComponent(extraParam)}`
          : `/api/balances/evm/${encodeURIComponent(evmAddress)}`;
        tasks.push(
          fetch(evmUrl)
            .then((r) => r.json())
            .then((d: { balances?: EvmBalanceItem[] }) => {
              if (Array.isArray(d.balances)) setEvmBalances(d.balances);
            })
            .catch(() => {}),
        );
      } else {
        setEvmBalances([]);
      }

      if (orderlyAccountId && orderlyKeyPublic) {
        tasks.push(
          Promise.all([
            fetchOrderlyHoldings(orderlyAccountId, orderlyKeyPublic),
            fetchOrderlyPositions(orderlyAccountId, orderlyKeyPublic),
            fetchOrderlyOpenOrders(orderlyAccountId, orderlyKeyPublic),
          ])
            .then(([holdingsRes, positions, orders]) => {
              setOrderlyHoldings(holdingsRes.holdings);
              setOrderlyKeyValid(holdingsRes.authValid);
              setOrderlyStatusError(holdingsRes.errorMessage || '');
              setOrderlyPositions(positions);
              setOrderlyOrders(orders);
            })
            .catch(() => {
              setOrderlyKeyValid(false);
            }),
        );
      } else {
        setOrderlyHoldings([]);
        setOrderlyPositions([]);
        setOrderlyOrders([]);
        setOrderlyKeyValid(false);
        setOrderlyStatusError('');
      }

      await Promise.all(tasks);
    } finally {
      setBalancesLoading(false);
    }
  }, [evmAddress, listedTokens, orderlyAccountId, orderlyKeyPublic, tonAddress]);

  // Discover existing registered Orderly broker accounts for connected EVM wallet
  useEffect(() => {
    if (!evmAddress) {
      setDiscoveredBrokers([]);
      return;
    }
    let cancelled = false;
    discoverOrderlyAccounts(evmAddress)
      .then((list) => {
        if (!cancelled) {
          setDiscoveredBrokers(list);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [evmAddress]);

  // Balances load when the page opens and when a wallet or the Orderly session changes (several change together
  // at start, hence the short wait). They are not polled: afterwards only the refresh buttons and transactions.
  useEffect(() => {
    const timer = setTimeout(refreshBalances, 400);
    return () => clearTimeout(timer);
  }, [refreshBalances]);

  // After a transaction: now, and twice more while the blockchain confirms it.
  const latestRefresh = useRef(refreshBalances);
  latestRefresh.current = refreshBalances;
  const refreshBalancesAfterTx = useCallback(() => {
    void latestRefresh.current();
    for (const ms of [20_000, 60_000]) runWhenVisible(() => latestRefresh.current(), ms);
  }, []);

  // Firebase Auth listener & User Profile creation/sync
  useEffect(() => {
    const unsub = onAuthStateChanged(auth, async (firebaseUser) => {
      setUser(firebaseUser);
      setAuthReady(true);
      if (firebaseUser) {
        firebaseUser
          .getIdTokenResult()
          .then((r) => setTokenClaims(r.claims as Record<string, unknown>))
          .catch(() => setTokenClaims({}));
      } else {
        setTokenClaims({});
      }

      if (!firebaseUser) {
        setProfile(null);
        setIsAdmin(false);
        setTxHistory([]);
        return;
      }

      const userPath = `users/${firebaseUser.uid}`;
      try {
        const userRef = doc(db, 'users', firebaseUser.uid);
        const snap = await getDoc(userRef);

        if (!snap.exists()) {
          const initialProviders = firebaseUser.providerData.map((p) => p.providerId).slice(0, 5);
          const newProfile: Record<string, unknown> = {
            uid: firebaseUser.uid,
            displayName: (
              firebaseUser.displayName ||
              (await firebaseUser
                .getIdTokenResult()
                .then((r) => (typeof r.claims.tgName === 'string' ? r.claims.tgName : ''))
                .catch(() => '')) ||
              firebaseUser.email?.split('@')[0] ||
              'Trader'
            ).slice(0, 80),
            role: 'user',
            authProviders: initialProviders,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          };
          if (wagmiAddress) newProfile.evmAddress = wagmiAddress;
          if (tonConnectAddress) newProfile.tonAddress = tonConnectAddress;
          // telegramId is only stored when the session itself was issued from verified Telegram initData
          const verifiedTgId = firebaseUser.uid.startsWith('tg_') ? firebaseUser.uid.slice(3) : '';
          if (verifiedTgId) newProfile.telegramId = verifiedTgId;

          await setDoc(userRef, newProfile);
          setProfile({
            uid: firebaseUser.uid,
            displayName: String(newProfile.displayName),
            role: 'user',
            evmAddress: wagmiAddress || undefined,
            tonAddress: tonConnectAddress || undefined,
            telegramId: verifiedTgId || undefined,
            authProviders: initialProviders,
          });
        } else {
          const data = snap.data() as UserProfile;
          setProfile(data);
          if (data.orderlyAccountId && !orderlyAccountId) {
            setOrderlyAccountId(data.orderlyAccountId);
          }
        }

        const isBootstrappedAdmin =
          firebaseUser.email === BOOTSTRAPPED_ADMIN_EMAIL && firebaseUser.emailVerified;
        if (isBootstrappedAdmin) {
          setIsAdmin(true);
        } else {
          try {
            const adminSnap = await getDoc(doc(db, 'admins', firebaseUser.uid));
            setIsAdmin(adminSnap.exists());
          } catch {
            setIsAdmin(false);
          }
        }
      } catch (err) {
        handleFirestoreError(err, OperationType.GET, userPath);
      }
    });

    return () => unsub();
  }, [tonConnectAddress, wagmiAddress, telegramUser, orderlyAccountId]);

  useEffect(() => {
    setDataLoading(true);
    const unsubTokens = onSnapshot(
      collection(db, 'listed_tokens'),
      (snap) => {
        setListedTokens(snap.docs.map((d) => d.data() as ListedToken));
        setDataLoading(false);
      },
      (err) => {
        setDataLoading(false);
        handleFirestoreError(err, OperationType.LIST, 'listed_tokens');
      },
    );

    const unsubPools = onSnapshot(
      collection(db, 'custom_pools'),
      (snap) => {
        setCustomPools(snap.docs.map((d) => d.data() as CustomPool));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'custom_pools'),
    );

    const unsubStaking = onSnapshot(
      collection(db, 'staking_pools'),
      (snap) => {
        setStakingPools(snap.docs.map((d) => d.data() as StakingPool));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'staking_pools'),
    );

    const unsubStakingConfig = onSnapshot(
      doc(db, 'staking_config', 'main'),
      (snap) => {
        setStakingConfig(snap.exists() ? (snap.data() as StakingConfig) : null);
      },
      (err) => handleFirestoreError(err, OperationType.GET, 'staking_config/main'),
    );

    const unsubStakingPlans = onSnapshot(
      collection(db, 'staking_plans'),
      (snap) => {
        const items = snap.docs
          .map((d) => d.data() as StakingPlan)
          .sort((a, b) => a.lockDays - b.lockDays);
        setStakingPlans(items);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'staking_plans'),
    );

    const unsubStakeLedger = onSnapshot(
      collection(db, 'stake_ledger'),
      (snap) => {
        setStakeLedger(snap.docs.map((d) => d.data() as StakeLedgerItem));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'stake_ledger'),
    );

    const unsubEpochs = onSnapshot(
      collection(db, 'staking_epochs'),
      (snap) => {
        const epochs = snap.docs
          .map((d) => d.data() as StakingEpoch)
          .sort((a, b) => b.epochDate.localeCompare(a.epochDate));
        setStakingEpochs(epochs);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'staking_epochs'),
    );

    return () => {
      unsubTokens();
      unsubPools();
      unsubStaking();
      unsubStakingConfig();
      unsubStakingPlans();
      unsubStakeLedger();
      unsubEpochs();
    };
  }, []);

  useEffect(() => {
    if (!authReady || !user) {
      setTxHistory([]);
      setStakingPositions([]);
      setStakingWithdrawals([]);
      setStakingRewardLogs([]);
      return;
    }

    const q = query(
      collection(db, 'tx_history'),
      where('uid', '==', user.uid),
      orderBy('createdAt', 'desc'),
    );
    const unsub = onSnapshot(
      q,
      (snap) => {
        setTxHistory(snap.docs.map((d) => d.data() as TxHistoryItem));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'tx_history'),
    );

    const posQuery = isAdmin
      ? collection(db, 'staking_positions')
      : query(collection(db, 'staking_positions'), where('uid', '==', user.uid));
    const unsubPositions = onSnapshot(
      posQuery,
      (snap) => {
        setStakingPositions(snap.docs.map((d) => d.data() as StakingPosition));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'staking_positions'),
    );

    const wQuery = isAdmin
      ? collection(db, 'staking_withdrawals')
      : query(collection(db, 'staking_withdrawals'), where('uid', '==', user.uid));
    const unsubWithdrawals = onSnapshot(
      wQuery,
      (snap) => {
        setStakingWithdrawals(snap.docs.map((d) => d.data() as StakingWithdrawal));
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'staking_withdrawals'),
    );

    const rlQuery = isAdmin
      ? collection(db, 'staking_reward_logs')
      : query(collection(db, 'staking_reward_logs'), where('uid', '==', user.uid));
    const unsubRewardLogs = onSnapshot(
      rlQuery,
      (snap) => {
        const logs = snap.docs
          .map((d) => d.data() as StakingRewardLog)
          .sort((a, b) => b.epochDate.localeCompare(a.epochDate));
        setStakingRewardLogs(logs);
      },
      (err) => handleFirestoreError(err, OperationType.LIST, 'staking_reward_logs'),
    );

    return () => {
      unsub();
      unsubPositions();
      unsubWithdrawals();
      unsubRewardLogs();
    };
  }, [authReady, isAdmin, user]);

  const setOrderlySession = useCallback((accountId: string, publicKey: string, brokerId?: string) => {
    setOrderlyAccountId(accountId);
    setOrderlyKeyPublic(publicKey);
    if (brokerId) {
      setStoredBrokerId(brokerId);
      setActiveOrderlyBroker(brokerId);
    }
    setOrderlyKeyValid(true);
    setOrderlyStatusError('');
    if (typeof window !== 'undefined') {
      localStorage.setItem('sepex_orderly_account_id', accountId);
      localStorage.setItem('sepex_orderly_public_key', publicKey);
    }
  }, []);

  const syncWalletsToProfile = useCallback(async () => {
    if (!user) return;
    const path = `users/${user.uid}`;
    try {
      const updates: Record<string, unknown> = {
        updatedAt: serverTimestamp(),
      };
      if (wagmiAddress) updates.evmAddress = wagmiAddress;
      if (tonConnectAddress) updates.tonAddress = tonConnectAddress;
      if (orderlyAccountId) updates.orderlyAccountId = orderlyAccountId;
      if (user.uid.startsWith('tg_')) updates.telegramId = user.uid.slice(3);
      await updateDoc(doc(db, 'users', user.uid), updates);
      setProfile((prev) => (prev ? { ...prev, ...updates } : prev));
    } catch (err) {
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
  }, [orderlyAccountId, telegramUser, tonConnectAddress, user, wagmiAddress]);

  // Members: wallets they connect are saved to their profile automatically.
  useEffect(() => {
    if (!user || !profile) return;
    const evmChanged = Boolean(wagmiAddress) && wagmiAddress !== profile.evmAddress;
    const tonChanged = Boolean(tonConnectAddress) && tonConnectAddress !== profile.tonAddress;
    if (evmChanged || tonChanged) void syncWalletsToProfile();
  }, [profile, syncWalletsToProfile, tonConnectAddress, user, wagmiAddress]);

  // Google refuses sign-in inside app webviews such as Telegram's (the popup ends on a white page), so
  // there the browser takes over: Telegram sign-in itself works in the Mini App.
  const googleInTelegramMessage = useCallback(
    () =>
      language === 'fa'
        ? 'گوگل داخل تلگرام اجازه ورود نمی‌دهد. سایت در مرورگر گوشی باز شد، آنجا با گوگل وارد شوید. داخل تلگرام با «ادامه با تلگرام» وارد شوید.'
        : 'Google does not allow sign-in inside Telegram. The site opened in your phone’s browser; sign in with Google there. Inside Telegram, use Continue with Telegram.',
    [language],
  );

  const signInWithGoogle = useCallback(async () => {
    if (isTelegramMiniApp()) {
      openInExternalBrowser('profile');
      throw new Error(googleInTelegramMessage());
    }
    await signInWithPopup(auth, googleProvider);
  }, [googleInTelegramMessage]);

  const [receivedTransfers, setReceivedTransfers] = useState<ReceivedTransfer[]>([]);
  const clearReceivedTransfers = useCallback(() => setReceivedTransfers([]), []);

  const verifyTelegramSession = useCallback(async () => {
    if (!telegramInitData) {
      return { ok: false, message: 'No Telegram WebApp initData detected in this browser.' };
    }
    try {
      const res = await fetch('/api/auth/telegram', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ initData: telegramInitData }),
      });
      const data = (await res.json()) as {
        verified?: boolean;
        error?: string;
        customToken?: string;
        telegramUser?: TelegramUser;
        received?: ReceivedTransfer[];
      };
      if (!res.ok || !data.verified || !data.customToken) {
        return { ok: false, message: data.error || 'Telegram verification failed' };
      }
      if (data.telegramUser) {
        setTelegramUser(data.telegramUser);
      }
      if (data.received?.length) setReceivedTransfers(data.received);
      await signInWithCustomToken(auth, data.customToken);
      return { ok: true, message: 'Signed in with Telegram.' };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : 'Telegram sign-in failed' };
    }
  }, [telegramInitData]);

  const signInWithTelegram = useCallback(async () => {
    if (telegramInitData) return verifyTelegramSession();
    try {
      const tgData = await telegramWidgetLogin(language);
      if (typeof tgData === 'string') return { ok: false, message: tgData };
      const res = await fetch('/api/auth/telegram/widget', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(tgData),
      });
      const data = (await res.json()) as { error?: string; customToken?: string; telegramUser?: TelegramUser; received?: ReceivedTransfer[] };
      if (!res.ok || !data.customToken) return { ok: false, message: data.error || 'Telegram sign-in failed' };
      if (data.telegramUser) setTelegramUser(data.telegramUser);
      if (data.received?.length) setReceivedTransfers(data.received);
      await signInWithCustomToken(auth, data.customToken);
      return { ok: true, message: 'Signed in with Telegram.' };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : 'Telegram sign-in failed' };
    }
  }, [language, telegramInitData, verifyTelegramSession]);

  // Inside the Telegram Mini App, sign in automatically once (a linked Telegram id opens the linked account).
  const [tgAutoTried, setTgAutoTried] = useState(false);
  const [telegramAuthError, setTelegramAuthError] = useState('');
  useEffect(() => {
    if (!authReady || user || !telegramInitData || tgAutoTried) return;
    setTgAutoTried(true);
    void verifyTelegramSession().then((r) => setTelegramAuthError(r.ok ? '' : r.message));
  }, [authReady, user, telegramInitData, tgAutoTried, verifyTelegramSession]);

  /** Adds the Telegram id to the signed-in Google account (Mini App data, or the website popup). */
  const linkTelegram = useCallback(async () => {
    if (!user) return { ok: false, message: 'Sign in first.' };
    try {
      let payload: Record<string, unknown>;
      if (telegramInitData) {
        payload = { initData: telegramInitData };
      } else {
        const tgData = await telegramWidgetLogin(language);
        if (typeof tgData === 'string') return { ok: false, message: tgData };
        payload = { widget: tgData };
      }
      const token = await user.getIdToken();
      const res = await fetch('/api/auth/telegram/link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      });
      const data = (await res.json()) as { error?: string; telegramId?: string; received?: ReceivedTransfer[] };
      if (!res.ok || !data.telegramId) return { ok: false, message: data.error || 'Could not link Telegram' };
      setProfile((prev) => (prev ? { ...prev, telegramId: data.telegramId } : prev));
      if (data.received?.length) setReceivedTransfers(data.received);
      return { ok: true, message: 'Telegram linked.' };
    } catch (err) {
      return { ok: false, message: err instanceof Error ? err.message : 'Could not link Telegram' };
    }
  }, [language, telegramInitData, user]);

  // Signed in with Google inside the Mini App: write this Telegram id into the same account, once.
  const [tgLinkTried, setTgLinkTried] = useState(false);
  useEffect(() => {
    if (!user || user.uid.startsWith('tg_') || !profile || !telegramInitData || tgLinkTried) return;
    const tgId = telegramUser?.id ? String(telegramUser.id) : '';
    if (tgId && profile.telegramId === tgId) return;
    setTgLinkTried(true);
    void linkTelegram().then((r) => setTelegramAuthError(r.ok ? '' : r.message));
  }, [linkTelegram, profile, telegramInitData, telegramUser, tgLinkTried, user]);

  /** Removes a wallet address saved in the profile (the wallet itself is disconnected by the caller). */
  const forgetSavedWallet = useCallback(
    async (kind: 'ton' | 'evm') => {
      if (!user) return;
      const field = kind === 'ton' ? 'tonAddress' : 'evmAddress';
      try {
        await updateDoc(doc(db, 'users', user.uid), { [field]: deleteField(), updatedAt: serverTimestamp() });
        setProfile((prev) => {
          if (!prev) return prev;
          const next = { ...prev };
          delete next[field];
          return next;
        });
      } catch (err) {
        handleFirestoreError(err, OperationType.UPDATE, `users/${user.uid}`);
      }
    },
    [user],
  );

  /** Adds Google to a Telegram account, so both sign-ins open the same account. */
  const linkGoogle = useCallback(async () => {
    if (!auth.currentUser) return { ok: false, message: 'Sign in first.' };
    if (isTelegramMiniApp()) {
      openInExternalBrowser('profile');
      return { ok: false, message: googleInTelegramMessage() };
    }
    try {
      await linkWithPopup(auth.currentUser, googleProvider);
      await auth.currentUser.reload();
      setUser(auth.currentUser);
      return { ok: true, message: 'Google linked.' };
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Could not link Google';
      if (msg.includes('credential-already-in-use') || msg.includes('email-already-in-use')) {
        return {
          ok: false,
          message:
            language === 'fa'
              ? 'این حساب گوگل از قبل حساب جداگانه دارد. با گوگل وارد شوید و از پروفایل همان حساب، تلگرام را وصل کنید.'
              : 'This Google account already has its own account. Sign in with Google and link Telegram from that profile.',
        };
      }
      if (msg.includes('popup-closed') || msg.includes('cancelled-popup')) return { ok: false, message: '' };
      return { ok: false, message: msg };
    }
  }, [language, googleInTelegramMessage]);

  const uid = user?.uid;
  useEffect(() => {
    if (!uid) return;
    let cancelled = false;
    authedGet<{ photoUrl?: string }>('/api/profile')
      .then((r) => {
        if (!cancelled && r.ok) setCustomPhoto({ uid, url: r.data.photoUrl || '' });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [uid]);

  const saveNickname = useCallback(async (name: string) => {
    const r = await authedPost<{ name?: string }>('/api/profile/name', { name });
    if (!r.ok || !r.data.name) throw new Error(r.data.error || 'Could not save the name');
    const saved = r.data.name;
    setProfile((prev) => (prev ? { ...prev, displayName: saved } : prev));
  }, []);

  const savePhoto = useCallback(async (image: Blob | null) => {
    const current = auth.currentUser;
    if (!current) throw new Error('Please sign in first.');
    let url = '';
    if (image) {
      const res = await fetch('/api/profile/photo', {
        method: 'POST',
        headers: { 'Content-Type': image.type, Authorization: `Bearer ${await current.getIdToken()}` },
        body: image,
      });
      const data = (await res.json().catch(() => ({}))) as { photoUrl?: string; error?: string };
      if (!res.ok || !data.photoUrl) throw new Error(data.error || 'Could not save the photo');
      url = data.photoUrl;
    } else {
      const r = await authedDelete('/api/profile/photo');
      if (!r.ok) throw new Error(r.data.error || 'Could not remove the photo');
    }
    setCustomPhoto({ uid: current.uid, url });
  }, []);

  const signOutUser = useCallback(async () => {
    clearStoredOrderlySession();
    setOrderlyAccountId('');
    setOrderlyKeyPublic('');
    try {
      localStorage.removeItem(SHOWN_KEY);
    } catch {
      /* storage blocked */
    }
    await signOut(auth);
  }, []);

  const logTransaction = useCallback(
    async (params: {
      type: TxType;
      chain: 'TON' | 'EVM' | 'ORDERLY';
      assetIn: string;
      assetOut?: string;
      amountIn: string;
      amountOut?: string;
      txHash: string;
      status?: 'pending' | 'confirmed' | 'failed';
    }) => {
      if (!user) return;
      const id = `tx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      const path = `tx_history/${id}`;
      try {
        const payload: Record<string, unknown> = {
          id,
          uid: user.uid,
          type: params.type,
          chain: params.chain,
          assetIn: params.assetIn.slice(0, 32),
          amountIn: params.amountIn.slice(0, 48),
          txHash: params.txHash.slice(0, 160),
          status: params.status || 'confirmed',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        };
        if (params.assetOut) payload.assetOut = params.assetOut.slice(0, 32);
        if (params.amountOut) payload.amountOut = params.amountOut.slice(0, 48);
        await setDoc(doc(db, 'tx_history', id), payload);
      } catch (err) {
        handleFirestoreError(err, OperationType.CREATE, path);
      }
    },
    [user],
  );

  const isTelegramAccount = Boolean(user?.uid.startsWith('tg_'));
  const signInMethod: '' | 'google' | 'telegram' | 'other' = !user
    ? ''
    : isTelegramAccount
      ? 'telegram'
      : user.providerData.some((p) => p.providerId === 'google.com')
        ? 'google'
        : 'other';
  const accountKind: AccountKind = user ? 'member' : tonConnectAddress || wagmiAddress ? 'guest' : 'none';
  const claimName = typeof tokenClaims.tgName === 'string' ? tokenClaims.tgName : '';
  const claimPhoto = typeof tokenClaims.tgPhoto === 'string' ? tokenClaims.tgPhoto : '';
  const claimUsername = typeof tokenClaims.tgUsername === 'string' ? tokenClaims.tgUsername : '';
  const tgFullName = [telegramUser?.first_name, telegramUser?.last_name].filter(Boolean).join(' ');
  const shown = profile && customPhoto ? null : readShown(user?.uid);
  const accountName = user
    ? // the nickname they chose, then Telegram, then Google
      profile?.displayName ||
      shown?.name ||
      claimName ||
      tgFullName ||
      user.displayName ||
      user.email?.split('@')[0] ||
      'Trader'
    : '';
  const accountHandle = !user
    ? ''
    : isTelegramAccount
      ? claimUsername || telegramUser?.username
        ? `@${claimUsername || telegramUser?.username}`
        : `Telegram ID ${user.uid.slice(3)}`
      : user.email || '';
  const ownPhoto = customPhoto && customPhoto.uid === user?.uid ? customPhoto.url : shown?.photo || '';
  const avatarUrl = user
    ? ownPhoto || (isTelegramAccount ? claimPhoto || telegramUser?.photo_url || '' : '') || user.photoURL || ''
    : '';
  const shownName = profile && profile.uid === user?.uid ? profile.displayName : '';
  useEffect(() => {
    if (!user || !shownName || customPhoto?.uid !== user.uid) return;
    try {
      localStorage.setItem(SHOWN_KEY, JSON.stringify({ uid: user.uid, name: shownName, photo: customPhoto.url } satisfies ShownProfile));
    } catch {
      /* storage blocked */
    }
  }, [customPhoto, shownName, user]);

  const orderlyUsdcBalance = orderlyHoldings.reduce((acc, h) => {
    const avail = Math.max(0, Number(h.holding || 0) - Math.max(0, Number(h.frozen || 0)));
    const tok = h.token.toUpperCase();
    if (tok === 'USDC' || tok === 'USDT' || tok === 'USD1' || tok === 'USDG' || tok === 'YUSD') {
      return acc + avail;
    }
    return acc;
  }, 0);

  return (
    <AuthBridgeContext.Provider
      value={{
        language,
        setLanguage,
        user,
        authReady,
        profile,
        isAdmin,
        evmAddress,
        tonAddress,
        liveEvmAddress: wagmiAddress || '',
        liveTonAddress: tonConnectAddress || '',
        orderlyAccountId,
        orderlyKeyPublic,
        hasOrderlySecret: hasStoredOrderlySecret(),
        orderlyKeyValid,
        orderlyStatusError,
        activeOrderlyBroker,
        discoveredBrokers,
        setOrderlySession,
        telegramUser,
        telegramInitData,
        signInWithGoogle,
        receivedTransfers,
    clearReceivedTransfers,
    verifyTelegramSession,
        signInWithTelegram,
        linkTelegram,
        linkGoogle,
        forgetSavedWallet,
        telegramAuthError,
        accountKind,
        accountName,
        accountHandle,
        avatarUrl,
        hasCustomPhoto: Boolean(ownPhoto),
        saveNickname,
        savePhoto,
        signInMethod,
        signOutUser,
        syncWalletsToProfile,
        tonBalance,
        jettonBalances,
        evmBalances,
        orderlyHoldings,
        orderlyPositions,
        orderlyOrders,
        orderlyUsdcBalance,
        balancesLoading,
        refreshBalances,
        refreshBalancesAfterTx,
        listedTokens,
        customPools,
        stakingPools,
        stakingConfig,
        stakingPlans,
        stakeLedger,
        stakingEpochs,
        stakingPositions,
        stakingWithdrawals,
        stakingRewardLogs,
        txHistory,
        dataLoading,
        logTransaction,
        authModalOpen,
        setAuthModalOpen,
      }}
    >
      {children}
    </AuthBridgeContext.Provider>
  );
}

export function useAuthBridge() {
  const ctx = useContext(AuthBridgeContext);
  if (!ctx) {
    throw new Error('useAuthBridge must be used inside AuthBridgeProvider');
  }
  return ctx;
}
