/** Exact, locale-tolerant money parsing for partner price observations.
 * Returns a canonical decimal string; never converts monetary values to Number.
 */
const digitMap: Record<string, string> = {
  '۰':'0','۱':'1','۲':'2','۳':'3','۴':'4','۵':'5','۶':'6','۷':'7','۸':'8','۹':'9',
  '٠':'0','١':'1','٢':'2','٣':'3','٤':'4','٥':'5','٦':'6','٧':'7','٨':'8','٩':'9',
};

export type ParsedMoney = { canonical: string; error: null } | { canonical: null; error: 'required'|'format'|'negative'|'precision'|'range' };

export function parseLocalizedMoney(input: string): ParsedMoney {
  let value = input.trim().replace(/[۰-۹٠-٩]/g, digit => digitMap[digit]);
  if (!value) return { canonical: null, error: 'required' };
  value = value.replace(/[٫]/g, '.');
  if (value.startsWith('-') || value.startsWith('−')) return { canonical: null, error: 'negative' };
  if (value.startsWith('+')) value = value.slice(1);
  if (!value || /[^0-9.,٬\u00a0\u202f ]/.test(value)) return { canonical: null, error: 'format' };

  const decimalParts = value.split('.');
  if (decimalParts.length > 2) return { canonical: null, error: 'format' };
  let [integer, fraction] = decimalParts;
  if (integer === undefined || !integer) return { canonical: null, error: 'format' };
  if (fraction !== undefined && (!/^\d+$/.test(fraction) || fraction.length > 2)) {
    return { canonical: null, error: /^\d+$/.test(fraction) ? 'precision' : 'format' };
  }

  const grouping = /[,٬\u00a0\u202f ]/;
  if (grouping.test(integer)) {
    const separators = [...integer.matchAll(/[,٬\u00a0\u202f ]/g)].map(match => match[0]);
    if (new Set(separators).size > 1) return { canonical: null, error: 'format' };
    const groups = integer.split(/[,٬\u00a0\u202f ]/);
    if (!/^\d{1,3}$/.test(groups[0]) || groups.slice(1).some(group => !/^\d{3}$/.test(group))) {
      return { canonical: null, error: 'format' };
    }
    integer = groups.join('');
  } else if (!/^\d+$/.test(integer)) {
    return { canonical: null, error: 'format' };
  }
  integer = integer.replace(/^0+(?=\d)/, '');
  const canonical = `${integer}${fraction === undefined ? '' : `.${fraction}`}`;
  // NUMERIC(14,2): at most twelve integer digits and two fractional digits.
  if (integer.length > 12) return { canonical: null, error: 'range' };
  return { canonical, error: null };
}

export const PRICE_BASIS = [
  'person','group','room','night','room_night','vehicle','route','day','hour','meal','service','total',
] as const;
export type PriceBasis = typeof PRICE_BASIS[number];

export type PriceState = 'known'|'unknown'|'not_applicable'|'conflicting';
export type PriceObservationInput = {
  offerId: string;
  state: PriceState;
  amount: string;
  currency: string;
  denomination: string;
  basis: PriceBasis;
  taxIncluded: boolean | null;
  observedAt: string;
};

export function buildPriceObservation(input: PriceObservationInput):
  | { body: Record<string, unknown>; error: null }
  | { body: null; error: NonNullable<ParsedMoney['error']>|'currency'|'denomination' } {
  const body: Record<string, unknown> = {
    offer_id: input.offerId, price_state: input.state, observed_at: input.observedAt,
  };
  if (input.state !== 'known') return { body, error: null };
  const parsed = parseLocalizedMoney(input.amount);
  if (parsed.error) return { body: null, error: parsed.error };
  const currency = input.currency.trim();
  if (!/^[A-Z]{3}$/.test(currency)) return { body: null, error: 'currency' };
  const denomination = input.denomination.trim();
  if (!denomination) return { body: null, error: 'denomination' };
  return {
    body: {
      ...body, amount: parsed.canonical, currency, denomination, unit: input.basis,
      tax_included: input.taxIncluded,
    },
    error: null,
  };
}
