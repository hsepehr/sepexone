/**
 * The Telegram bot: its menu, the way to the support chat (../messages/support.ts), and identity verification.
 *
 * Identity verification inside the Telegram bot: the same questions, checks, storage and admin queue as the website.
 * One question at a time; the place in the questions is kept in kyc_bot_sessions, so a person can stop and go on later.
 * Photos, the video and the document number are deleted from the chat as soon as they are saved.
 */
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { countryInfo, matchCountry } from '../p2p/p2p.ts';
import world from '../../src/p2p/countries.json' with { type: 'json' };
import { answerFromSupport, supportChat, toSupport } from '../messages/support.ts';
import { TelegramFileTooBig, type Tg } from '../telegram/api.ts';
import { isKycReady, KycError, limitUploads, saveDraftFile, withUploadSlot, type FileKind } from './files.ts';
import { check, getKyc, ID_TYPES, myKyc, neededFiles, resendFiles, submitKyc, userView, type IdType } from './kyc.ts';

type Lang = 'fa' | 'en';
type Step = 'idType' | 'country' | 'nationality' | 'fullName' | 'idNumber' | 'birthDate' | 'idExpiry' | 'id_front' | 'id_back' | 'selfie' | 'residenceCountry' | 'address' | 'phone' | 'email' | 'note' | 'confirm';
const ORDER: Step[] = ['idType', 'country', 'nationality', 'fullName', 'idNumber', 'birthDate', 'idExpiry', 'id_front', 'id_back', 'selfie', 'residenceCountry', 'address', 'phone', 'email', 'note', 'confirm'];
/** resend: only the files an admin asked for again; the details of the rejected request stay. */
type Data = Partial<Record<Step, string | null>> & { resend?: boolean };
interface Session {
  lang: Lang;
  step: Step | null;
  data: Data;
}

interface TgFile {
  file_id: string;
  file_size?: number;
  duration?: number;
  mime_type?: string;
}
export interface TgMessage {
  message_id: number;
  chat: { id: number; type: string };
  from?: { id: number; is_bot?: boolean; language_code?: string; first_name?: string; last_name?: string; username?: string };
  text?: string;
  reply_to_message?: { message_id: number };
  photo?: TgFile[];
  document?: TgFile;
  video?: TgFile;
  video_note?: TgFile;
}
export interface TgUpdate {
  update_id: number;
  message?: TgMessage;
  callback_query?: { id: string; from: { id: number; language_code?: string }; data?: string; message?: { message_id: number; chat: { id: number; type: string } } };
}

export interface BotDeps {
  tg: Tg;
  /** The Sepex account that opens with this Telegram account. */
  uidFor: (tgId: string) => Promise<string>;
  onSubmitted?: () => Promise<void>;
  pool?: pg.Pool;
}

const VIDEO_SECONDS = 15;
const MAX_VIDEO_SECONDS = 20; // a little room for people who stop late
const siteUrl = () => (process.env.APP_URL || '').trim().replace(/\/+$/, '');

export const TYPE_NAMES: Record<IdType, { fa: string; en: string }> = {
  passport: { fa: 'پاسپورت', en: 'Passport' },
  national_id: { fa: 'کارت ملی / تذکره', en: 'National ID card' },
  driving_license: { fa: 'گواهینامه رانندگی', en: 'Driving licence' },
  residence_permit: { fa: 'کارت اقامت', en: 'Residence permit' },
  refugee_document: { fa: 'مدرک پناهندگی یا مهاجرت', en: 'Refugee or asylum document' },
  other: { fa: 'مدرک رسمی دیگر', en: 'Another official document' },
};

