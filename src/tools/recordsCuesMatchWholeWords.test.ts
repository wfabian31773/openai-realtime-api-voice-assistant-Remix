/**
 * Short records cues ('ssa', 'ssi', 'ipa', 'edd') match whole words only.
 *
 * As substrings they fired inside ordinary words: "message", "possible",
 * "assistance", "recipient". A patient's cancel call read as a Social Security
 * records request. Synthetic text only.
 */
import { describe, it, expect } from 'vitest';
import { classifyRecords, classifyRequester, cueMatches, mentionsRecordsIntent } from './medicalRecordsTaxonomy';

const LEGAL = 'Records for Legal or Insurance';

describe('short records cues do not fire inside longer words', () => {
  const cancelCalls = [
    'Patient called to cancel her appointment next Tuesday and left a message.',
    'Patient needs assistance to cancel her appointment as soon as possible.',
    'Caller asked for permission to reschedule, the appointment was added by mistake.',
  ];

  for (const text of cancelCalls) {
    it(`a cancel call is not a records request: "${text}"`, () => {
      expect(classifyRecords(text)).toBeNull();
      expect(mentionsRecordsIntent(text)).toBe(false);
    });
  }

  it("'ipa' does not fire inside recipient / participate / anticipate", () => {
    expect(classifyRequester('The recipient would like to participate, we anticipate a reply.')).toBeNull();
  });
});

describe('short records cues still match as words', () => {
  it.each([
    'She is applying for SSA benefits and needs her chart.',
    'Records for SSI please.',
    'The request is from the SSA.',
    'ssa, disability office',
    'Records for the EDD claim.',
  ])('"%s" -> Records for Legal or Insurance', (text) => {
    expect(classifyRecords(text)?.requestReason).toBe(LEGAL);
  });

  it("'IPA' as a word is a health plan requester", () => {
    expect(classifyRequester('Calling from the IPA about a member chart.')).toBe('health_plan');
    expect(classifyRequester('IPA')).toBe('health_plan');
  });

  it('longer cues still match as stems', () => {
    expect(classifyRecords('Request from the attorneys for the patient')?.requestReason).toBe(LEGAL);
    expect(classifyRecords('We received two subpoenas for records')?.requestReason).toBe(LEGAL);
    expect(classifyRequester('Calling from a firm of attorneys')).toBe('legal');
    // `court` is five letters: a substring cue, so "courts" still reads as legal (Codex on #582).
    expect(classifyRequester('The courts need the patient records')).toBe('legal');
    expect(cueMatches('the courts need records', 'court')).toBe(true);
  });

  it('cueMatches: whole word for short cues, substring for long and multi-word cues', () => {
    expect(cueMatches('left a message', 'ssa')).toBe(false);
    expect(cueMatches('for ssa.', 'ssa')).toBe(true);
    expect(cueMatches('the attorneys', 'attorney')).toBe(true);
    expect(cueMatches("my doctor's notes", "doctor's note")).toBe(true);
  });
});
