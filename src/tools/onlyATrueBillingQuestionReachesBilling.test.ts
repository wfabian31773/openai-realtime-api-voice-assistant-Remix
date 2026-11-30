/**
 * v281 — ONLY A TRUE BILLING QUESTION REACHES BILLING.
 *
 * Operator, 2026-11-30: "only true billing questions, billing does not take
 * payments for surgery or any other procedure, they just collect and resolve
 * billing questions after the fact, not a price for surgery or anything like
 * that."
 *
 * The corpus: every agent ticket on optical, surgery, tech and the after-hours
 * line, 2026-10-31..12-01, whose description used a billing word (139). None
 * was filed in Billing (department 4); staff moved 15 there by hand. Each row
 * below is a real ticket and call SID with synthetic words in that ticket's
 * shape (no patient words reach git, RULE THREE). Against the real
 * descriptions, read off-repo: 16 to Billing, 0 wrongly, 0 missed, 123 kept.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const create = vi.fn();
const lookup = vi.fn();
vi.mock('../services/durableTicketFiling', () => ({
  createTicketDurable: (...args: unknown[]) => create(...args),
  postFailureToolResult: (r: unknown) => r,
  repeatFilingFields: () => ({}),
}));
vi.mock('../../server/services/ticketingApiClient', () => ({
  ticketingApiClient: { lookupProviderAndLocation: (...args: unknown[]) => lookup(...args) },
  lookupWasUnavailable: () => false,
}));
vi.mock('../services/scheduleLookupService', () => ({ scheduleLookupService: {} }));

import { BILLING, billingPairFor, detectCrossQueue, isAfterTheFactBillingQuestion } from './queueRouting';
import { afterHoursRouteNote, routeAfterHoursTicket } from '../services/afterHoursRouting';
import { runTool } from './registry';
import './surgeryTools';
import './opticalTools';
import './techTools';
import { resetGateAttempts } from './gateAttempts';
import { resetVerifiedIdentities } from './verifiedIdentity';

const OPTICAL = 1;
const SURGERY = 2;
const TECH = 3;
const AFTER_HOURS = 8;
/** 2026-10-02 06:30 Pacific, inside the morning window. */
const MORNING = new Date('2026-10-02T13:30:00Z');

/** Where the router files it: the redirect's department, or the line's own. */
const filedIn = (text: string, home: number) => detectCrossQueue(text, home)?.departmentId ?? home;

beforeEach(() => {
  create.mockReset();
  lookup.mockReset();
  resetGateAttempts();
  resetVerifiedIdentities();
});

