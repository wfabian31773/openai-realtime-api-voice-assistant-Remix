/**
 * The Billing line's categories (v305), and where a price question goes.
 *
 * Wayne, 2026-12-09: "There can only be two types of calls, the ones that are
 * questioning a bill or someone questioning a price for a product. All bills
 * go to billing and all prices go to the correct department, if its about a
 * multi focal, it goes to surgery, if it's about a pair of glasses it goes to
 * optical."
 *
 * So this module answers one question for file_billing_ticket: which
 * department, type and reason. A bill goes to Billing (department 4) with one
 * of department 4's own reasons, read by the SAME `billingPairFor` the v281
 * cross-queue route uses on the other lines, so there is one reading of a bill
 * in the fleet. A price goes to the product's department:
 *
 *   glasses, frames, contacts          Optical Support 1 / type 66 / reason 536 (Other - See Description)
 *   multifocal, IOL, cataract, LASIK,  Surgery Coordination 2 / type 65 / reason 533 (Deposit / Balance Question,
 *   surgery or any procedure             the surgery taxonomy's own price bucket)
 *   no product named                    HVA Hub 9 / type 37 / reason 179 (Benefits Check), the routing
 *                                         table's R-015 fallback for a coverage question
 *
 * Ids read from the ticketing database (vsmcxhxeirkoobmjcrbn) on 2026-12-09.
 * All are active. Department 4 also has Credit Card Declined (67), Claim
 * Resubmission (71) and others the line never files under: Support Desk's live
 * list for the line is the nine below.
 */
import { billingPairFor, detectCrossQueue, fold, isPriceQuestion, namesABill, namesAProcedure, BILLING, type QueueRedirect } from './queueRouting';
import { otherReasonFor } from './otherReason';

export const BILLING_DEPARTMENT_ID = BILLING;

export interface BillingReason {
  requestTypeId: number;
  requestReasonId: number;
  requestReason: string;
}

/** The nine department-4 reasons the Billing line files under (Support Desk, 2026-12-09). */
export const BILLING_REASONS: ReadonlyArray<BillingReason> = [
  { requestTypeId: 15, requestReasonId: 68, requestReason: 'Balance Question' },
  { requestTypeId: 15, requestReasonId: 69, requestReason: 'Refund Request' },
  { requestTypeId: 15, requestReasonId: 65, requestReason: 'Bill Not Received' },
  { requestTypeId: 15, requestReasonId: 66, requestReason: 'Payment Plan Setup' },
  { requestTypeId: 16, requestReasonId: 70, requestReason: 'Claim Denied' },
  { requestTypeId: 16, requestReasonId: 72, requestReason: 'EOB Discrepancy' },
  { requestTypeId: 18, requestReasonId: 79, requestReason: 'Collections Account' },
  { requestTypeId: 18, requestReasonId: 82, requestReason: 'Statement Request' },
  { requestTypeId: 78, requestReasonId: 548, requestReason: 'Other - See Description' },
];

export function billingReasonById(id: number): BillingReason | null {
  return BILLING_REASONS.find((r) => r.requestReasonId === id) ?? null;
}

export interface PriceRoute {
  departmentId: number;
  departmentName: string;
  requestTypeId: number;
  requestReasonId: number;
  requestReason: string;
  product: 'eyewear' | 'surgery' | 'medication' | 'unnamed';
}

/** Glasses, frames and contacts: what Optical sells. "Lens" alone is not here — "multifocal lenses" is a surgery word. */
const OPTICAL_PRODUCT =
  /\b(?:glasses|eyeglass(?:es)?|sunglasses|spectacles|frames?|contacts|contact[- ]lens(?:es)?|eyewear|optical|anteojos|gafas|lentes\s+de\s+contacto|armazon(?:es)?|progressive\s+(?:glasses|lenses)|bifocal\s+glasses|reading\s+glasses)\b/;
/** The operation words, multifocal first because Wayne named it. */
const SURGERY_PRODUCT =
  /\b(?:multi[- ]?focals?|multifocales?|trifocal\s+(?:lens|lenses|implant)|(?:premium|upgraded?|upgrade)\s+(?:lens|lenses|implant|iol)s?|lens\s+upgrade|toric|iols?|intraocular|implants?|cataracts?|catarata|lasik|prk|refractive|surgery|surgeries|surgical|cirugia|operation|procedure|light\s+adjustable)\b/;

/**
 * A medication's price (drops, a prescription, a copay at the pharmacy) is the
 * Tech team's: on the tech line those calls file as Prior Authorization
 * (3 / 6 / 210), 21 times in the 30 days replayed on 2026-12-09.
 */
const MEDICATION_PRODUCT =
  /\b(?:eye\s?drops?|drops|medications?|medicines?|meds|prescriptions?|prescribed|pharmacy|pharmacies|refills?|ointment|gotas|medicamentos?|receta)\b/;

