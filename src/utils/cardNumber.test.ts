import { describe, it, expect } from 'vitest';
import { passesLuhn, removeCardNumbers } from './cardNumber';

process.env.DATABASE_URL ||= 'postgresql://unused:unused@127.0.0.1:5432/unused';
const { scrubString } = await import('../services/toolPayloads');
const { DRAFTED_REQUEST_TOOLS } = await import('../tools/draftedRequest');

describe('card numbers are never stored (v305)', () => {
  it('Luhn', () => {
    expect(passesLuhn('4111111111111111')).toBe(true);
    expect(passesLuhn('4111111111111112')).toBe(false);
  });
  it('a tool payload loses a card number, keeps a phone number and a non-card long number', () => {
    expect(scrubString('pay with 4111 1111 1111 1111 today')).toBe('pay with [card number removed] today');
    expect(scrubString('call 555-555-0100')).toBe('call 555-555-0100');
    expect(removeCardNumbers('ref 4111111111111112')).toBe('ref 4111111111111112');
  });
  it('the billing and research tools feed the teardown sweep their request', () => {
    for (const t of ['classify_billing_request', 'file_billing_ticket', 'classify_research_request', 'file_research_ticket']) {
      expect(DRAFTED_REQUEST_TOOLS.has(t)).toBe(true);
    }
  });
});

describe('codex round 3', () => {
  it('repeated separators do not hide a card number', () => {
    expect(scrubString('4111  1111  1111  1111')).toBe('[card number removed]');
    expect(removeCardNumbers('4111 - 1111 - 1111 - 1111')).toBe('[card number removed]');
  });
});
