import { auth } from '../../firebase';
import world from '../../p2p/countries.json';
import { dateLocale, regionName, trPair } from '../../i18n';

export interface Country {
  code: string;
  name: string;
  nameFa: string;
  flag: string;
}
export const COUNTRIES = world.countries as Country[];
export const countryLabel = (code: string | null | undefined, _fa?: boolean) => {
  const c = COUNTRIES.find((x) => x.code === code);
  return c ? `${c.flag} ${regionName('region', c)}` : code || '';
};

export type FileKind = 'id_front' | 'id_back' | 'selfie';
export const ID_TYPES: Array<{ id: string; fa: string; en: string }> = [
  { id: 'passport', fa: 'پاسپورت', en: 'Passport' },
  { id: 'national_id', fa: 'کارت ملی / تذکره', en: 'National ID card' },
  { id: 'driving_license', fa: 'گواهینامه رانندگی', en: 'Driving licence' },
  { id: 'residence_permit', fa: 'کارت اقامت', en: 'Residence permit' },
  { id: 'refugee_document', fa: 'مدرک پناهندگی یا مهاجرت', en: 'Refugee or asylum document' },
  { id: 'other', fa: 'مدرک رسمی دیگر', en: 'Another official document' },
];
export const idTypeLabel = (id: string | null | undefined, _fa?: boolean) => {
  const t = ID_TYPES.find((x) => x.id === id);
  return t ? (trPair(t)) : id || '';
};

export interface KycView {
  /** Valid today? */
  status: 'none' | 'submitted' | 'verified' | 'rejected' | 'expired';
  /** The last documents they sent; a renewal can be under review while status is verified. */
  request: 'none' | 'submitted' | 'verified' | 'rejected';
  canSend: boolean;
  /** An admin took the verification back; reviewNote says why. */
  revoked?: boolean;
  /** Last valid day, or null when it has no end. */
  verifiedUntil: string | null;
  required: boolean;
  requiredReason: string | null;
  blocked: boolean;
  fullName?: string | null;
  country?: string | null;
  idType?: string | null;
  idNumberEnd?: string | null;
  /** In full only after a rejection, for the form. */
  idNumber?: string | null;
  idExpiry?: string | null;
  birthDate?: string | null;
  residenceCountry?: string | null;
  address?: string | null;
  phone?: string | null;
  email?: string | null;
  nationality?: string | null;
  /** The confirmed address they sign in with. */
  signInEmail?: string | null;
  submittedAt?: string | null;
  reviewNote?: string | null;
  /** False until the server's private file storage is set up. */
  ready: boolean;
  files: FileKind[];
  /** After a rejection: only these files are wanted again. Null = the whole form. */
  resend: FileKind[] | null;
  /** Files of the rejected request that are used again unless they send new ones. */
  kept: FileKind[];
  selfieCode: string | null;
  /** The bot's username when it can take documents too. */
  bot?: string | null;
  telegramLinked?: boolean;
}

/** Shrinks a photo to at most 2200 px JPEG. This also removes the place and phone model hidden in the photo. */
export async function preparePhoto(file: File): Promise<Blob> {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, 2200 / Math.max(bmp.width, bmp.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(bmp.width * scale);
  canvas.height = Math.round(bmp.height * scale);
  canvas.getContext('2d')!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  bmp.close();
  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('photo'))), 'image/jpeg', 0.88));
}

export const uploadKycFile = (kind: FileKind, data: Blob) => sendFile(`/api/kyc/files/${kind}`, data);
/** An admin puts in a file for the user; the reason is logged. */
export const adminUploadKycFile = (uid: string, kind: FileKind, data: Blob, reason: string) =>
  sendFile(`/api/admin/kyc/users/${encodeURIComponent(uid)}/files/${kind}`, data, { 'X-Reason': encodeURIComponent(reason) });

async function sendFile(url: string, data: Blob, headers: Record<string, string> = {}): Promise<void> {
  const u = auth.currentUser;
  if (!u) throw new Error('Please sign in first.');
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await u.getIdToken()}`, 'Content-Type': 'application/octet-stream', ...headers },
    body: data,
  });
  if (!res.ok) throw new Error(((await res.json().catch(() => ({}))) as { error?: string }).error || `Upload failed (${res.status})`);
}

export const latinDigits = (v: string) =>
  v.replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0)).replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660));

/** 2027-03-01 as a readable date; UTC, so it never shows the day before. */
export const dayLabel = (iso: string, _fa?: boolean) =>
  new Date(`${iso}T00:00:00Z`).toLocaleDateString(dateLocale('fa-IR-u-ca-gregory', 'en-GB'), { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