describe('a question about a bill that already happened goes to Billing from optical, surgery and tech', () => {
  // [call SID, ticket, line, words, Billing's request type / reason]
  // Staff moved every one of these to Billing.
  const TO_BILLING: Array<[string, string, number, string, number, number]> = [
    ['CAa812b4db15412befdd051f700cbfc5ef', 'VA-81990', OPTICAL, 'I need a statement.', 18, 82],
    ['CAf6e8e1e746c2228d256b6a0b746c007e', 'VA-86983', OPTICAL,
      'Caller would like someone from billing to go over an insurance question.', 78, 548],
    ['CA9a8585b0e292a2c195ccc1b669e964b0', 'VA-88723', OPTICAL,
      "Patient called about a payment for last Friday's visit and wants the bill sent to her home.", 78, 548],
    ['CAb0e58f594886e884291b1f3d7615f5ff', 'VA-89395', OPTICAL,
      'Caller got a notice that a bill is unpaid; she says it was already paid and disputes it.', 78, 548],
    ['CAea64147beb7a3110d8416e8433b8c40f', 'VA-89823', OPTICAL,
      'Caller says her visit was billed to the wrong insurance plan.', 78, 548],
    ['CAe043f13dd39d9d991874b6588e2a4f45', 'VA-79106', SURGERY,
      'Caller asks billing to call her back about her account.', 78, 548],
    ['CA3191cb635681ef6ed64464cbc481a450', 'VA-79412', SURGERY,
      'Caller has a billing question about a $57 charge.', 78, 548],
    ['CA63e2b513f339cc06974ce1bf2664896a', 'VA-81448', SURGERY,
      'Caller has a question for billing about her insurance.', 78, 548],
    ['CA77898cf149272a2ad10c2d8999af89eb', 'VA-84421', SURGERY,
      'Caller says the bill lists the wrong year for an $85 anesthesia charge, and the pay code printed on it is rejected.', 78, 548],
    ['CA77f3817870f7ee32951dc727cc8d6aec', 'VA-85898', SURGERY,
      'Caller needs billing to give her the right code.', 78, 548],
    ['CA50a986c96d699533ea81dbcbe772db01', 'VA-86853', SURGERY,
      'Caller would like to go over an anesthesia bill from last month.', 78, 548],
    ['CAbac029bd96ae151ad7f52fee811f7772', 'VA-84768', TECH,
      'Caller got a text about a $45 charge for her visit. She has coverage and asks why she has to pay it.', 78, 548],
  ];
  for (const [sid, ticket, line, words, type, reason] of TO_BILLING) {
    it(`${ticket} (${sid}) files in Billing as ${type}/${reason}`, () => {
      const r = detectCrossQueue(words, line);
      expect(r?.departmentId).toBe(BILLING);
      expect(r?.requestTypeId).toBe(type);
      expect(r?.requestReasonId).toBe(reason);
      expect(r?.departmentName).toBe('Billing');
    });
  }
});

describe('the after-hours line files a question about a bill that already happened in Billing', () => {
  // [call SID, ticket, the model's request_summary]
  const AFTER_HOURS_TO_BILLING: Array<[string, string, string]> = [
    ['CA9ea7eb5aec134c4776e5cfd95574d79a', 'VA-79802', 'Caller asks what her current account balance is.'],
    ['CA346d36f0d6b8ac40d5fda3cc22a5c742', 'VA-80933',
      'Caller says there is a billing error: she was told she has no vision insurance but she has it.'],
    ['CA80d2c8952dccab073d8fa75a553293b9', 'VA-87259',
      'Caller has a billing issue that is still unresolved after calling several times.'],
    ['CA0740f452931f3f8dc809f8d8a3fb5668', 'VA-89733',
      'Caller received a bill for $25 for an eye doctor visit and she has insurance.'],
    ['CA99e14e5aa6b376d077f60da9659d9f09', 'VA-90396',
      'Caller has been waiting months for a refund check for $318.75 she was promised.'],
  ];
  for (const [sid, ticket, words] of AFTER_HOURS_TO_BILLING) {
    it(`${ticket} (${sid}) routes to Billing`, () => {
      expect(isAfterTheFactBillingQuestion(words, AFTER_HOURS)).toBe(true);
      const route = routeAfterHoursTicket({
        text: words,
        billingQuestion: isAfterTheFactBillingQuestion(words, AFTER_HOURS),
        now: MORNING,
      });
      expect(route).toEqual({ kind: 'billing', departmentId: BILLING });
      expect(afterHoursRouteNote(route.kind)).toMatch(/^BILLING:/);
    });
  }

  it('a refund reads as Billing\'s refund request (VA-90396)', () => {
    expect(billingPairFor('Caller has been waiting months for a refund check for $318.75.')).toEqual({
      requestTypeId: 15, requestReasonId: 69, requestReason: 'Refund Request',
    });
  });

  it('a balance reads as Billing\'s balance question (VA-79802)', () => {
    expect(billingPairFor('Caller asks what her current account balance is.')).toEqual({
      requestTypeId: 15, requestReasonId: 68, requestReason: 'Balance Question',
    });
  });

  it('a post-op prescription problem still outranks Billing', () => {
    const route = routeAfterHoursTicket({
      text: 'Was charged for the drops from today\'s surgery and they are not at the pharmacy.',
      postOpMedication: true,
      billingQuestion: true,
      now: MORNING,
    });
    expect(route.kind).toBe('post_op_medication');
  });
});

