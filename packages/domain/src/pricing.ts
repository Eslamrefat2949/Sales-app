import { DomainError } from './errors.ts';
import { assertMoney, assertPercent, discountedExact, roundExact, type Money } from './money.ts';
import { allocateOffer, assertValidOffer, type Offer } from './offer.ts';

/** One physical piece in the cart. Two pieces of the same item and size are two units. */
export interface CartUnit {
  /** Position in the cart: 1, 2, 3... assigned when added and never reused. */
  readonly seq: number;
  /** Barcode exactly as in Odoo (e.g. "O178475-One Size"); used in the Odoo export. */
  readonly barcode: string;
  readonly itemCode: string;
  readonly size: string;
  /** Original price ("before"), shown for reference. */
  readonly listPrice: Money;
  /** Price on the system ("after"), Odoo's price_unit. Every discount is calculated from this price. */
  readonly salePrice: Money;
  /** False for items the admin excluded from discounts: sold at the sale price and kept out of offers. */
  readonly discountable: boolean;
}

export interface PricingSettings {
  /** Extra discount applied on the sale price of every unit that is not in an offer (currently 30). */
  readonly defaultDiscountPercent: number;
}

/**
 * Records that the seller activated an offer on the pieces in the cart at that moment.
 * Several offers can be active on one cart (e.g. 2+3 on five pieces and 1+1 on two more): each one
 * only uses pieces that no earlier offer has taken. Pieces added afterwards get the default discount
 * and never reshuffle an offer.
 */
export interface OfferApplication {
  /** Snapshot, so later edits to the offer definition never change a past invoice. */
  readonly offer: Offer;
  /** Highest seq in the cart when the offer was applied. */
  readonly appliedAtSeq: number;
  /** The discountable pieces that were free for this offer when it was applied. */
  readonly unitSeqs: readonly number[];
}

export type UnitTreatment = 'default_discount' | 'offer_paid' | 'offer_free' | 'no_discount';

export interface PricedUnit extends CartUnit {
  readonly treatment: UnitTreatment;
  /** The offer this piece is paid or free in, or null. */
  readonly offerId: string | null;
  /** Discount percent on the sale price: 30 (default), 0 (offer paid, no discount) or 100 (free). */
  readonly discountPercent: number;
  /** Discount on this piece, rounded to the piaster (for display and the Odoo discount amount column). */
  readonly discountAmount: Money;
  /** Price of this piece after discount, rounded to the piaster (for display). */
  readonly finalPrice: Money;
}

export interface CartTotals {
  readonly unitCount: number;
  readonly listTotal: Money;
  readonly saleTotal: Money;
  readonly defaultDiscountTotal: Money;
  readonly offerDiscountTotal: Money;
  /**
   * Amount the customer pays: saleTotal - defaultDiscountTotal - offerDiscountTotal.
   * Like Odoo, line discounts are summed exactly and the total is rounded once, so it can differ by a
   * piaster from the sum of the rounded piece prices (1,499.99 + 1,199.99 at 30% = 1,889.99).
   */
  readonly total: Money;
}

export interface PricedCart {
  /** Units in the order they were added. */
  readonly units: readonly PricedUnit[];
  readonly totals: CartTotals;
  readonly offers: readonly OfferApplication[];
}

export function assertValidUnits(units: readonly CartUnit[]): void {
  const seen = new Set<number>();
  for (const unit of units) {
    if (!Number.isSafeInteger(unit.seq) || unit.seq < 1 || seen.has(unit.seq)) {
      throw new DomainError('INVALID_UNIT', `unit seq must be a unique positive integer, got ${unit.seq}`);
    }
    seen.add(unit.seq);
    if (unit.itemCode.trim() === '' || unit.size.trim() === '' || unit.barcode.trim() === '') {
      throw new DomainError('INVALID_UNIT', `unit ${unit.seq} must have a barcode, an item code and a size`);
    }
    if (typeof unit.discountable !== 'boolean') {
      throw new DomainError('INVALID_UNIT', `unit ${unit.seq} must say whether it takes discounts`);
    }
    assertMoney(unit.listPrice, `listPrice of unit ${unit.seq}`);
    assertMoney(unit.salePrice, `salePrice of unit ${unit.seq}`);
  }
}

function assertValidSettings(settings: PricingSettings): void {
  assertPercent(settings.defaultDiscountPercent, 'defaultDiscountPercent');
}

const discountableOnly = (units: readonly CartUnit[]) => units.filter((unit) => unit.discountable);

export interface OfferTreatment {
  readonly treatment: 'offer_paid' | 'offer_free';
  readonly offerId: string;
}

/**
 * Works out which pieces are paid or free in each active offer, in the order the offers were applied.
 * An offer only uses its own pieces that an earlier offer has not taken; the cheapest leftovers of an
 * offer stay available to the offers after it.
 */
