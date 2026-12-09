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
  it('a tool payload loses a card number, keeps a phone number and a 12-digit reference', () => {
    expect(scrubString('pay with 4111 1111 1111 1111 today')).toBe('pay with [card number removed] today');
    expect(scrubString('call 555-555-0100')).toBe('call 555-555-0100');
    expect(removeCardNumbers('ref 123456789012')).toBe('ref 123456789012');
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

describe('codex round 4', () => {
  it('a card followed by its security code is removed whole', () => {
    expect(removeCardNumbers('4111 1111 1111 1111 123')).toBe('[card number removed]');
    expect(scrubString('card 4111111111111111 cvv 123')).toBe('card [card number removed] cvv 123');
  });
  it('a phone number pair is not a card', () => {
    expect(removeCardNumbers('5555550100')).toBe('5555550100');
  });
});

describe('codex round 5', () => {
  it('non-breaking spaces and typographic dashes do not hide a card', () => {
    expect(removeCardNumbers('4111\u00a01111\u00a01111\u00a01111')).toBe('[card number removed]');
    expect(removeCardNumbers('4111\u20131111\u20131111\u20131111')).toBe('[card number removed]');
  });
});

describe('codex round 6', () => {
  it('a card right after a callback number in one digit run is removed', () => {
    expect(removeCardNumbers('5555550100 4111111111111111')).toBe('[card number removed]');
  });
});
