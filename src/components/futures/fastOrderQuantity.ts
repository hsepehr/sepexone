/** What the trader chose in the quick order window: a typed amount, or a share of the largest order. */
export type QuantityChoice = { typed: string } | { percent: number };

/** Rounds down to the market's step, so an order is never larger than what was asked for. */
export function floorToStep(value: number, step: number): number {
  if (!(value > 0) || !(step > 0) || !Number.isFinite(value)) return 0;
  // the small term keeps 0.3 / 0.1 = 2.9999999999999996 at 3 steps
  const steps = Math.floor(value / step + 1e-9);
  return Number((steps * step).toFixed(stepDecimals(step)));
}

export function stepDecimals(step: number): number {
  const [mantissa, exponent] = String(step).split('e-');
  return (mantissa.split('.')[1]?.length ?? 0) + Number(exponent ?? 0);
}

/** The amount for one side. Buy and sell have their own largest order, so 25% is not the same amount for both. */
export function quantityFor(choice: QuantityChoice, max: number, step: number): number {
  return floorToStep('percent' in choice ? (max * choice.percent) / 100 : Number(choice.typed), step);
}

/** Keeps digits and one decimal point; Persian and Arabic digits count too. Returns null for anything else. */
export function cleanQuantity(text: string, decimals: number): string | null {
  const v = text
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/٫/g, '.')
    .trim();
  if (!/^\d*\.?\d*$/.test(v)) return null;
  const [whole, fraction] = v.split('.');
  if (fraction === undefined || decimals === 0) return whole;
  return `${whole || '0'}.${fraction.slice(0, decimals)}`;
}
