import { dateLocale, tr } from '../../i18n';

export interface GiftFailure {
  error?: string;
  reason?: string;
  /** set by the PIN and security checks, which bring their own text */
  need?: string;
  max?: number;
  left?: number;
  until?: string;
}

/** The server's reasons in the page language. */
export function giftError(f: GiftFailure): string {
  const other = f.error || tr('انجام نشد. کمی بعد دوباره امتحان کنید.', 'It did not work. Please try again later.');
  if (f.need === 'blocked' || f.need === 'hold') return other;
  switch (f.reason) {
    case 'off': return tr('لیما گیفت هنوز باز نشده است. به‌زودی فعال می‌شود.', 'Leema Gift is not open yet. It starts soon.');
    case 'asset': return tr('فعلاً با این توکن نمی‌شود تحفه ساخت.', 'Gifts of this token are not possible right now.');
    case 'title': return tr('برای تحفه یک عنوان بنویسید.', 'Write a title for the gift.');
    case 'title_link': return tr('در عنوان لینک یا نام کاربری ننویسید.', 'The title cannot contain a link or a username.');
    case 'people': return tr('تعداد نفر باید از ۱ تا {0} باشد.', 'The number of people must be from 1 to {0}.', f.max);
    case 'amount': return tr('مقدار نامعتبر است.', 'Invalid amount.');
    case 'too_small': return tr('مبلغ برای این تعداد نفر بسیار کم است.', 'The amount is too small for this many people.');
    case 'range': return tr('کمترین سهم باید بیشتر از صفر باشد و از بیشترین سهم بالاتر نباشد.', 'The smallest share must be above zero and not above the largest.');
    case 'range_low': return tr('مبلغ کل برای این کمترین سهم کافی نیست.', 'The total is not enough for this smallest share.');
    case 'range_high': return tr('مبلغ کل بیشتر از آن است که با این بیشترین سهم تقسیم شود.', 'The total is too much to divide with this largest share.');
    case 'balance': return tr('موجودی کافی نیست.', 'Insufficient balance.');
    case 'too_many': return tr('شما {0} تحفهٔ باز دارید. صبر کنید تا یکی تمام شود.', 'You have {0} open gifts. Wait until one has ended.', f.max);
    case 'empty': return tr('کد تحفه را وارد کنید.', 'Enter the gift code.');
    case 'not_found': return tr('تحفه‌ای با این کد نیست. {0} بار دیگر می‌توانید امتحان کنید.', 'There is no gift with this code. Tries left: {0}.', f.left);
    case 'locked': return tr('کد غلط زیاد وارد شد. بعد از {0} دوباره امتحان کنید.', 'Too many wrong codes. Try again after {0}.', f.until && new Date(f.until).toLocaleTimeString(dateLocale('fa-IR', 'en-GB'), { hour: '2-digit', minute: '2-digit' }));
    case 'own': return tr('این تحفهٔ خود شما است.', 'This is your own gift.');
    case 'finished': return tr('همهٔ سهم‌های این تحفه گرفته شده است.', 'All shares of this gift are taken.');
    case 'ended': return tr('وقت این تحفه تمام شده است.', 'This gift has ended.');
    case 'paused': return tr('این تحفه فعلاً متوقف است.', 'This gift is paused for now.');
    case 'kyc': return tr('این تحفه فقط برای کاربران تأییدشده است.', 'This gift is only for users with a verified identity.');
    case 'device': return tr('این تحفه با حساب دیگری در همین دستگاه باز شده است.', 'This gift was already opened on this device with another account.');
    default: return other;
  }
}
