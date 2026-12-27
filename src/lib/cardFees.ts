/** The fee of a virtual card, as Kabuli Paisa counts it. Used by the server and by the order form. */
export interface CardFees {
  ferroPercent: number;
  ferroFixed: number;
  sepexPercent: number;
  sepexFixed: number;
}

/** Each half is rounded to the cent by itself; the fixed part is only for a new card. */
export function cardFeeCents(kind: 'issue' | 'topup', cardCents: number, f: CardFees): number {
  const half = (percent: number, fixed: number) => Math.round((cardCents * Math.round(percent * 100)) / 10_000 + (kind === 'issue' ? fixed * 100 : 0));
  return half(f.ferroPercent, f.ferroFixed) + half(f.sepexPercent, f.sepexFixed);
}
