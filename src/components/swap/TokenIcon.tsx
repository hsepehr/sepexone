import React, { useEffect, useState } from 'react';

const PALETTE = ['#10b981', '#0ea5e9', '#8b5cf6', '#f59e0b', '#ef4444', '#14b8a6', '#6366f1', '#ec4899'];

function colorFor(symbol: string): string {
  let h = 0;
  for (let i = 0; i < symbol.length; i++) h = (h * 31 + symbol.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

interface TokenIconProps {
  symbol: string;
  logoUrl?: string;
  fallbackUrl?: string;
  size?: number;
  badgeUrl?: string;
}

/** Token logo with a chain badge; falls back to a coloured monogram if no image loads. */
export function TokenIcon({ symbol, logoUrl, fallbackUrl, size = 36, badgeUrl }: TokenIconProps) {
  const sources = [logoUrl, fallbackUrl].filter(Boolean) as string[];
  const [idx, setIdx] = useState(0);
  useEffect(() => setIdx(0), [logoUrl, fallbackUrl]);
  const src = sources[idx];
  const letter = symbol.replace(/[^A-Za-z0-9]/g, '').slice(0, 1).toUpperCase() || '?';
  const badge = Math.round(size * 0.42);

  return (
    <span className="relative inline-flex shrink-0" style={{ width: size, height: size }}>
      {src ? (
        <img
          src={src}
          alt=""
          width={size}
          height={size}
          loading="lazy"
          onError={() => setIdx((i) => i + 1)}
          className="rounded-full object-cover bg-slate-800 w-full h-full"
        />
      ) : (
        <span
          className="rounded-full w-full h-full flex items-center justify-center font-bold text-white"
          style={{ background: colorFor(symbol), fontSize: size * 0.42 }}
        >
          {letter}
        </span>
      )}
      {badgeUrl && (
        <img
          src={badgeUrl}
          alt=""
          width={badge}
          height={badge}
          className="absolute -bottom-0.5 -end-0.5 rounded-full ring-2 ring-[#0d1424] bg-slate-900"
          style={{ width: badge, height: badge }}
          onError={(e) => ((e.target as HTMLImageElement).style.display = 'none')}
        />
      )}
    </span>
  );
}
