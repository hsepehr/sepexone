import React, { useState } from 'react';

/** Round profile picture; falls back to coloured initials when there is no photo or it fails to load. */
export function Avatar({ name, src, size = 32, className = '' }: { name: string; src?: string; size?: number; className?: string }) {
  const [broken, setBroken] = useState(''); // the address that failed, so a new photo gets its own try
  const initials =
    name
      .trim()
      .split(/\s+/)
      .slice(0, 2)
      .map((w) => Array.from(w)[0] || '')
      .join('')
      .toUpperCase() || '?';
  let hue = 0;
  for (const ch of name) hue = (hue * 31 + ch.charCodeAt(0)) % 360;
  const style: React.CSSProperties = { width: size, height: size, fontSize: Math.max(10, Math.round(size * 0.38)) };
  if (src && src !== broken) {
    return (
      <img
        src={src}
        alt=""
        referrerPolicy="no-referrer"
        onError={() => setBroken(src)}
        style={style}
        className={`rounded-full object-cover shrink-0 bg-slate-800 ${className}`}
      />
    );
  }
  return (
    <span
      aria-hidden
      style={{ ...style, background: `linear-gradient(135deg, hsl(${hue} 70% 45%), hsl(${(hue + 50) % 360} 70% 35%))` }}
      className={`rounded-full shrink-0 flex items-center justify-center font-semibold text-white ${className}`}
    >
      {initials}
    </span>
  );
}

export function GoogleIcon({ className = 'w-4 h-4' }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" className={className} aria-hidden>
      <path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.2-.1-2.3-.4-3.5z" />
      <path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34.1 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z" />
      <path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.2-.1-2.3-.4-3.5z" />
    </svg>
  );
}

export function TelegramIcon({ className = 'w-4 h-4' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden>
      <circle cx="12" cy="12" r="12" fill="#2AABEE" />
      <path
        fill="#fff"
        d="M5.4 11.8l11.6-4.5c.5-.2 1 .1.8.9l-2 9.3c-.1.7-.5.8-1.1.5l-3-2.2-1.4 1.4c-.2.2-.3.3-.6.3l.2-3.1 5.6-5.1c.2-.2 0-.3-.4-.1l-6.9 4.4-3-.9c-.6-.2-.7-.6.2-.9z"
      />
    </svg>
  );
}

export function TonIcon({ className = 'w-4 h-4' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden>
      <circle cx="12" cy="12" r="12" fill="#0098EA" />
      <path fill="#fff" d="M8.1 7h7.8c1.4 0 2.3 1.6 1.6 2.8l-4.8 8.3c-.3.5-1.1.5-1.4 0L6.5 9.8C5.8 8.6 6.7 7 8.1 7zm3.1 1.6H8.1c-.3 0-.5.3-.3.6l3.4 6.1V8.6zm1.6 0v6.7l3.4-6.1c.2-.3 0-.6-.3-.6h-3.1z" />
    </svg>
  );
}

export function EvmIcon({ className = 'w-4 h-4' }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" className={className} aria-hidden>
      <circle cx="12" cy="12" r="12" fill="#627EEA" />
      <path fill="#fff" fillOpacity=".6" d="M12.4 3v6.7l5.6 2.5z" />
      <path fill="#fff" d="M12.4 3L6.8 12.2l5.6-2.5z" />
      <path fill="#fff" fillOpacity=".6" d="M12.4 16.5V21l5.6-7.8z" />
      <path fill="#fff" d="M12.4 21v-4.5l-5.6-3.3z" />
      <path fill="#fff" fillOpacity=".2" d="M12.4 15.4l5.6-3.2-5.6-2.5z" />
      <path fill="#fff" fillOpacity=".6" d="M6.8 12.2l5.6 3.2V9.7z" />
    </svg>
  );
}

export function shortAddr(addr: string, head = 4, tail = 4): string {
  if (!addr) return '';
  return addr.length <= head + tail + 3 ? addr : `${addr.slice(0, head)}…${addr.slice(-tail)}`;
}

/** Tiny fa/en picker so these components don't need new translation keys. */
export function pick(language: string, fa: string, en: string): string {
  return language === 'fa' ? fa : en;
}
