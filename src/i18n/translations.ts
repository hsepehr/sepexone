import { trTable, type Language } from './index';

export const copy = {
  fa: {
    brand: 'Sepex',
    nav: {
      swap: 'سواپ',
      spot: 'اسپات',
      futures: 'فیوچرز',
      staking: 'استیکینگ',
      admin: 'مدیریت لیستینگ',
    },
    authModal: {
      layer4Title: '۴. نشست معاملاتی فیوچرز',
      orderlyReady: 'حساب فیوچرز و کلید معاملاتی فعال است',
      orderlyNotReady: 'نیازمند اتصال کیف پول EVM و امضای یک‌باره برای فعال‌سازی معامله بدون گس',
      activateOrderly: 'ثبت حساب و ساخت کلید معاملاتی فیوچرز',
      syncToProfile: 'ذخیره آدرس‌ها در پروفایل یکپارچه',
      synced: 'در پروفایل ابری ذخیره شد',
    },
    pools: {
      title: 'استخرهای نقدینگی و توکن‌های اختصاصی',
      subtitle: 'پروژه‌های لیست‌شده در صرافی و نقدینگی آن‌ها',
      addLiquidity: 'افزودن نقدینگی (LP)',
      tvl: 'ارزش قفل‌شده (TVL)',
      apr: 'تخمین سود سالانه (APR)',
      fee: 'کارمزد استخر',
    },
    staking: {
      flexible: 'آزاد (بدون قفل)',
    },
    admin: {
      title: 'پنل مدیریت لیستینگ توکن و ساخت استخر نقدینگی',
      subtitle: 'مدیریت اختصاصی توکن‌های جیتون و EVM، ایجاد استخر روی STON.fi و تعریف صندوق‌های استیکینگ',
      unauthorized: 'دسترسی مدیریت فقط برای حساب‌های ادمین مجاز است.',
      tabToken: 'لیست کردن توکن جدید',
      tabPool: 'ساخت استخر نقدینگی (STON.fi)',
      tabStaking: 'مدیریت مضاربت، ضرایب و تسویه استیکینگ',
      fetchJetton: 'استعلام خودکار از بلاکچین TON',
      publishToken: 'انتشار توکن در صرافی',
      createPoolBtn: 'ساخت استخر و ثبت در صرافی',
      createStakingBtn: 'ذخیره تنظیمات استیکینگ',
    },
  },
  en: {
    brand: 'Sepex',
    nav: {
      swap: 'Swap',
      spot: 'Spot',
      futures: 'Futures',
      staking: 'Staking',
      admin: 'Admin Listing',
    },
    authModal: {
      layer4Title: '4. Futures Trading Session',
      orderlyReady: 'Futures account & trading key active',
      orderlyNotReady: 'Connect EVM wallet & sign once to enable gasless orderbook trading',
      activateOrderly: 'Register Account & Generate Futures Key',
      syncToProfile: 'Sync Wallets to Unified Profile',
      synced: 'Synced to cloud profile',
    },
    pools: {
      title: 'Liquidity Pools',
      subtitle: 'Projects listed on the exchange and their liquidity',
      addLiquidity: 'Add Liquidity (LP)',
      tvl: 'Total Value Locked',
      apr: 'Est. APR',
      fee: 'Pool Fee',
    },
    staking: {
      flexible: 'Flexible',
    },
    admin: {
      title: 'Admin Token Listing & Pool Creation Console',
      subtitle: 'List custom TON Jettons & EVM tokens, deploy STON.fi liquidity pools, and configure staking vaults',
      unauthorized: 'Admin access is restricted to authorized administrator accounts.',
      tabToken: 'List New Token',
      tabPool: 'Create Liquidity Pool (STON.fi)',
      tabStaking: 'Profit-Share, Plans & Payouts',
      fetchJetton: 'Fetch On-Chain Jetton Info',
      publishToken: 'Publish Token to Exchange',
      createPoolBtn: 'Create Pool & Register',
      createStakingBtn: 'Save Staking Config',
    },
  },
};

/** The table above in the page language (`_lang` makes callers re-render with it). */
export function t(_lang: Language) {
  return trTable(copy);
}