const QUESTIONS: Record<Exclude<Step, 'confirm' | 'selfie' | 'id_front'>, { fa: string; en: string }> = {
  idType: { fa: 'کدام مدرک را دارید؟', en: 'Which document do you have?' },
  country: { fa: 'کدام کشور این مدرک را داده است؟ نام کشور را بنویسید.', en: 'Which country issued it? Write the name of the country.' },
  nationality: { fa: 'تابعیت شما چیست؟ نام کشور را بنویسید.', en: 'What is your nationality? Write the name of the country.' },
  fullName: { fa: 'نام کامل خود را دقیقاً مثل مدرک بنویسید.', en: 'Write your full name exactly as it is on the document.' },
  idNumber: { fa: 'شماره مدرک را بنویسید. بعد از ذخیره، پیام شما از چت پاک می‌شود.', en: 'Write the document number. Your message is deleted from this chat once it is saved.' },
  birthDate: { fa: 'تاریخ تولد به میلادی، سال-ماه-روز. مثال: 1995-07-24', en: 'Your birth date as year-month-day. Example: 1995-07-24' },
  idExpiry: { fa: 'تاریخ ختم اعتبار مدرک به میلادی، سال-ماه-روز. مثال: 2030-01-31', en: 'The expiry date of the document as year-month-day. Example: 2030-01-31' },
  id_back: { fa: 'حالا عکس پشت همان مدرک را بفرستید.', en: 'Now send a photo of the back of the same document.' },
  residenceCountry: { fa: 'در کدام کشور زندگی می‌کنید؟ نام کشور را بنویسید.', en: 'Which country do you live in? Write the name of the country.' },
  address: { fa: 'آدرس محل زندگی: کوچه، خانه، شهر، ولایت.', en: 'Your home address: street, house, city, region.' },
  email: { fa: 'ایمیل شما؟', en: 'Your email address?' },
  note: { fa: 'چیزی هست که بررسی‌کننده باید بداند؟ مثلاً چرا پاسپورت ندارید. اگر نیست، رد شوید.', en: 'Anything the reviewer should know? For example, why you have no passport. If not, skip.' },
  phone: { fa: 'شماره موبایل با کد کشور. مثال: +14155550123', en: 'Your mobile number with the country code. Example: +14155550123' },
};

const WRONG: Partial<Record<Step, { fa: string; en: string }>> = {
  idType: { fa: 'یکی از دکمه‌ها را بزنید.', en: 'Please tap one of the buttons.' },
  fullName: { fa: 'این نام درست به نظر نمی‌رسد. نام کامل را مثل مدرک بنویسید.', en: 'That does not look like a full name. Write it as it is on the document.' },
  idNumber: { fa: 'شماره مدرک را دوباره بررسی کنید.', en: 'Please check the document number.' },
  birthDate: { fa: 'تاریخ درست نیست، یا کمتر از ۱۸ سال دارید. به میلادی بنویسید، مثل 1995-07-24', en: 'That date is not right, or you are under 18. Write it like 1995-07-24' },
  idExpiry: { fa: 'تاریخ درست نیست، یا مدرک ختم شده است. اگر ختم شده، با /kyc مدرک رسمی دیگری بفرستید. به میلادی بنویسید، مثل 2030-01-31', en: 'That date is not right, or the document has expired. If it has expired, type /kyc and use another official document. Write it like 2030-01-31' },
  id_front: { fa: 'لطفاً یک عکس بفرستید (JPG یا PNG).', en: 'Please send a photo (JPG or PNG).' },
  id_back: { fa: 'لطفاً یک عکس بفرستید (JPG یا PNG).', en: 'Please send a photo (JPG or PNG).' },
  selfie: { fa: `لطفاً یک ویدیوی سلفی بفرستید: حداکثر ${VIDEO_SECONDS} ثانیه و ۲۰ مگابایت.`, en: `Please send a selfie video: at most ${VIDEO_SECONDS} seconds and 20 MB.` },
  note: { fa: 'حداکثر ۳۰۰ حرف بنویسید.', en: 'Please write at most 300 characters.' },
  address: { fa: 'آدرس کامل را بنویسید.', en: 'Please write the full address.' },
  phone: { fa: 'شماره درست نیست. با کد کشور بنویسید، مثل +14155550123', en: 'That number is not right. Write it with the country code, like +14155550123' },
  email: { fa: 'این ایمیل درست نیست. دوباره بنویسید.', en: 'That email address is not right. Please write it again.' },
  confirm: { fa: 'یکی از دکمه‌ها را بزنید.', en: 'Please tap one of the buttons.' },
};

type Button = { text: string; callback_data?: string; url?: string };

/** Updates of one person run one after the other, even when Telegram sends them together (an album). */
const chains = new Map<string, Promise<void>>();
const seen = new Set<number>();

