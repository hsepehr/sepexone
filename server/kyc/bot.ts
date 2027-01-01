/**
 * The Telegram bot: its menu, the way to the support chat (../messages/support.ts), and identity verification.
 *
 * Identity verification inside the Telegram bot: the same questions, checks, storage and admin queue as the website.
 * One question at a time; the place in the questions is kept in kyc_bot_sessions, so a person can stop and go on later.
 * Photos, the video and the document number are deleted from the chat as soon as they are saved.
 * Everything the bot writes is in English, like the emails and alerts.
 */
import type pg from 'pg';
import { getPool } from '../ledger/db.ts';
import { countryInfo, matchCountry } from '../p2p/p2p.ts';
import world from '../../src/p2p/countries.json' with { type: 'json' };
import { answerFromSupport, supportChat, toSupport } from '../messages/support.ts';
import { userLinkButtons, withUserLinks } from '../site.ts';
import type { InlineQuery } from '../telegram/inline.ts';
import { TelegramFileTooBig, type Tg } from '../telegram/api.ts';
import { isKycReady, KycError, limitUploads, saveDraftFile, withUploadSlot, type FileKind } from './files.ts';
import { check, getKyc, ID_TYPES, myKyc, neededFiles, resendFiles, submitKyc, userView, type IdType } from './kyc.ts';