describe('what Billing does not take stays on the line that took it', () => {
  // [call SID, ticket, line, words]. The surgery rows are bills for a surgery
  // and stay with the coordinators (the operator: Billing does not take
  // payments for surgery or any other procedure).
  const STAYS: Array<[string, string, number, string]> = [
    ['CA8f30aa51aadb2a0768798c40656fc1e6', 'VA-80446', SURGERY,
      'Caller received a bill from surgery and says she paid it already.'],
    ['CA93fa73d5c0427f9b3556098505427a13', 'VA-83876', SURGERY,
      'Patient was charged for surgery and has Medicare and Medi-Cal.'],
    ['CA5ecfdbe1c20b3708b221af444c1d787b', 'VA-85937', SURGERY,
      'Caller was charged $1,900 for a surgery that never happened and asks for a refund.'],
    ['CA611a5274d2cfe2416d4be03619569392', 'VA-87713', SURGERY,
      'The surgery did not take place but the patient was charged.'],
    ['CA3c284b467e19e4731656f72ec3dad04d', 'VA-88237', SURGERY,
      'Patient says she was billed incorrectly for cataract surgery and paid with CareCredit.'],
    // A refund on the surgery line is the coordinator's surgery payment.
    ['CA60f019329edc954953c6d9bcaa974ea6', 'VA-79193', SURGERY,
      'Caller asks when the coordinator will send her refund.'],
    ['CA21f2c73a78985edad1ccb67a5f1843de', 'VA-85629', SURGERY,
      'Patient had a cataract consult and is still waiting on the coordinator to send her refund.'],
    // A payment with no bill behind it (staff moved this one; open for the operator).
    ['CA23e2362d40eb927871ba89fa574dc84b', 'VA-89050', SURGERY, 'Caller is calling to pay.'],
    // A medication or a pharmacy is the tech line's.
    ['CA6fcc724823881319802a3b2ca7bf4dee', 'VA-84101', TECH, 'Patient wants a refund for Restasis.'],
    ['CAc16d4e0c4d5ff0fe4f1e32379fe07d16', 'VA-85338', TECH,
      'The Restasis copay is too high at the pharmacy and she was charged $65.'],
    ['CAdb5426deccae283011497ccf81dbc1f3', 'VA-87621', TECH, 'Patient was charged a $415 copay for Xdemvy.'],
    ['CA848e6853d0826d77be11e09ddef397c8', 'VA-82788', TECH,
      'The specialty pharmacy charged her a copay over $450.'],
    ['CAedbb1a9a26e00fa5bcd11e3ae98b6eea', 'VA-85976', TECH,
      'She says the drop costs too much and a copay was charged.'],
    // A price before the visit is not a bill.
    ['CA465ef5cc71729d2a2d6e1684e3a14a6d', 'VA-81641', OPTICAL,
      'Patient wants an estimate of her balance before her appointment.'],
    ['CAa8051b81a11538b38d8bda51e8a846f9', 'VA-81467', OPTICAL,
      'Patient was told to pay the balance on her deductible before the appointment.'],
    // Glasses are Optical's.
    ['CA11aef7534f4734f555736e54749c68b6', 'VA-86806', OPTICAL,
      'Caller has a balance question on her new glasses order.'],
    ['CAb7d8be4096a50990475fabf4ed190d68', 'VA-84087', OPTICAL, 'Patient wants to pay the bill for her glasses.'],
    ['CA86ebb3c06fabf06a4e40757369a6f13a', 'VA-87004', OPTICAL,
      'Caller would like to pay down the balance for her glasses order.'],
  ];
  for (const [sid, ticket, line, words] of STAYS) {
    it(`${ticket} (${sid}) is not filed in Billing`, () => {
      expect(isAfterTheFactBillingQuestion(words, line)).toBe(false);
      expect(filedIn(words, line)).not.toBe(BILLING);
    });
  }

  // A vendor calling about OUR accounts payable (staff moved all three to
  // Billing; open for the operator) and an hours question.
  const AFTER_HOURS_STAYS: Array<[string, string, string]> = [
    ['CA0f4fe4706a7fba5d25dce5f1b892afc5', 'VA-80412',
      'Caller from accounts payable at a vendor about a past due balance on our account.'],
    ['CAc08c17d9f34dd07b1c8c65d4effd940c', 'VA-80413',
      'Caller from a supplier credit department about an unpaid invoice.'],
    ['CA46a65813fb3ce11ff6dfc98c065c15a9', 'VA-82207',
      'Vendor calling about the outstanding balance on the practice account.'],
    ['CA8989997d77375ed9b2762c0db6a45430', 'VA-90358', 'Caller asked what time the office opens.'],
  ];
  for (const [sid, ticket, words] of AFTER_HOURS_STAYS) {
    it(`${ticket} (${sid}) is not routed to Billing after hours`, () => {
      expect(isAfterTheFactBillingQuestion(words, AFTER_HOURS)).toBe(false);
    });
  }
});