/** The product a price question is about. Eyewear wins over a bare "multifocal glasses". */
export function priceProduct(text: string): PriceRoute['product'] {
  const t = fold(text);
  if (OPTICAL_PRODUCT.test(t) && !/\bmulti[- ]?focal\s+(?:lens|lenses|implant|iol)s?\b/.test(t)) return 'eyewear';
  if (SURGERY_PRODUCT.test(t) || namesAProcedure(text)) return 'surgery';
  if (MEDICATION_PRODUCT.test(t)) return 'medication';
  return 'unnamed';
}

export function priceRouteFor(text: string): PriceRoute {
  switch (priceProduct(text)) {
    case 'eyewear': {
      const other = otherReasonFor(1)!;
      return {
        departmentId: 1, departmentName: 'Optical Support',
        requestTypeId: other.requestTypeId, requestReasonId: other.requestReasonId, requestReason: other.requestReason,
        product: 'eyewear',
      };
    }
    case 'surgery':
      return {
        departmentId: 2, departmentName: 'Surgery Coordination',
        requestTypeId: 65, requestReasonId: 533, requestReason: 'Deposit / Balance Question',
        product: 'surgery',
      };
    case 'medication':
      return {
        departmentId: 3, departmentName: 'Clinical Technicians',
        requestTypeId: 6, requestReasonId: 210, requestReason: 'Prior Authorization',
        product: 'medication',
      };
    default:
      return {
        departmentId: 9, departmentName: 'HVA Hub',
        requestTypeId: 37, requestReasonId: 179, requestReason: 'Benefits Check',
        product: 'unnamed',
      };
  }
}

export type BillingCallKind = 'bill' | 'price';

/**
 * Which of the two calls this is. A price is a question about what something
 * WILL cost that names no bill ("how much will my multifocal lens cost"). A
 * bill named anywhere wins ("I was billed more than the estimate", "how much
 * is my balance"). Anything else — a caller who only says
 * "billing" or "I have a question about my account" — is a bill: the line it
 * rang is the evidence.
 */
export function billingCallKind(text: string): BillingCallKind {
  return isPriceQuestion(text) && !namesABill(text) ? 'price' : 'bill';
}

export interface BillingClassification {
  kind: BillingCallKind;
  departmentId: number;
  departmentName: string;
  requestTypeId: number;
  requestReasonId: number;
  requestReason: string;
  isCatchAll: boolean;
}

export function classifyBillingRequest(text: string): BillingClassification {
  if (billingCallKind(text) === 'price') {
    const r = priceRouteFor(text);
    return {
      kind: 'price', departmentId: r.departmentId, departmentName: r.departmentName,
      requestTypeId: r.requestTypeId, requestReasonId: r.requestReasonId, requestReason: r.requestReason,
      isCatchAll: false,
    };
  }
  const pair = billingPairFor(text);
  return {
    kind: 'bill', departmentId: BILLING_DEPARTMENT_ID, departmentName: 'Billing',
    ...pair,
    isCatchAll: pair.requestReasonId === 548,
  };
}

/**
 * A card number, said or typed: 13 to 19 digits with optional spaces or dashes.
 * The line never takes one (Wayne, 2026-12-09); if one reaches a tool argument
 * it is removed before anything is filed or logged.
 */
const CARD_NUMBER = /\b(?:\d[\s\u00a0\u2007\u202f\-\u2010-\u2015.]*){12,18}\d\b/g;
export function redactCardNumbers(text: string): { value: string; removed: boolean } {
  let removed = false;
  const value = text.replace(CARD_NUMBER, (m) => {
    const digits = m.replace(/\D/g, '');
    // A phone number (10 or 11 digits) is not in range; 13+ is.
    if (digits.length < 13) return m;
    removed = true;
    return '[card number not taken]';
  });
  return { value, removed };
}

/** What the caller believes about the charge. The ticket says it in staff words. */
export const CALLER_BELIEFS = ['already_paid', 'should_be_covered', 'does_not_recognize', 'other'] as const;
export type CallerBelief = (typeof CALLER_BELIEFS)[number];
export const CALLER_BELIEF_TEXT: Record<CallerBelief, string> = {
  already_paid: 'Caller says it was already paid',
  should_be_covered: 'Caller says insurance should cover it',
  does_not_recognize: 'Caller does not recognize the charge',
  other: 'Caller is asking about the charge',
};

/** Any money word keeps a call on Billing, however vague. */
const MONEY_WORDS =
  /\b(?:bills?|billing|billed|balance|charges?|charged|payments?|pay|paid|paying|owe|owed|owes|statements?|invoices?|claims?|eob|collections?|refunds?|insurance|co-?pays?|deductibles?|account|money|dollars?|cost|price|factura|cobro|pago|saldo|seguro)\b/;

/**
 * A Billing-line call that is not about money at all (an appointment, a
 * refill, glasses status): where the shared cross-queue router sends it, the
 * same place the other queue lines would. Null when it stays on Billing. Used
 * by the in-call tool and the teardown sweep alike.
 */
export function billingLineElsewhere(text: string): QueueRedirect | null {
  if (!text.trim()) return null;
  const c = classifyBillingRequest(text);
  if (c.kind !== 'bill' || !c.isCatchAll || namesABill(text) || MONEY_WORDS.test(fold(text))) return null;
  return detectCrossQueue(text, BILLING_DEPARTMENT_ID);
}
