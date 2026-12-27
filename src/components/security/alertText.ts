import { dateLocale, tr } from '../../i18n';

/** A security alert behind the bell, in the user's language (server/auth/securityAlerts.ts). null = unknown: show the server's text. */
export function alertText(alert: string, vars: string[]): { title: string; body: string } | null {
  const notYou = tr('اگر کار شما نبود، همین حالا به پشتیبانی پیام دهید.', 'If this was not you, contact support now.');
  const closed = tr('برداشت و ارسال تا ۲۴ ساعت بسته است.', 'Withdrawals and sends are closed for 24 hours.');
  switch (alert) {
    case 'pin_on':
      return { title: tr('پین ساخته شد', 'PIN created'), body: notYou };
    case 'pin_changed':
      return { title: tr('پین عوض شد', 'PIN changed'), body: notYou };
    case 'pin_reset':
      return { title: tr('پین فراموش‌شده عوض شد', 'Forgotten PIN replaced'), body: `${closed} ${notYou}` };
    case 'pin_removed':
      return { title: tr('پشتیبانی پین شما را برداشت', 'Support removed your PIN'), body: `${closed} ${notYou}` };
    case 'totp_on':
      return { title: tr('Google Authenticator روشن شد', 'Authenticator turned on'), body: notYou };
    case 'totp_off':
      return { title: tr('Google Authenticator خاموش شد', 'Authenticator turned off'), body: notYou };
    case 'totp_reset':
      return { title: tr('پشتیبانی Google Authenticator شما را برداشت', 'Support removed your authenticator'), body: `${closed} ${notYou}` };
    case 'wallet_new':
      return {
        title: tr('کیف پول تازه وصل شد', 'New wallet linked'),
        body: tr(
          'کیف پول {1} ({0}) به حساب شما وصل شد. برداشت به آن تا ۲۴ ساعت انجام نمی‌شود. اگر کار شما نبود، آن را در پروفایل حذف کنید.',
          'Wallet {1} ({0}) was linked to your account. Withdrawals to it wait 24 hours. If this was not you, unlink it in your profile.',
          ...vars,
        ),
      };
    case 'withdrawal_held': {
      const [amount, asset, to, at] = vars;
      return {
        title: tr('برداشت در انتظار است', 'Withdrawal waiting'),
        body: tr(
          'برداشت {0} {1} به {2} پیش از {3} پرداخت نمی‌شود. اگر کار شما نبود، آن را در کیف پول لغو کنید.',
          'The withdrawal of {0} {1} to {2} is not paid before {3}. If this was not you, cancel it in your wallet.',
          amount,
          asset,
          to,
          new Date(at).toLocaleString(dateLocale('fa-IR', 'en-GB'), { dateStyle: 'medium', timeStyle: 'short' }),
        ),
      };
    }
    case 'card_ready':
      return { title: tr('کارت مجازی شما آماده است', 'Your virtual card is ready'), body: tr('کارت {0} دلاری را در «کیف پول» ببینید.', 'See your ${0} card in Wallet.', ...vars) };
    case 'card_funded':
      return { title: tr('کارت شارژ شد', 'Card topped up'), body: tr('{0} دلار به کارت مجازی شما اضافه شد.', '${0} was added to your virtual card.', ...vars) };
    case 'card_refused':
      return { title: tr('سفارش کارت انجام نشد', 'Card order not completed'), body: tr('{0} تتر به موجودی شما برگشت. دلیل: {1}', '{0} USDT is back in your balance. Reason: {1}', ...vars) };
    default:
      return null;
  }
}