export function resolveOffers(
  units: readonly CartUnit[],
  offers: readonly OfferApplication[],
): ReadonlyMap<number, OfferTreatment> {
  const bySeq = new Map(units.map((unit) => [unit.seq, unit]));
  const taken = new Map<number, OfferTreatment>();
  const seenOffers = new Set<string>();
  for (const application of offers) {
    assertValidOffer(application.offer);
    if (seenOffers.has(application.offer.id)) {
      throw new DomainError('OFFER_INTEGRITY', `offer ${application.offer.code} is applied twice`);
    }
    seenOffers.add(application.offer.id);
    const pieces: CartUnit[] = [];
    for (const seq of application.unitSeqs) {
      const unit = bySeq.get(seq);
      if (!unit || !unit.discountable) {
        throw new DomainError('OFFER_INTEGRITY', `offer ${application.offer.code} lost piece ${seq}`);
      }
      if (!taken.has(seq)) pieces.push(unit);
    }
    const allocation = allocateOffer(pieces, application.offer);
    for (const unit of allocation.paid) taken.set(unit.seq, { treatment: 'offer_paid', offerId: application.offer.id });
    for (const unit of allocation.free) taken.set(unit.seq, { treatment: 'offer_free', offerId: application.offer.id });
  }
  return taken;
}

/**
 * Activates an offer on the discountable pieces in the cart that no other active offer has taken.
 * Throws if there are not enough of them for one complete group.
 */
export function createOfferApplication(
  units: readonly CartUnit[],
  active: readonly OfferApplication[],
  offer: Offer,
): OfferApplication {
  assertValidOffer(offer);
  assertValidUnits(units);
  const others = active.filter((application) => application.offer.id !== offer.id);
  const taken = resolveOffers(units, others);
  const free = discountableOnly(units).filter((unit) => !taken.has(unit.seq));
  if (free.length < offer.buyQty) {
    throw new DomainError(
      'OFFER_NOT_APPLICABLE',
      `offer ${offer.code} needs at least ${offer.buyQty} discountable units, cart has ${free.length} free`,
    );
  }
  return {
    offer: { ...offer },
    appliedAtSeq: Math.max(...units.map((unit) => unit.seq)),
    unitSeqs: free.map((unit) => unit.seq).sort((a, b) => a - b),
  };
}

interface ExactUnit {
  readonly unit: PricedUnit;
  /** Price after discount in 1/10,000 piaster, before rounding. */
  readonly exact: number;
}

function priceUnit(unit: CartUnit, inOffer: OfferTreatment | undefined, defaultDiscountPercent: number): ExactUnit {
  const treatment: UnitTreatment = !unit.discountable ? 'no_discount' : (inOffer?.treatment ?? 'default_discount');
  const discountPercent =
    treatment === 'default_discount' ? defaultDiscountPercent : treatment === 'offer_free' ? 100 : 0;
  const exact = discountedExact(unit.salePrice, discountPercent);
  const finalPrice = roundExact(exact);
  return {
    unit: {
      ...unit,
      treatment,
      offerId: inOffer?.offerId ?? null,
      discountPercent,
      finalPrice,
      discountAmount: unit.salePrice - finalPrice,
    },
    exact,
  };
}

function computeTotals(priced: readonly ExactUnit[]): CartTotals {
  let listTotal = 0;
  let saleTotal = 0;
  let offerDiscountTotal = 0;
  let exactTotal = 0;
  for (const { unit, exact } of priced) {
    listTotal += unit.listPrice;
    saleTotal += unit.salePrice;
    exactTotal += exact;
    if (unit.treatment === 'offer_free') offerDiscountTotal += unit.salePrice;
  }
  const total = roundExact(exactTotal);
  return {
    unitCount: priced.length,
    listTotal,
    saleTotal,
    defaultDiscountTotal: saleTotal - offerDiscountTotal - total,
    offerDiscountTotal,
    total,
  };
}

/**
 * Prices a cart. Pure and deterministic: the device uses it for instant display and the server
 * re-runs it on every synced invoice to verify the totals.
 */
export function priceCart(
  units: readonly CartUnit[],
  settings: PricingSettings,
  offers: readonly OfferApplication[],
): PricedCart {
  assertValidSettings(settings);
  assertValidUnits(units);
  const inOffers = resolveOffers(units, offers);
  const priced = [...units]
    .sort((a, b) => a.seq - b.seq)
    .map((unit) => priceUnit(unit, inOffers.get(unit.seq), settings.defaultDiscountPercent));
  return { units: priced.map(({ unit }) => unit), totals: computeTotals(priced), offers };
}

export type OfferPreview =
  | { readonly applicable: false; readonly minUnits: number }
  | {
      readonly applicable: true;
      readonly withOffer: Money;
      readonly withoutOffer: Money;
      /** Positive: the offer saves the customer money. Negative: the default discount is cheaper. */
      readonly customerSaving: number;
    };

/**
 * Shows the seller both totals before activating an offer, because with "pay at sale price"
 * the offer can cost the customer more than the default discount (e.g. 1000, 900, 150, 150).
 * "Without" keeps the other active offers; "with" adds this one (or applies it again to every piece).
 */
export function previewOffer(
  units: readonly CartUnit[],
  settings: PricingSettings,
  active: readonly OfferApplication[],
  offer: Offer,
): OfferPreview {
  assertValidOffer(offer);
  const others = active.filter((application) => application.offer.id !== offer.id);
  const taken = resolveOffers(units, others);
  const free = discountableOnly(units).filter((unit) => !taken.has(unit.seq)).length;
  if (free < offer.buyQty) return { applicable: false, minUnits: offer.buyQty };
  const withoutOffer = priceCart(units, settings, others).totals.total;
  const withOffer = priceCart(units, settings, [...others, createOfferApplication(units, others, offer)]).totals.total;
  return { applicable: true, withOffer, withoutOffer, customerSaving: withoutOffer - withOffer };
}