describe('the controls', () => {
  it('a name is not a bill', () => {
    expect(isAfterTheFactBillingQuestion('Okay, Bill.', OPTICAL)).toBe(false);
  });

  it('a billing word under a negation is not a billing question', () => {
    expect(filedIn('Not a billing question; she needs her appointment moved.', OPTICAL)).not.toBe(BILLING);
    expect(isAfterTheFactBillingQuestion('There is no specific bill, she just needs an appointment.', TECH)).toBe(false);
  });

  it('a charge that has not happened is not a bill', () => {
    expect(isAfterTheFactBillingQuestion('Will I be billed for the visit?', OPTICAL)).toBe(false);
    expect(isAfterTheFactBillingQuestion('Am I going to be charged for the missed appointment?', TECH)).toBe(false);
    expect(isAfterTheFactBillingQuestion('Is she going to get billed for the exam?', AFTER_HOURS)).toBe(false);
  });

  it('a charge that did happen beside a quoted price still is one', () => {
    expect(isAfterTheFactBillingQuestion(
      'She was told the visit would cost $35, but she was charged $95 on her statement.', TECH,
    )).toBe(true);
    expect(isAfterTheFactBillingQuestion(
      'He was told he would be billed nothing, but he got a bill for $60.', OPTICAL,
    )).toBe(true);
  });

  it('a price for a surgery or a procedure is never Billing\'s', () => {
    expect(filedIn('How much will the cataract surgery cost?', SURGERY)).not.toBe(BILLING);
    expect(isAfterTheFactBillingQuestion('What is the price of LASIK and can she pay a deposit?', SURGERY)).toBe(false);
    expect(isAfterTheFactBillingQuestion('She wants a payment link for her surgery deposit.', OPTICAL)).toBe(false);
    expect(isAfterTheFactBillingQuestion('She wants to set up financing through CareCredit for the balance.', TECH)).toBe(false);
  });

  it('a symptom is never Billing\'s', () => {
    expect(isAfterTheFactBillingQuestion(
      'She got a bill for her visit and her eye has been red and painful since yesterday.', TECH,
    )).toBe(false);
  });

  it('a records request is not Billing\'s', () => {
    expect(isAfterTheFactBillingQuestion(
      'Patient wants a copy of her medical records and the bill for her last visit.', OPTICAL,
    )).toBe(false);
  });

  it('PCP, the records line and the HVA Hub never route to Billing', () => {
    const words = 'Patient has a question about a $57 charge on her statement.';
    expect(isAfterTheFactBillingQuestion(words, 18)).toBe(true);
    for (const home of [18, 16, 9]) {
      expect(detectCrossQueue(words, home)?.departmentId ?? home).not.toBe(BILLING);
    }
  });

  it('the after-hours model\'s billing_question category alone never routes', () => {
    // How the no-ivr tool calls it: the flag is the detector's, never the
    // category's, so a price question tagged billing_question routes as before.
    const text = 'How much does an eye exam cost without insurance?';
    const route = routeAfterHoursTicket({
      text,
      billingQuestion: isAfterTheFactBillingQuestion(text, AFTER_HOURS),
      now: MORNING,
    });
    expect(route.kind).not.toBe('billing');
  });
});

