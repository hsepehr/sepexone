/**
 * Terms, privacy, risk and contact texts (/terms, /privacy, /risk, /contact), in Persian and English.
 *
 * DRAFTS. Nothing on the site links to them and each page says "draft" until LEGAL_PUBLISHED is true.
 * Before switching it on: a lawyer approves both languages, and every empty field of OPERATOR is filled in.
 */
export const LEGAL_PUBLISHED: boolean = false;
export const LEGAL_UPDATED = '2026-12-31';

/** Shown in the texts as {name}, {country}, {telegram}, {email}. Empty = a marked gap on the page. */
export const OPERATOR = {
  /** the person or company that runs the exchange */
  name: '',
  /** country whose law applies */
  country: '',
  /** support account, e.g. https://t.me/... */
  telegram: '',
  email: '',
};

export type LegalPageId = 'terms' | 'privacy' | 'risk' | 'contact';
type Text = { fa: string; en: string };
export interface LegalDoc {
  title: Text;
  sections: Array<{ h: Text; p: Text[] }>;
}

export const LEGAL: Record<LegalPageId, LegalDoc> = {
  terms: {
    title: { fa: 'شرایط استفاده', en: 'Terms of use' },
    sections: [
      {
        h: { fa: '۱. طرف قرارداد', en: '1. Who you deal with' },
        p: [
          {
            fa: 'Sepex را {name} در {country} اداره می‌کند. با ساختن حساب یا استفاده از سایت، این شرایط را می‌پذیرید. اگر موافق نیستید، از سایت استفاده نکنید.',
            en: 'Sepex is run by {name} in {country}. By creating an account or using the site you accept these terms. If you do not agree, do not use the site.',
          },
        ],
      },
      {
        h: { fa: '۲. چه کسی می‌تواند استفاده کند', en: '2. Who may use it' },
        p: [
          {
            fa: 'باید دست‌کم ۱۸ سال داشته باشید و قانون محل زندگی شما استفاده از این خدمات را منع نکرده باشد. افراد زیر تحریم و ساکنان کشورهایی که این خدمات در آن‌ها ممنوع است، نباید از سایت استفاده کنند.',
            en: 'You must be at least 18, and the law where you live must allow you to use these services. People under sanctions, and residents of places where these services are not allowed, must not use the site.',
          },
        ],
      },
      {
        h: { fa: '۳. دو نوع خدمت', en: '3. Two kinds of service' },
        p: [
          {
            fa: 'حساب صرافی (کیف پول سایت، اسپات، انتقال داخلی، P2P): دارایی شما نزد Sepex نگهداری می‌شود و در دفتر حساب سایت ثبت است.',
            en: 'Exchange account (site wallet, Spot, internal transfers, P2P): Sepex holds your assets and records them in its own ledger.',
          },
          {
            fa: 'خدمات با کیف پول خودتان (سواپ و فیوچرز): تراکنش را خودتان امضا می‌کنید و قراردادها و شبکه‌های بیرونی آن را انجام می‌دهند. ما کلید شما را نداریم و نمی‌توانیم تراکنش را برگردانیم.',
            en: 'Services from your own wallet (Swap and Futures): you sign each transaction and outside contracts and networks carry it out. We do not have your keys and cannot reverse a transaction.',
          },
        ],
      },
      {
        h: { fa: '۴. حساب شما', en: '4. Your account' },
        p: [
          {
            fa: 'مسئول نگهداری حساب گوگل، تلگرام و کیف پول خود هستید. اگر فکر می‌کنید کسی وارد حساب شما شده، برداشت‌های در انتظار را لغو کنید، کیف پول ناشناس را در پروفایل حذف کنید و فوراً به ما خبر دهید.',
            en: 'You are responsible for keeping your Google, Telegram and wallet accounts safe. If you think someone got into your account, cancel waiting withdrawals, unlink any unknown wallet in Profile and tell us at once.',
          },
        ],
      },
      {
        h: { fa: '۵. واریز و برداشت', en: '5. Deposits and withdrawals' },
        p: [
          {
            fa: 'فقط توکن‌ها و شبکه‌هایی را بفرستید که در صفحهٔ واریز آمده است، و فقط از کیف پولی که تأیید کرده‌اید. واریز از صرافی‌های دیگر یا با شبکهٔ اشتباه خودکار ثبت نمی‌شود و ممکن است از دست برود.',
            en: 'Send only the tokens and networks shown on the deposit page, and only from a wallet you verified. A deposit from another exchange or on the wrong network is not credited automatically and may be lost.',
          },
          {
            fa: 'برداشت به کیف پول تازه یا آدرس تأییدنشده ۲۴ ساعت انتظار دارد. برداشت‌های بزرگ بررسی دستی می‌شوند. کارمزد و حداقل برداشت پیش از تأیید نشان داده می‌شود.',
            en: 'A withdrawal to a newly linked wallet or an unverified address waits 24 hours. Large withdrawals are reviewed by a person. The withdrawal fee and minimum are shown before you confirm.',
          },
          {
            fa: 'ممکن است پیش از خروج دارایی از شما احراز هویت بخواهیم. تا تأیید آن، برداشت و انتقال متوقف می‌ماند.',
            en: 'We may ask you to verify your identity before assets leave your account. Withdrawals and transfers stay paused until that is done.',
          },
        ],
      },
      {
        h: { fa: '۶. معامله', en: '6. Trading' },
        p: [
          {
            fa: 'پیش از هر معامله، قیمت یا مقدار دریافتی تقریبی را می‌بینید. قیمت می‌تواند تا لحظهٔ انجام تغییر کند. معاملهٔ انجام‌شده برگشت ندارد.',
            en: 'Before each trade you see the price or the estimated amount you receive. The price can change until the trade is carried out. A completed trade cannot be undone.',
          },
          {
            fa: 'در بعضی بازارهای اسپات، طرف معاملهٔ شما خود Sepex است (استخر صرافی). لیست شدن یک توکن به معنی تأیید یا توصیهٔ خرید آن نیست و ممکن است هر بازار متوقف یا حذف شود.',
            en: 'In some Spot markets the other side of your trade is Sepex itself (the house pool). Listing a token is not an endorsement or advice to buy it, and any market may be paused or removed.',
          },
        ],
      },
      {
        h: { fa: '۷. P2P', en: '7. P2P' },
        p: [
          {
            fa: 'در P2P با کاربر دیگری معامله می‌کنید. کریپتوی فروشنده تا پایان سفارش قفل می‌ماند، ولی پول بانکی از سایت نمی‌گذرد. فقط به حساب نشان‌داده‌شده در سفارش و به نام همان فروشنده پرداخت کنید. در اختلاف، پشتیبانی از روی چت و مدارک تصمیم می‌گیرد.',
            en: 'In P2P you trade with another user. The seller’s crypto is locked until the order ends, but the bank money does not pass through the site. Pay only to the account shown in the order, in that seller’s name. In a dispute, support decides from the chat and the evidence.',
          },
        ],
      },
      {
        h: { fa: '۸. استیکینگ', en: '8. Staking' },
        p: [
          {
            fa: 'توکن استیک‌شده تا پایان دورهٔ انتخابی قفل است. نرخ سود متغیر است و تضمین نمی‌شود. تغییر نرخ از پخش روزانهٔ بعدی برای استیک‌های فعلی هم حساب می‌شود و سود پرداخت‌شده را تغییر نمی‌دهد.',
            en: 'Staked tokens are locked until the end of the period you choose. Reward rates change and are not guaranteed. A change also counts for running stakes from the next daily payout, and does not change rewards already paid.',
          },
        ],
      },
      {
        h: { fa: '۹. کارهای ممنوع', en: '9. What is not allowed' },
        p: [
          {
            fa: 'پول‌شویی، کلاهبرداری، استفاده از دارایی دزدی، حساب جعلی، دستکاری بازار، حمله به سایت و استفاده از حساب دیگران ممنوع است. در این موارد ممکن است حساب یا برداشت را متوقف کنیم و طبق قانون به مراجع مسئول خبر دهیم.',
            en: 'Money laundering, fraud, stolen assets, fake accounts, market manipulation, attacks on the site and using someone else’s account are not allowed. In these cases we may pause an account or a withdrawal and report it to the authorities as the law requires.',
          },
        ],
      },
      {
        h: { fa: '۱۰. مسئولیت، قطع خدمات و تغییر شرایط', en: '10. Liability, outages and changes' },
        p: [
          {
            fa: 'سایت ممکن است برای تعمیر یا به دلیل مشکل شبکه‌ها و خدمات بیرونی قطع شود. حدود مسئولیت، روش حل اختلاف و قانون حاکم را وکیل در این بخش کامل می‌کند: {country}.',
            en: 'The site may stop for maintenance or because of problems in outside networks and services. The limits of liability, how disputes are settled and the governing law are to be completed here by a lawyer: {country}.',
          },
          {
            fa: 'اگر این شرایط تغییر مهمی کند، پیش از اجرا در سایت اعلام می‌کنیم.',
            en: 'We announce important changes to these terms on the site before they take effect.',
          },
        ],
      },
    ],
  },
  privacy: {
    title: { fa: 'حریم خصوصی', en: 'Privacy' },
    sections: [
      {
        h: { fa: '۱. چه اطلاعاتی نگه می‌داریم', en: '1. What we keep' },
        p: [
          { fa: 'ورود: نام، ایمیل و عکس حساب گوگل، یا شناسه، نام، نام کاربری و عکس تلگرام.', en: 'Sign-in: name, email and photo of your Google account, or your Telegram id, name, username and photo.' },
          { fa: 'حساب: آدرس کیف پول‌ها، موجودی، واریز، برداشت، سفارش، معامله، انتقال و استیک.', en: 'Account: wallet addresses, balances, deposits, withdrawals, orders, trades, transfers and stakes.' },
          {
            fa: 'احراز هویت، فقط اگر بفرستید: نام کامل، کشور، نوع و شمارهٔ مدرک، تاریخ تولد، راه تماس و مدارکی که خودتان می‌فرستید.',
            en: 'Identity check, only if you send it: full name, country, document type and number, date of birth, contact and any documents you submit.',
          },
          { fa: 'P2P: کشور، روش و شمارهٔ حساب پرداخت، پیام‌ها و عکس‌های چت سفارش.', en: 'P2P: country, payment method and account number, and the messages and images in the order chat.' },
          { fa: 'فنی: آدرس IP و گزارش‌های سرور، برای امنیت و جلوگیری از سوءاستفاده.', en: 'Technical: IP address and server logs, for security and to stop abuse.' },
        ],
      },
      {
        h: { fa: '۲. برای چه استفاده می‌شود', en: '2. What it is used for' },
        p: [
          {
            fa: 'برای اجرای حساب و معاملات شما، امنیت، حل اختلاف P2P، پشتیبانی، پیام‌های مهم در تلگرام و ایمیل و انجام وظایف قانونی. اطلاعات شما را نمی‌فروشیم.',
            en: 'To run your account and trades, for security, P2P disputes, support, important messages by Telegram and email, and legal duties. We do not sell your data.',
          },
        ],
      },
      {
        h: { fa: '۳. چه کسانی آن را می‌بینند', en: '3. Who else sees it' },
        p: [
          {
            fa: 'خدماتی که سایت با آن‌ها کار می‌کند: Google Cloud و Firebase (میزبانی و ورود)، Neon (دیتابیس)، Telegram (ورود و پیام) و Gmail (ایمیل‌های امنیتی).',
            en: 'Services the site runs on: Google Cloud and Firebase (hosting and sign-in), Neon (database), Telegram (sign-in and messages) and Gmail (security emails).',
          },
          {
            fa: 'وقتی از سواپ، فیوچرز یا اتصال کیف پول استفاده می‌کنید، آدرس کیف پول و درخواست شما به ارائه‌دهندگان همان خدمت می‌رسد؛ مانند STON.fi، ‏0x، ‏KyberSwap، ‏Orderly و Reown/WalletConnect. نمودارها قیمت را مستقیم از خدمات بیرونی می‌گیرند. این خدمات ممکن است دادهٔ فنی خود را جمع کنند.',
            en: 'When you use Swap, Futures or connect a wallet, your wallet address and request reach the providers of that service, such as STON.fi, 0x, KyberSwap, Orderly and Reown/WalletConnect. Charts load prices directly from outside services. These services may collect technical data of their own.',
          },
          {
            fa: 'در P2P، طرف سفارش شما نام و مشخصات پرداختی را می‌بیند که برای آن سفارش لازم است. اگر از یک پروژهٔ همکار توکن می‌گیرید یا می‌فرستید، شناسهٔ تلگرام شما با همان پروژه تطبیق داده می‌شود.',
            en: 'In P2P, the other side of your order sees the name and payment details that order needs. If you receive tokens from or send them to a partner project, your Telegram id is matched with that project.',
          },
          { fa: 'مراجع قانونی، وقتی قانون ما را ملزم کند.', en: 'Authorities, when the law requires it.' },
          { fa: 'تراکنش‌های بلاک‌چین عمومی و همیشگی‌اند و ما نمی‌توانیم آن‌ها را پاک کنیم.', en: 'Blockchain transactions are public and permanent; we cannot delete them.' },
        ],
      },
      {
        h: { fa: '۴. مدت نگهداری و حق شما', en: '4. How long, and your rights' },
        p: [
          {
            fa: 'سوابق مالی برای حسابرسی و قانون نگه داشته می‌شود و پاک نمی‌شود. نسخه‌های پشتیبان برای مدت محدودی می‌مانند. مدت دقیق هر مورد را وکیل طبق قانون {country} تعیین می‌کند.',
            en: 'Financial records are kept for audit and legal reasons and are not deleted. Backups are kept for a limited time. A lawyer is to set the exact periods under the law of {country}.',
          },
          {
            fa: 'می‌توانید بخواهید اطلاعات خود را ببینید، اصلاح کنید یا، جایی که قانون اجازه می‌دهد، پاک کنید. از صفحهٔ تماس پیام دهید.',
            en: 'You can ask to see, correct or, where the law allows, delete your data. Write to us from the contact page.',
          },
          {
            fa: 'مرورگر شما تنظیماتی مانند زبان و وضعیت ورود را در حافظهٔ خود نگه می‌دارد.',
            en: 'Your browser stores settings such as language and sign-in state.',
          },
        ],
      },
    ],
  },
  risk: {
    title: { fa: 'هشدار ریسک', en: 'Risk warning' },
    sections: [
      {
        h: { fa: 'ممکن است همهٔ پول خود را از دست بدهید', en: 'You can lose all of your money' },
        p: [
          {
            fa: 'قیمت رمزارزها سریع و شدید تغییر می‌کند. فقط پولی را وارد کنید که از دست دادن آن به زندگی شما ضرر نمی‌زند. هیچ چیز در این سایت مشاورهٔ مالی نیست.',
            en: 'Crypto prices change fast and sharply. Use only money you can afford to lose. Nothing on this site is financial advice.',
          },
        ],
      },
      {
        h: { fa: 'توکن‌های کوچک و نقدینگی کم', en: 'Small tokens and low liquidity' },
        p: [
          {
            fa: 'توکن‌هایی مانند PAISA و ANTS بازار کوچکی دارند. یک معاملهٔ نسبتاً کوچک می‌تواند قیمت را زیاد تغییر دهد و ممکن است نتوانید هر وقت خواستید یا با قیمت دلخواه بفروشید.',
            en: 'Tokens such as PAISA and ANTS have small markets. A fairly small trade can move the price a lot, and you may not be able to sell when you want or at the price you want.',
          },
          {
            fa: 'Sepex ممکن است با پروژهٔ یک توکن لیست‌شده ارتباط داشته باشد یا خودش آن توکن را نگه دارد.',
            en: 'Sepex may be connected to the project behind a listed token, or hold that token itself.',
          },
        ],
      },
      {
        h: { fa: 'فیوچرز و اهرم', en: 'Futures and leverage' },
        p: [
          {
            fa: 'اهرم سود و ضرر را چند برابر می‌کند. یک تغییر کوچک قیمت می‌تواند موقعیت شما را ببندد و تمام وثیقه را از بین ببرد. اگر تجربه ندارید، از فیوچرز استفاده نکنید.',
            en: 'Leverage multiplies profit and loss. A small price move can close your position and wipe out all of your margin. Do not use futures if you have no experience.',
          },
        ],
      },
      {
        h: { fa: 'نگهداری دارایی نزد صرافی', en: 'Assets held by the exchange' },
        p: [
          {
            fa: 'دارایی داخل حساب صرافی نزد ماست، نه در کیف پول شما. هک، خطای نرم‌افزار یا مشکل مالی می‌تواند باعث تأخیر یا از دست رفتن آن شود. این دارایی بیمهٔ سپرده ندارد. مقدار زیاد را در کیف پول خودتان نگه دارید.',
            en: 'Assets in your exchange account are with us, not in your wallet. A hack, a software fault or a financial problem could delay or lose them. They have no deposit insurance. Keep large amounts in your own wallet.',
          },
        ],
      },
      {
        h: { fa: 'شبکه‌ها، قراردادها و قانون', en: 'Networks, contracts and law' },
        p: [
          {
            fa: 'تراکنش به آدرس یا شبکهٔ اشتباه برگشت ندارد. قراردادهای هوشمند و پل‌ها ممکن است خطا داشته باشند. قانون کشورها هم می‌تواند تغییر کند و دسترسی شما را محدود کند.',
            en: 'A transaction to the wrong address or network cannot be reversed. Smart contracts and bridges can have faults. Laws can change and limit your access.',
          },
        ],
      },
    ],
  },
  contact: {
    title: { fa: 'تماس و پشتیبانی', en: 'Contact and support' },
    sections: [
      {
        h: { fa: 'راه‌های تماس', en: 'How to reach us' },
        p: [
          { fa: 'تلگرام: {telegram}', en: 'Telegram: {telegram}' },
          { fa: 'ایمیل: {email}', en: 'Email: {email}' },
        ],
      },
      {
        h: { fa: 'چه چیزی بنویسید', en: 'What to write' },
        p: [
          {
            fa: 'شمارهٔ حساب ۸ رقمی، شمارهٔ برداشت یا سفارش، و هش تراکنش (TxID) را بنویسید. برای سفارش P2P، اول در صفحهٔ همان سفارش «اعتراض» ثبت کنید.',
            en: 'Give your 8-digit account number, the withdrawal or order number, and the transaction hash (TxID). For a P2P order, open an appeal on the order page first.',
          },
        ],
      },
      {
        h: { fa: 'مراقب کلاهبرداری باشید', en: 'Watch out for scams' },
        p: [
          {
            fa: 'پشتیبانی هیچ‌وقت کلمات بازیابی کیف پول، کلید خصوصی یا رمز شما را نمی‌خواهد و از شما نمی‌خواهد به آدرسی پول بفرستید.',
            en: 'Support never asks for your wallet recovery words, private key or password, and never asks you to send money to an address.',
          },
        ],
      },
    ],
  },
};