export async function handleUpdate(u: TgUpdate, deps: BotDeps): Promise<void> {
  if (seen.has(u.update_id)) return; // Telegram repeats an update when an answer was slow
  seen.add(u.update_id);
  if (seen.size > 2000) seen.delete(seen.values().next().value!);
  const from = u.message?.from ?? u.callback_query?.from;
  const chat = u.message?.chat ?? u.callback_query?.message?.chat;
  // private chats only: nobody should send documents in a group
  if (!from || !chat || chat.type !== 'private' || u.message?.from?.is_bot) return;
  const tgId = String(from.id);
  const run = (chains.get(tgId) || Promise.resolve()).then(() => handle(u, tgId, chat.id, from.language_code, deps));
  const settled = run.catch(() => {});
  chains.set(tgId, settled);
  try {
    await run;
  } finally {
    if (chains.get(tgId) === settled) chains.delete(tgId);
  }
}

async function handle(u: TgUpdate, tgId: string, chatId: number, langCode: string | undefined, deps: BotDeps) {
  const pool = deps.pool ?? getPool();
  const { tg } = deps;
  const row = (await pool.query<Session>('SELECT lang, step, data FROM kyc_bot_sessions WHERE tg_id = $1', [tgId])).rows[0];
  const s: Session = row ?? { lang: /^(fa|ps)/i.test(langCode || '') ? 'fa' : 'en', step: null, data: {} };
  const L = (t: { fa: string; en: string }) => t[s.lang];
  const save = () =>
    pool.query(
      `INSERT INTO kyc_bot_sessions (tg_id, lang, step, data) VALUES ($1, $2, $3, $4)
       ON CONFLICT (tg_id) DO UPDATE SET lang = EXCLUDED.lang, step = EXCLUDED.step, data = EXCLUDED.data, updated_at = now()`,
      [tgId, s.lang, s.step, JSON.stringify(s.data)],
    );
  const sayPlain = (text: string, buttons?: Button[][]) =>
    tg.call('sendMessage', { chat_id: chatId, text, link_preview_options: { is_disabled: true }, ...(buttons ? { reply_markup: { inline_keyboard: buttons } } : {}) });
  const say = sayPlain;
  const forget = (id: number) => tg.call('deleteMessage', { chat_id: chatId, message_id: id }).catch(() => {});
  const uid = await deps.uidFor(tgId);

  /** What the person gave last time, for "same as before". Photos only from a rejected request about the same kind of document. */
  const earlier = async (step: Step | null): Promise<{ value: string | null; label: string } | null> => {
    if (!step || step === 'confirm' || step === 'note' || s.data.resend) return null;
    if (step === 'id_front' || step === 'id_back' || step === 'selfie') {
      const k = await myKyc(uid, pool);
      return 'idType' in k && k.idType === s.data.idType && k.kept.includes(step) ? { value: null, label: '' } : null;
    }
    const k = await getKyc(uid, pool);
    const value = k && { idType: k.id_type, country: k.country, nationality: k.nationality, fullName: k.full_name, idNumber: k.id_number, birthDate: k.birth_date, idExpiry: k.id_expiry, residenceCountry: k.residence_country, address: k.address, phone: k.phone, email: k.email }[step];
    if (!value || (step === 'idExpiry' && value < new Date().toISOString().slice(0, 10))) return null;
    const country = step === 'country' || step === 'nationality' || step === 'residenceCountry' ? countryInfo(value) : null;
    const label = step === 'idType' ? L(TYPE_NAMES[value as IdType]) : step === 'idNumber' ? `…${value.slice(-3)}` : country ? (s.lang === 'fa' ? country.nameFa : country.name) : value;
    return { value, label: label.length > 40 ? `${label.slice(0, 40)}…` : label };
  };

  const ask = async () => {
    const step = s.step;
    if (!step) return;
    const before = await earlier(step);
    const same: Button[][] = before ? [[{ text: `${L({ fa: 'همان قبلی', en: 'Same as before' })}${before.label ? `: ${before.label}` : ''}`, callback_data: `same:${step}` }]] : [];
    const say = (text: string, buttons: Button[][] = []) => sayPlain(text, buttons.length || same.length ? [...same, ...buttons] : undefined);
    if (step === 'idType') return say(L(QUESTIONS.idType), ID_TYPES.map((t) => [{ text: L(TYPE_NAMES[t]), callback_data: `type:${t}` }]));
    if (step === 'idExpiry' && s.data.idType !== 'passport') {
      return say(L(QUESTIONS.idExpiry), [[{ text: L({ fa: 'تاریخ ختم ندارد', en: 'It has no expiry date' }), callback_data: 'noexpiry' }]]);
    }
    if (step === 'nationality' && s.data.country) {
      const c = countryInfo(s.data.country);
      if (c) return say(L(QUESTIONS.nationality), [[{ text: `${c.flag} ${s.lang === 'fa' ? c.nameFa : c.name}`, callback_data: `country:${c.code}` }]]);
    }
    if (step === 'note') return say(L(QUESTIONS.note), [[{ text: L({ fa: 'رد شدن', en: 'Skip' }), callback_data: 'nonote' }]]);
    if (step === 'id_front') {
      const passport = s.data.idType === 'passport';
      return say(
        L({
          fa: `${passport ? 'عکس صفحه مشخصات پاسپورت را بفرستید.' : 'عکس روی مدرک را بفرستید.'} همه گوشه‌ها دیده شود، بدون سایه و بازتاب نور.`,
          en: `${passport ? 'Send a photo of the passport page with your picture.' : 'Send a photo of the front of the document.'} All corners visible, no glare or shadow.`,
        }),
      );
    }
    if (step === 'selfie') {
      const code = (await myKyc(uid, pool)).selfieCode;
      return say(
        L({
          fa: `یک ویدیوی سلفی بگیرید (حداکثر ۱۵ ثانیه). مدرک را کنار صورت بگیرید و نام کامل و این عدد را بلند بگویید:\n\n${code}`,
          en: `Record a short selfie video (up to 15 seconds). Hold the document next to your face and clearly say your full name and these digits:\n\n${code}`,
        }),
      );
    }
    if (step === 'confirm' && s.data.resend) {
      return say(L({ fa: 'همه چیز آماده است.', en: 'Everything is ready.' }), [[{ text: L({ fa: 'ارسال برای بررسی', en: 'Send for review' }), callback_data: 'send' }]]);
    }
    if (step === 'confirm') {
      const d = s.data;
      const country = (c?: string | null) => (c ? (s.lang === 'fa' ? countryInfo(c)?.nameFa : countryInfo(c)?.name) || c : '');
      const lines = [
        `${L({ fa: 'نام', en: 'Name' })}: ${d.fullName}`,
        `${L({ fa: 'مدرک', en: 'Document' })}: ${L(TYPE_NAMES[d.idType as IdType])}, ${country(d.country)}, …${String(d.idNumber).slice(-3)}`,
        `${L({ fa: 'تولد', en: 'Born' })}: ${d.birthDate}`,
        `${L({ fa: 'آدرس', en: 'Address' })}: ${d.address}, ${country(d.residenceCountry)}`,
        `${L({ fa: 'موبایل', en: 'Mobile' })}: ${d.phone}`,
        `${L({ fa: 'ایمیل', en: 'Email' })}: ${d.email}`,
        `${L({ fa: 'تابعیت', en: 'Nationality' })}: ${country(d.nationality)}`,
        ...(d.note ? [`${L({ fa: 'یادداشت', en: 'Note' })}: ${d.note}`] : []),
      ];
      return say(`${L({ fa: 'همه چیز آماده است. لطفاً بررسی کنید:', en: 'Everything is ready. Please check:' })}\n\n${lines.join('\n')}`, [
        [{ text: L({ fa: 'ارسال برای بررسی', en: 'Send for review' }), callback_data: 'send' }],
        [{ text: L({ fa: 'شروع دوباره', en: 'Start again' }), callback_data: 'restart' }],
      ]);
    }
    return say(L(QUESTIONS[step]));
  };

  const next = async () => {
    if (s.data.resend) return resendNext();
    const files = neededFiles(s.data.idType || '');
    let i = ORDER.indexOf(s.step!) + 1;
    while (ORDER[i] === 'id_back' && !files.includes('id_back')) i++;
    s.step = ORDER[i];
    await save();
    await ask();
  };

  /** The next file that was asked for again and is not here yet. */
  const resendNext = async (): Promise<unknown> => {
    const { resend, files } = await myKyc(uid, pool);
    if (!resend) return start(); // changed meanwhile, e.g. sent from the website
    s.step = resend.find((kind) => !files.includes(kind)) ?? 'confirm';
    await save();
    await ask();
  };

  const wrong = async () => {
    await say(L(WRONG[s.step!] ?? WRONG.confirm!));
  };

  const start = async (wholeForm = false): Promise<unknown> => {
    const k = await getKyc(uid, pool);
    const v = userView(k);
    if (!v.canSend) {
      s.step = null;
      s.data = {};
      await save();
      return say(
        v.request === 'submitted'
          ? L({ fa: '⏳ مدارک شما در حال بررسی است. نتیجه را همین‌جا می‌گوییم.', en: '⏳ Your documents are under review. We will tell you the result here.' })
          : L({ fa: `✅ هویت شما تأیید شده است${v.verifiedUntil ? ` (تا ${v.verifiedUntil})` : ''}.`, en: `✅ Your identity is verified${v.verifiedUntil ? ` (until ${v.verifiedUntil})` : ''}.` }),
      );
    }
    if (!isKycReady()) return say(L({ fa: 'احراز هویت هنوز باز نشده است. لطفاً بعداً دوباره امتحان کنید.', en: 'Identity verification is not open yet. Please try again later.' }));
    if (k && !wholeForm && (await myKyc(uid, pool)).resend) {
      s.data = { resend: true, idType: k.id_type };
      await say(
        L({ fa: `فقط چیزی را که خواسته شده دوباره بفرستید؛ بقیه اطلاعات شما نگه داشته شده است.\nدلیل: ${k.review_note}`, en: `Send only what was asked for again; the rest of your details are kept.\nReason: ${k.review_note}` }),
        [[{ text: L({ fa: 'پر کردن همه از نو', en: 'Fill in everything again' }), callback_data: 'whole' }]],
      );
      return resendNext();
    }
    s.step = 'idType';
    s.data = {};
    await save();
    const no = (await pool.query<{ account_no: string }>('SELECT account_no FROM user_account_numbers WHERE uid = $1', [uid])).rows[0]?.account_no;
    await say(
      L({
        fa: `احراز هویت سیپیکس${no ? ` برای حساب ${no}` : ''}\n\nاین برای حسابی است که با همین تلگرام باز می‌شود. اگر با گوگل وارد می‌شوید، اول در پروفایل سایت تلگرام را وصل کنید.\n\nمدرک شناسایی خود را آماده کنید. حدود ۳ دقیقه وقت می‌گیرد. مدارک رمزگذاری می‌شود و فقط تیم بررسی آن را می‌بیند. عکس‌ها و ویدیو بعد از ذخیره از این چت پاک می‌شود.\n\nبرای توقف: /cancel`,
        en: `Sepex identity verification${no ? ` for account ${no}` : ''}\n\nThis is for the account that opens with this Telegram. If you sign in with Google, link Telegram in your website profile first.\n\nHave your ID ready. It takes about 3 minutes. Your documents are encrypted and only the review team can open them. Photos and the video are deleted from this chat once saved.\n\nTo stop: /cancel`,
      }),
      [[{ text: s.lang === 'fa' ? 'English' : 'فارسی', callback_data: s.lang === 'fa' ? 'lang:en' : 'lang:fa' }]],
    );
    await ask();
  };

  /* ---------------- support chat ---------------- */
  const askSupport = () =>
    say(
      s.step
        ? L({ fa: 'احراز هویت شما هنوز تمام نشده است. سؤال خود را این‌طور در یک پیام بنویسید:\n/support سؤال شما', en: 'Your identity verification is still open. Write your question in one message like this:\n/support your question' })
        : L({ fa: 'پیام خود را همین‌جا بنویسید. تیم پشتیبانی در همین چت جواب می‌دهد.', en: 'Write your message here. The support team will answer in this chat.' }),
    );
  const passOn = async (message: TgMessage, text = message.text) => {
    if (!row) await save(); // remembers the language for later messages
    const result = await toSupport(message, { tgId, uid }, tg, pool, text);
    if (result === 'again') return;
    await say(
      L(
        {
          first: { fa: '✅ پیام شما به پشتیبانی رسید. جواب را همین‌جا می‌فرستیم.', en: '✅ Support has your message. We will answer here.' },
          too_many: { fa: 'پیام‌های زیادی فرستادید. لطفاً چند دقیقه بعد دوباره بنویسید.', en: 'You have sent many messages. Please write again in a few minutes.' },
          closed: { fa: 'پشتیبانی از این چت هنوز فعال نیست. لطفاً بعداً دوباره امتحان کنید.', en: 'Support is not open in this chat yet. Please try again later.' },
          failed: { fa: '❌ پیام شما نرسید. لطفاً کمی بعد دوباره بفرستید.', en: '❌ Your message was not delivered. Please send it again in a moment.' },
        }[result],
      ),
    );
  };

  /* ---------------- buttons ---------------- */
  const cb = u.callback_query;
  if (cb) {
    await tg.call('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
    const [action, value = ''] = (cb.data || '').split(':');
    if (action === 'lang') {
      s.lang = value === 'fa' ? 'fa' : 'en';
      await save();
      await ask();
    } else if (action === 'support') await askSupport();
    else if (action === 'start') await start();
    else if (action === 'restart' && s.step) await start();
    else if (action === 'whole') await start(true);
    else if (action === 'same' && value === s.step) {
      const before = await earlier(s.step);
      if (!before) return void (await ask());
      if (before.value !== null) s.data[s.step] = before.value;
      await next();
    }
    else if (action === 'type' && s.step === 'idType' && (ID_TYPES as readonly string[]).includes(value)) {
      s.data.idType = value;
      await next();
    } else if (action === 'country' && (s.step === 'country' || s.step === 'nationality' || s.step === 'residenceCountry') && countryInfo(value)) {
      s.data[s.step] = value;
      await next();
    } else if (action === 'noexpiry' && s.step === 'idExpiry' && s.data.idType !== 'passport') {
      s.data.idExpiry = null;
      await next();
    } else if (action === 'nonote' && s.step === 'note') {
      s.data.note = null;
      await next();
    } else if (action === 'send' && s.step === 'confirm') {
      try {
        if (s.data.resend) await resendFiles(uid, 'telegram', pool);
        else await submitKyc(uid, s.data as Record<string, unknown>, 'telegram', pool);
      } catch (e) {
        if (!(e instanceof KycError)) throw e;
        // e.g. sent from the website meanwhile, or unsent files older than a week were removed
        await say(L({ fa: 'ارسال نشد. لطفاً دوباره شروع کنید: /kyc', en: `Not sent: ${e.message}. Please start again: /kyc` }));
        return;
      }
      s.step = null;
      s.data = {};
      await save();
      await say(L({ fa: '✅ رسید. مدارک شما را بررسی می‌کنیم و نتیجه را همین‌جا می‌گوییم.', en: '✅ Received. We will review your documents and tell you the result here.' }));
      await deps.onSubmitted?.();
    }
    return;
  }

  const m = u.message;
  if (!m) return;
  const input = (m.text || '').trim();
  const command = /^\/([a-z]+)(?:@\w+)?(?:\s+(.*))?$/i.exec(input);

  /* ---------------- answers written in the support chat ---------------- */
  const isSupport = (await supportChat(pool)) === tgId;
  if (isSupport && (await answerFromSupport(m, tg, pool))) return;

  /* ---------------- commands ---------------- */
  // apart from the others, because the question may have several lines
  const question = /^\/support(?:@\w+)?(?:\s+([\s\S]+))?$/i.exec(input);
  if (question && !isSupport) return void (await (question[1] ? passOn(m, question[1]) : askSupport()));
  if (command) {
    const name = command[1].toLowerCase();
    if (name === 'start' && command[2] === 'support') return void (await askSupport());
    if (name === 'kyc' || (name === 'start' && command[2] === 'kyc')) return void (await start());
    if (name === 'cancel' && s.step) {
      s.step = null;
      s.data = {};
      await save();
      return void (await say(L({ fa: 'متوقف شد و جواب‌های شما پاک شد. هر وقت خواستید: /kyc', en: 'Stopped, and your answers were removed. Whenever you like: /kyc' })));
    }
  }
  if (!s.step && isSupport && !command) {
    return void (await say('این چت، چت پشتیبانی است. برای جواب دادن، روی پیام کاربر Reply بزنید و جواب را بنویسید.'));
  }
  if (!s.step && !command) return void (await passOn(m));
  if (!s.step) {
    const buttons: Button[][] = [
      [{ text: L({ fa: 'احراز هویت', en: 'Verify my identity' }), callback_data: 'start' }],
      [{ text: L({ fa: 'تماس با پشتیبانی', en: 'Contact support' }), callback_data: 'support' }],
    ];
    if (siteUrl().startsWith('https://')) buttons.unshift([{ text: L({ fa: 'باز کردن سیپیکس', en: 'Open Sepex' }), url: siteUrl() }]);
    return void (await say(L({ fa: 'به سیپیکس خوش آمدید. اگر سؤالی دارید، همین‌جا بنویسید؛ پیام شما به پشتیبانی می‌رسد.', en: 'Welcome to Sepex. If you have a question, just write it here and it goes to our support team.' }), buttons));
  }
  if (command) return void (await ask());

  /* ---------------- photos and the video ---------------- */
  if (s.step === 'id_front' || s.step === 'id_back' || s.step === 'selfie') {
    const kind: FileKind = s.step;
    const doc = m.document;
    const file =
      kind === 'selfie'
        ? (m.video_note ?? m.video ?? (doc?.mime_type?.startsWith('video/') ? doc : undefined))
        : (m.photo?.at(-1) ?? (doc?.mime_type?.startsWith('image/') ? doc : undefined));
    if (!file || (file.duration || 0) > MAX_VIDEO_SECONDS) return void (await wrong());
    try {
      limitUploads(uid);
      await withUploadSlot(uid, file.file_size || 20 * 1024 * 1024, async () => saveDraftFile(uid, kind, await tg.file(file.file_id), 'telegram', pool));
    } catch (e) {
      if (e instanceof TelegramFileTooBig || (e instanceof KycError && (e.status === 400 || e.status === 413))) return void (await wrong());
      if (e instanceof KycError && e.status === 409) return void (await start());
      if (!(e instanceof KycError)) console.error('[kyc bot] file not saved', e);
      return void (await say(L({ fa: 'ذخیره نشد. لطفاً کمی بعد دوباره بفرستید.', en: 'It could not be saved. Please send it again in a moment.' })));
    }
    await forget(m.message_id);
    await next();
    return;
  }

  /* ---------------- written answers ---------------- */
  if (!input) return void (await wrong());
  if (s.step === 'country' || s.step === 'nationality' || s.step === 'residenceCountry') {
    const code = matchCountry(input);
    if (code) {
      s.data[s.step] = code;
      return void (await next());
    }
    const t = input.toLowerCase();
    const near = t.length < 2 ? [] : world.countries.filter((c) => c.name.toLowerCase().includes(t) || c.nameFa.includes(input)).slice(0, 8);
    if (!near.length) return void (await say(L({ fa: 'این کشور را پیدا نکردم. نام آن را دوباره بنویسید.', en: 'I could not find that country. Please write its name again.' })));
    return void (await say(
      L({ fa: 'کدام؟', en: 'Which one?' }),
      near.map((c) => [{ text: `${c.flag} ${s.lang === 'fa' ? c.nameFa : c.name}`, callback_data: `country:${c.code}` }]),
    ));
  }
  if (s.step === 'idType' || s.step === 'confirm') return void (await wrong());
  try {
    s.data[s.step] = check[s.step](input);
  } catch (e) {
    if (!(e instanceof KycError)) throw e;
    return void (await wrong());
  }
  if (s.step === 'idNumber') await forget(m.message_id);
  await next();
}

/** Tells the person the admin's decision in Telegram, in the language they used with the bot. */
export async function tellResult(tg: Tg, tgId: string, status: 'verified' | 'rejected' | 'revoked' | 'reset', note: string | null, pool: pg.Pool = getPool()) {
  const lang = (await pool.query<{ lang: Lang }>('SELECT lang FROM kyc_bot_sessions WHERE tg_id = $1', [tgId])).rows[0]?.lang ?? 'en';
  const fa = lang === 'fa';
  const text =
    status === 'verified'
      ? fa
        ? '✅ هویت شما در سیپیکس تأیید شد.'
        : '✅ Your identity is verified on Sepex.'
      : status !== 'rejected'
        ? fa
          ? `⚠️ تأیید هویت شما در سیپیکس لغو شد.\nدلیل: ${note}\n\nبرای ثبت دوباره: /kyc`
          : `⚠️ Your verification on Sepex was withdrawn.\nReason: ${note}\n\nTo verify again: /kyc`
      : fa
        ? `❌ احراز هویت شما قبول نشد.\nدلیل: ${note}\n\nبرای ارسال دوباره: /kyc`
        : `❌ Your verification was not accepted.\nReason: ${note}\n\nTo send it again: /kyc`;
  await tg.call('sendMessage', { chat_id: tgId, text });
}
