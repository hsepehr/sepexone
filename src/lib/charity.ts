import { currentLanguage, tr } from '../i18n';
import { formatUnits } from './units';

/** Charity as the server sends it (server/charity/charity.ts). Amounts in smallest units; USD values are those of the day itself. */
export interface Words {
  fa: string;
  en: string;
}
export interface CharityToken {
  code: string;
  name: string;
  decimals: number;
  minAmount: string;
}
export type FundKind = 'food' | 'education' | 'health' | 'emergency' | 'general';
export interface Fund {
  id: string;
  kind: FundKind;
  zakat: boolean;
  title: Words;
  about: Words;
  goalUsd: number | null;
  unit: { usd: number; fa: string; en: string } | null;
  unitWords: Words;
  status: 'draft' | 'open' | 'closed';
  assets: Array<{ asset: string; decimals: number; raised: string; paid: string; left: string }>;
  raisedUsd: number;
  paidUsd: number;
  donations: number;
  donors: number;
  payouts: number;
  families: number;
  people: number;
  matches: boolean;
}
export interface Report {
  id: string;
  text: Words;
  families: number | null;
  people: number | null;
  photos: string[];
  at: string;
  removed: string | null;
}
export interface Move {
  tx: string;
  what: 'donation' | 'payout' | 'return';
  id: string;
  fund: string;
  asset: string;
  decimals: number;
  amount: string;
  usd: number | null;
  name: string | null;
  purpose: Words | null;
  place: string | null;
  payout: string | null;
  returned: string;
  reports: Report[];
  at: string;
}

/** Texts an admin writes exist in Persian and English; Pashto readers get the Persian one. */
export const words = (w: Words) => (['fa', 'ps'].includes(currentLanguage()) ? w.fa || w.en : w.en || w.fa);
export const photoUrl = (id: string) => `/api/charity/photos/${id}`;
export const charityLink = () => `${window.location.origin}/?section=charity`;
export const usdText = (v: number) => `$${v.toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
export const tokens = (units: string, decimals: number, asset: string) => {
  const short = formatUnits(units, decimals, 4);
  return `${/^0$/.test(short) && units !== '0' ? formatUnits(units, decimals) : short} ${asset}`;
};

export interface CharityFailure {
  reason?: string;
  min?: string;
  error?: string;
}
export function charityError(f: CharityFailure): string {
  switch (f.reason) {
    case 'off': return tr('خیریه هنوز باز نشده است.', 'Charity is not open yet.');
    case 'closed': return tr('این صندوق فعلاً کمک نمی‌گیرد.', 'This fund does not take donations now.');
    case 'amount': return tr('مبلغ را درست بنویسید.', 'Enter a valid amount.');
    case 'min': return tr('حداقل کمک {0} است.', 'The smallest donation is {0}.', f.min);
    case 'balance': return tr('موجودی شما کافی نیست.', 'Your balance is not enough.');
    case 'asset': return tr('با این توکن نمی‌شود کمک کرد.', 'This token cannot be given.');
    default: return f.error || tr('انجام نشد. دوباره امتحان کنید.', 'It did not work. Please try again.');
  }
}