type Step = 'idType' | 'country' | 'nationality' | 'fullName' | 'idNumber' | 'birthDate' | 'idExpiry' | 'id_front' | 'id_back' | 'selfie' | 'residenceCountry' | 'address' | 'phone' | 'email' | 'note' | 'confirm';
const ORDER: Step[] = ['idType', 'country', 'nationality', 'fullName', 'idNumber', 'birthDate', 'idExpiry', 'id_front', 'id_back', 'selfie', 'residenceCountry', 'address', 'phone', 'email', 'note', 'confirm'];
/** resend: only the files an admin asked for again; the details of the rejected request stay. */
type Data = Partial<Record<Step, string | null>> & { resend?: boolean };
interface Session {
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
  inline_query?: InlineQuery;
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

export const TYPE_NAMES: Record<IdType, string> = {
  passport: 'Passport',
  national_id: 'National ID card',
  driving_license: 'Driving licence',
  residence_permit: 'Residence permit',
  refugee_document: 'Refugee or asylum document',
  other: 'Another official document',
};

const QUESTIONS: Record<Exclude<Step, 'confirm' | 'selfie' | 'id_front'>, string> = {
  idType: 'Which document do you have?',
  country: 'Which country issued it? Write the name of the country.',
  nationality: 'What is your nationality? Write the name of the country.',
  fullName: 'Write your full name exactly as it is on the document.',
  idNumber: 'Write the document number. Your message is deleted from this chat once it is saved.',
  birthDate: 'Your birth date as year-month-day. Example: 1995-07-24',
  idExpiry: 'The expiry date of the document as year-month-day. Example: 2030-01-31',
  id_back: 'Now send a photo of the back of the same document.',
  residenceCountry: 'Which country do you live in? Write the name of the country.',
  address: 'Your home address: street, house, city, region.',
  email: 'Your email address?',
  note: 'Anything the reviewer should know? For example, why you have no passport. If not, skip.',
  phone: 'Your mobile number with the country code. Example: +14155550123',
};

const WRONG: Partial<Record<Step, string>> = {
  idType: 'Please tap one of the buttons.',
  fullName: 'That does not look like a full name. Write it as it is on the document.',
  idNumber: 'Please check the document number.',
  birthDate: 'That date is not right, or you are under 18. Write it like 1995-07-24',
  idExpiry: 'That date is not right, or the document has expired. If it has expired, type /kyc and use another official document. Write it like 2030-01-31',
  id_front: 'Please send a photo (JPG or PNG).',
  id_back: 'Please send a photo (JPG or PNG).',
  selfie: `Please send a selfie video: at most ${VIDEO_SECONDS} seconds and 20 MB.`,
  note: 'Please write at most 300 characters.',
  address: 'Please write the full address.',
  phone: 'That number is not right. Write it with the country code, like +14155550123',
  email: 'That email address is not right. Please write it again.',
  confirm: 'Please tap one of the buttons.',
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
  const run = (chains.get(tgId) || Promise.resolve()).then(() => handle(u, tgId, chat.id, deps));
  const settled = run.catch(() => {});
  chains.set(tgId, settled);
  try {
    await run;
  } finally {
    if (chains.get(tgId) === settled) chains.delete(tgId);
  }
}

async function handle(u: TgUpdate, tgId: string, chatId: number, deps: BotDeps) {
  const pool = deps.pool ?? getPool();
  const { tg } = deps;
  const row = (await pool.query<Session>('SELECT step, data FROM kyc_bot_sessions WHERE tg_id = $1', [tgId])).rows[0];
  const s: Session = row ?? { step: null, data: {} };
  const save = () =>
    pool.query(
      `INSERT INTO kyc_bot_sessions (tg_id, step, data) VALUES ($1, $2, $3)
       ON CONFLICT (tg_id) DO UPDATE SET step = EXCLUDED.step, data = EXCLUDED.data, updated_at = now()`,
      [tgId, s.step, JSON.stringify(s.data)],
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
    const label = step === 'idType' ? TYPE_NAMES[value as IdType] : step === 'idNumber' ? `…${value.slice(-3)}` : country ? country.name : value;
    return { value, label: label.length > 40 ? `${label.slice(0, 40)}…` : label };
  };

  const ask = async () => {
    const step = s.step;
    if (!step) return;
    const before = await earlier(step);
    const same: Button[][] = before ? [[{ text: `Same as before${before.label ? `: ${before.label}` : ''}`, callback_data: `same:${step}` }]] : [];
    const say = (text: string, buttons: Button[][] = []) => sayPlain(text, buttons.length || same.length ? [...same, ...buttons] : undefined);
    if (step === 'idType') return say(QUESTIONS.idType, ID_TYPES.map((t) => [{ text: TYPE_NAMES[t], callback_data: `type:${t}` }]));
    if (step === 'idExpiry' && s.data.idType !== 'passport') {
      return say(QUESTIONS.idExpiry, [[{ text: 'It has no expiry date', callback_data: 'noexpiry' }]]);
    }
    if (step === 'nationality' && s.data.country) {
      const c = countryInfo(s.data.country);
      if (c) return say(QUESTIONS.nationality, [[{ text: `${c.flag} ${c.name}`, callback_data: `country:${c.code}` }]]);
    }
    if (step === 'note') return say(QUESTIONS.note, [[{ text: 'Skip', callback_data: 'nonote' }]]);
    if (step === 'id_front') {
      const passport = s.data.idType === 'passport';
      return say(
        `${passport ? 'Send a photo of the passport page with your picture.' : 'Send a photo of the front of the document.'} All corners visible, no glare or shadow.`,
      );
    }
    if (step === 'selfie') {
      const code = (await myKyc(uid, pool)).selfieCode;
      return say(
        `Record a short selfie video (up to 15 seconds). Hold the document next to your face and clearly say your full name and these digits:\n\n${code}`,
      );
    }
    if (step === 'confirm' && s.data.resend) {
      return say('Everything is ready.', [[{ text: 'Send for review', callback_data: 'send' }]]);
    }
    if (step === 'confirm') {
      const d = s.data;
      const country = (c?: string | null) => (c ? countryInfo(c)?.name || c : '');
      const lines = [
        `Name: ${d.fullName}`,
        `Document: ${TYPE_NAMES[d.idType as IdType]}, ${country(d.country)}, …${String(d.idNumber).slice(-3)}`,
        `Born: ${d.birthDate}`,
        `Address: ${d.address}, ${country(d.residenceCountry)}`,
        `Mobile: ${d.phone}`,
        `Email: ${d.email}`,
        `Nationality: ${country(d.nationality)}`,
        ...(d.note ? [`Note: ${d.note}`] : []),
      ];
      return say(`Everything is ready. Please check:\n\n${lines.join('\n')}`, [
        [{ text: 'Send for review', callback_data: 'send' }],
        [{ text: 'Start again', callback_data: 'restart' }],
      ]);
    }
    return say(QUESTIONS[step]);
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
    await say(WRONG[s.step!] ?? WRONG.confirm!);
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
          ? '⏳ Your documents are under review. We will tell you the result here.'
          : `✅ Your identity is verified${v.verifiedUntil ? ` (until ${v.verifiedUntil})` : ''}.`,
      );
    }
    if (!isKycReady()) return say('Identity verification is not open yet. Please try again later.');
    if (k && !wholeForm && (await myKyc(uid, pool)).resend) {
      s.data = { resend: true, idType: k.id_type };
      await say(
        `Send only what was asked for again; the rest of your details are kept.\nReason: ${k.review_note}`,
        [[{ text: 'Fill in everything again', callback_data: 'whole' }]],
      );
      return resendNext();
    }
    s.step = 'idType';
    s.data = {};
    await save();
    const no = (await pool.query<{ account_no: string }>('SELECT account_no FROM user_account_numbers WHERE uid = $1', [uid])).rows[0]?.account_no;
    await say(
      `Sepex identity verification${no ? ` for account ${no}` : ''}\n\nThis is for the account that opens with this Telegram. If you sign in with Google, link Telegram in your website profile first.\n\nHave your ID ready. It takes about 3 minutes. Your documents are encrypted and only the review team can open them. Photos and the video are deleted from this chat once saved.\n\nTo stop: /cancel`,
    );
    await ask();
  };

  /* ---------------- support chat ---------------- */
  const askSupport = () =>
    say(
      s.step
        ? 'Your identity verification is still open. Write your question in one message like this:\n/support your question'
        : 'Write your message here. The support team will answer in this chat.',
    );
  const passOn = async (message: TgMessage, text = message.text) => {
    const result = await toSupport(message, { tgId, uid }, tg, pool, text);
    if (result === 'again') return;
    await say(
      {
        first: '✅ Support has your message. We will answer here.',
        too_many: 'You have sent many messages. Please write again in a few minutes.',
        closed: 'Support is not open in this chat yet. Please try again later.',
        failed: '❌ Your message was not delivered. Please send it again in a moment.',
      }[result],
    );
  };

  /* ---------------- buttons ---------------- */
  const cb = u.callback_query;
  if (cb) {
    await tg.call('answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
    const [action, value = ''] = (cb.data || '').split(':');
    if (action === 'support') await askSupport();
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
        await say(`Not sent: ${e.message}. Please start again: /kyc`);
        return;
      }
      s.step = null;
      s.data = {};
      await save();
      await say('✅ Received. We will review your documents and tell you the result here.');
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
      return void (await say('Stopped, and your answers were removed. Whenever you like: /kyc'));
    }
  }
  if (!s.step && isSupport && !command) {
    return void (await say('This is the support chat. To answer someone, reply to their message (Reply) and write your answer.'));
  }
  if (!s.step && !command) return void (await passOn(m));
  if (!s.step) {
    const buttons: Button[][] = [
      [{ text: 'Verify my identity', callback_data: 'start' }],
      [{ text: 'Contact support', callback_data: 'support' }],
    ];
    const links = userLinkButtons();
    if (links.length) buttons.unshift(links);
    return void (await say('Welcome to Sepex. If you have a question, just write it here and it goes to our support team.', buttons));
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
      return void (await say('It could not be saved. Please send it again in a moment.'));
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
    if (!near.length) return void (await say('I could not find that country. Please write its name again.'));
    return void (await say(
      'Which one?',
      near.map((c) => [{ text: `${c.flag} ${c.name}`, callback_data: `country:${c.code}` }]),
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

/** Tells the person the admin's decision in Telegram. */
export async function tellResult(tg: Tg, tgId: string, status: 'verified' | 'rejected' | 'revoked' | 'reset', note: string | null) {
  const text =
    status === 'verified'
      ? '✅ Your identity is verified on Sepex.'
      : status !== 'rejected'
        ? `⚠️ Your verification on Sepex was withdrawn.\nReason: ${note}\n\nTo verify again: /kyc`
        : `❌ Your verification was not accepted.\nReason: ${note}\n\nTo send it again: /kyc`;
  await tg.call('sendMessage', { chat_id: tgId, ...withUserLinks(text), link_preview_options: { is_disabled: true } });
}
