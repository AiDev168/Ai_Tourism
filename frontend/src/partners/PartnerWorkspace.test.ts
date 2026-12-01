import { describe, expect, it } from 'vitest';
import { localScheduleInstant, partnerShareViewPath } from './PartnerWorkspace';
import { buildPriceObservation, parseLocalizedMoney, PRICE_BASIS } from './pricing';

describe('partner price form exact money contract', () => {
  it.each([
    ['۱۲۳٬۴۵۶٫۷۰', '123456.70'],
    ['١٬٢٣٤٫٥٠', '1234.50'],
    ['1,234.50', '1234.50'],
    ['000123.40', '123.40'],
    ['0', '0'],
  ])('normalizes %s without floating-point conversion', (input, expected) => {
    expect(parseLocalizedMoney(input)).toEqual({ canonical: expected, error: null });
  });

  it.each(['', '-1', '1,23', '1 23', '1,234 567', '1.234', 'NaN', '1e3'])('rejects invalid amount %s', input => {
    expect(parseLocalizedMoney(input).canonical).toBeNull();
  });

  it('keeps a zero amount distinct from an absent/unknown amount and exposes reusable bases', () => {
    expect(parseLocalizedMoney('0').canonical).toBe('0');
    expect(parseLocalizedMoney('').error).toBe('required');
    expect(PRICE_BASIS).toContain('room_night');
    expect(PRICE_BASIS).toContain('total');
  });

  it('sends canonical decimal strings and leaves all monetary fields absent for unknown prices', () => {
    const known=buildPriceObservation({offerId:'offer-1',state:'known',amount:'۱۲۳٬۴۵۶٫۷۰',currency:'IRR',denomination:'toman',basis:'person',taxIncluded:null,observedAt:'2026-12-01T00:00:00Z'});
    expect(known.error).toBeNull();
    expect(known.body).toMatchObject({amount:'123456.70',currency:'IRR',denomination:'toman',unit:'person'});
    const unknown=buildPriceObservation({offerId:'offer-1',state:'unknown',amount:'',currency:'',denomination:'',basis:'person',taxIncluded:null,observedAt:'2026-12-01T00:00:00Z'});
    expect(unknown.body).toEqual({offer_id:'offer-1',price_state:'unknown',observed_at:'2026-12-01T00:00:00Z'});
    expect(unknown.error).toBeNull();
    expect(buildPriceObservation({offerId:'offer-1',state:'known',amount:'1',currency:'IRR',denomination:' ',basis:'person',taxIncluded:null,observedAt:'now'}).error).toBe('denomination');
    expect(buildPriceObservation({offerId:'offer-1',state:'known',amount:'1',currency:'IR',denomination:'rial',basis:'person',taxIncluded:null,observedAt:'now'}).error).toBe('currency');
  });
});

describe('partner schedule timezone conversion', () => {
  it('converts the entered wall time in the selected IANA timezone', () => {
    expect(localScheduleInstant('2026-11-16T12:00','Asia/Tehran')).toBe('2026-11-16T08:30:00.000Z');
  });

  it('rejects a wall time that does not exist during a daylight-saving jump', () => {
    expect(() => localScheduleInstant('2026-03-08T02:30','America/New_York')).toThrow('invalid in selected time zone');
  });
});

describe('partner request and itinerary links', () => {
  it('creates different addressable links for the same protected revision', () => {
    const request = partnerShareViewPath('org-1', 'share-1', 2, 'request');
    const itinerary = partnerShareViewPath('org-1', 'share-1', 2, 'itinerary');
    expect(request).not.toBe(itinerary);
    const req = new URL(request, 'https://localhost:8443');
    const plan = new URL(itinerary, 'https://localhost:8443');
    expect(req.pathname).toBe('/partners');
    expect(req.searchParams.get('org')).toBe('org-1');
    expect(req.searchParams.get('share')).toBe('share-1');
    expect(req.searchParams.get('revision')).toBe('2');
    expect(req.searchParams.get('view')).toBe('request');
    expect(plan.searchParams.get('view')).toBe('itinerary');
    // The URLs identify a protected resource, and contain no authentication credentials.
    expect(req.searchParams.has('token')).toBe(false);
    expect(req.searchParams.has('key')).toBe(false);
  });

  it('does not confuse different company organizations or revisions', () => {
    const previous = partnerShareViewPath('org-A', 'same-share', 1, 'itinerary');
    const updated = partnerShareViewPath('org-A', 'same-share', 2, 'itinerary');
    const outsider = partnerShareViewPath('org-B', 'same-share', 2, 'itinerary');
    expect(previous).not.toBe(updated);
    expect(updated).not.toBe(outsider);
  });
});
