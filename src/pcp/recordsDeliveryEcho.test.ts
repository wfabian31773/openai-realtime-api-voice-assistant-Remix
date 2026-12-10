/**
 * v313 (Support Desk, Dec 9): confirm a delivery only when the ticket carries
 * it. VA-96098 was "by email" with no address; VA-95575, VA-95802 and
 * VA-96020 had no method or destination. Synthetic values only.
 */
import { describe, it, expect } from 'vitest';
import { spokenDeliveryLine, ticketDeliveryNote, DELIVERY_NOT_ON_TICKET_LINE } from './recordsDelivery';

const state = (over: Record<string, unknown>) => ({ ...over }) as never;

describe('the spoken delivery line follows the ticket', () => {
  it('method and destination on the ticket: confirmed, exactly', () => {
    const s = state({ recordsDeliveryMethod: 'fax', recordsDeliveryDestination: '760-555-0000' });
    expect(spokenDeliveryLine(s)).toMatch(/send them by fax to 760-555-0000/);
    expect(ticketDeliveryNote(s)).toMatch(/FAX to 760-555-0000/);
  });

  it('VA-96098 shape: "by email" with no address is NOT confirmed', () => {
    const s = state({ recordsDeliveryMethod: 'email' });
    expect(spokenDeliveryLine(s)).toBe(DELIVERY_NOT_ON_TICKET_LINE);
    expect(spokenDeliveryLine(s)).not.toMatch(/send them by email/);
    expect(ticketDeliveryNote(s)).toMatch(/destination NOT captured/);
  });

  it('VA-95802 / VA-96020 shape: no method at all is NOT confirmed', () => {
    expect(spokenDeliveryLine(state({}))).toBe(DELIVERY_NOT_ON_TICKET_LINE);
  });
});
