import { DomainError } from './errors.ts';
import type { Offer } from './offer.ts';
import {
  assertValidUnits,
  createOfferApplication,
  resolveOffers,
  type CartUnit,
  type OfferApplication,
} from './pricing.ts';

/** Immutable cart state. Every operation returns a new state, which makes it easy to persist offline. */
export interface CartState {
  readonly units: readonly CartUnit[];
  /** Next seq to assign. Only ever increases, so a removed seq is never reused. */
  readonly nextSeq: number;
  /**
   * The offer on this sale. Business rule: one offer per invoice, so this holds at most one
   * (it is a list so invoices and the pricing engine stay ready for more).
   */
  readonly offers: readonly OfferApplication[];
}

export type NewCartUnit = Omit<CartUnit, 'seq'>;

export function createCart(): CartState {
  return { units: [], nextSeq: 1, offers: [] };
}

export function addUnit(cart: CartState, input: NewCartUnit): CartState {
  const unit: CartUnit = { ...input, seq: cart.nextSeq };
  assertValidUnits([unit]);
  return { ...cart, units: [...cart.units, unit], nextSeq: cart.nextSeq + 1 };
}

/** The offer a piece is paid or free in, or null. */
export function offerOfUnit(cart: CartState, seq: number): OfferApplication | null {
  const offerId = resolveOffers(cart.units, cart.offers).get(seq)?.offerId;
  return cart.offers.find((application) => application.offer.id === offerId) ?? null;
}

/**
 * Removes one unit. If the unit is paid or free in an offer, that offer is cancelled (the other
 * offers stay) and its pieces return to the default discount until the seller applies it again.
 * This stops anyone removing a paid piece while keeping the free ones. A piece left outside an
 * offer's complete groups is always among its cheapest, so removing it never changes that offer.
 */
export function removeUnit(cart: CartState, seq: number): CartState {
  if (!cart.units.some((unit) => unit.seq === seq)) {
    throw new DomainError('UNIT_NOT_FOUND', `no unit with seq ${seq} in the cart`);
  }
  const cancelled = offerOfUnit(cart, seq)?.offer.id ?? null;
  return {
    ...cart,
    units: cart.units.filter((unit) => unit.seq !== seq),
    offers: cart.offers
      .filter((application) => application.offer.id !== cancelled)
      .map((application) => ({ ...application, unitSeqs: application.unitSeqs.filter((other) => other !== seq) })),
  };
}

/**
 * Applies an offer to every discountable piece in the cart. One offer per invoice: choosing another
 * offer replaces the current one, and applying the current offer again takes the new pieces too.
 */
export function applyOffer(cart: CartState, offer: Offer): CartState {
  return { ...cart, offers: [createOfferApplication(cart.units, [], offer)] };
}

export function removeOffer(cart: CartState, offerId: string): CartState {
  return { ...cart, offers: cart.offers.filter((application) => application.offer.id !== offerId) };
}