describe('the filing tools file a billing question in Billing', () => {
  const PATIENT = {
    first_name: 'Avery', last_name: 'Example', date_of_birth: '01/02/1980',
    callback_number: '2025550142',
  };

  it('file_surgery_ticket files VA-79412 in Billing with no surgeon asked (CA3191cb635681ef6ed64464cbc481a450)', async () => {
    create.mockResolvedValue({ success: true, ticketNumber: 'VA-TEST' });
    lookup.mockResolvedValue({ success: true, locationId: 7 });
    const r = await runTool('file_surgery_ticket', {
      ...PATIENT,
      call_sid: 'CA3191cb635681ef6ed64464cbc481a450',
      request_description: 'Caller has a billing question about a $57 charge.',
    });
    expect(r).toMatchObject({ success: true });
    expect(create).toHaveBeenCalledTimes(1);
    const payload = create.mock.calls[0][0] as Record<string, unknown>;
    expect(payload).toMatchObject({ departmentId: BILLING, requestTypeId: 78, requestReasonId: 548 });
    expect(payload.routingAskExhausted).toBeUndefined();
  });

  it('classify_surgery_request agrees, and says not to ask for a surgeon', async () => {
    const r = (await runTool('classify_surgery_request', {
      request_description: 'Caller would like to go over an anesthesia bill from last month.',
    })) as Record<string, unknown>;
    expect(r.department_id).toBe(BILLING);
    expect(String(r.fix)).toMatch(/Do not ask for a surgery date or surgeon/);
  });

  it('file_optical_ticket files VA-89823 in Billing and asks for no office (CAea64147beb7a3110d8416e8433b8c40f)', async () => {
    create.mockResolvedValue({ success: true, ticketNumber: 'VA-TEST' });
    lookup.mockResolvedValue({ success: true });
    const r = await runTool('file_optical_ticket', {
      ...PATIENT,
      call_sid: 'CAea64147beb7a3110d8416e8433b8c40f',
      request_description: 'Caller says her visit was billed to the wrong insurance plan.',
    });
    expect(r).toMatchObject({ success: true });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0]).toMatchObject({ departmentId: BILLING });
  });

  it('file_tech_ticket files VA-84768 in Billing (CAbac029bd96ae151ad7f52fee811f7772)', async () => {
    create.mockResolvedValue({ success: true, ticketNumber: 'VA-TEST' });
    lookup.mockResolvedValue({ success: true, locationId: 7 });
    const r = await runTool('file_tech_ticket', {
      ...PATIENT,
      call_sid: 'CAbac029bd96ae151ad7f52fee811f7772',
      location: 'Testville',
      request_description:
        'Caller got a text about a $45 charge for her visit. She has coverage and asks why she has to pay it.',
    });
    expect(r).toMatchObject({ success: true });
    expect(create.mock.calls[0][0]).toMatchObject({ departmentId: BILLING });
  });

  it('a surgery bill still files in Surgery (VA-87713, CA611a5274d2cfe2416d4be03619569392)', async () => {
    create.mockResolvedValue({ success: true, ticketNumber: 'VA-TEST' });
    lookup.mockResolvedValue({ success: true, providerId: 88, locationId: 7 });
    await runTool('file_surgery_ticket', {
      ...PATIENT,
      call_sid: 'CA611a5274d2cfe2416d4be03619569392',
      request_description: 'The surgery did not take place but the patient was charged.',
      surgeon: 'Synthetic Surgeon', location: 'Testville',
    });
    expect(create.mock.calls[0][0]).toMatchObject({ departmentId: SURGERY });
  });
});
