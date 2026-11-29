import { describe, expect, it } from 'vitest';
import { addUnit, applyOffer, createCart, offerOfUnit, removeOffer, removeUnit, type CartState } from '../src/cart.ts';
import { DomainError } from '../src/errors.ts';
import { fromPounds, toPounds } from '../src/money.ts';
import type { Offer } from '../src/offer.ts';
import { createOfferApplication, previewOffer, priceCart } from '../src/pricing.ts';

// The stores' real setup: no regular discount, two offers running; one offer per invoice.
const SETTINGS = { defaultDiscountPercent: 0 };
const ONE_PLUS_ONE: Offer = { id: 'offer-1p1', code: 'P1F1', name: '1+1', buyQty: 2, payQty: 1 };
const TWO_PLUS_THREE: Offer = { id: 'offer-2p3', code: 'P2F3', name: '2+3', buyQty: 5, payQty: 2 };

function cartWith(...salePrices: number[]): CartState {
  return salePrices.reduce(
    (state, price, index) =>
      addUnit(state, {
        barcode: `A${index + 1}-M`,
        itemCode: `A${index + 1}`,
        size: 'M',
        listPrice: fromPounds(price),
        salePrice: fromPounds(price),
        discountable: true,
      }),
    createCart(),
  );
}

const priced = (cart: CartState) => priceCart(cart.units, SETTINGS, cart.offers);
const total = (cart: CartState) => toPounds(priced(cart).totals.total);
const treatments = (cart: CartState) => priced(cart).units.map((unit) => unit.treatment);

describe('one offer per invoice', () => {
  it('2+3 on 10 pieces: the 4 most expensive are paid and the other 6 are free', () => {
    const cart = applyOffer(cartWith(1000, 900, 800, 700, 600, 500, 400, 300, 200, 100), TWO_PLUS_THREE);
    expect(total(cart)).toBe(1000 + 900 + 800 + 700);
    expect(treatments(cart)).toEqual([
      'offer_paid',
      'offer_paid',
      'offer_paid',
      'offer_paid',
      'offer_free',
      'offer_free',
      'offer_free',
      'offer_free',
      'offer_free',
      'offer_free',
    ]);
  });

  it('2+3 on 12 pieces: two complete groups, the 2 cheapest stay at the regular price', () => {
    const cart = applyOffer(cartWith(1200, 1100, 1000, 900, 800, 700, 600, 500, 400, 300, 200, 100), TWO_PLUS_THREE);
    expect(total(cart)).toBe(1200 + 1100 + 1000 + 900 + 200 + 100);
  });

  it('1+1 on 7 pieces: the most expensive half is paid, the cheaper half is free', () => {
    const cart = applyOffer(cartWith(1000, 900, 800, 700, 600, 500, 400), ONE_PLUS_ONE);
    expect(total(cart)).toBe(1000 + 900 + 800 + 400);
  });

  it('choosing another offer replaces the current one', () => {
    let cart = applyOffer(cartWith(1000, 900, 800, 700, 600, 500, 400), TWO_PLUS_THREE);
    expect(total(cart)).toBe(1000 + 900 + 500 + 400);
    cart = applyOffer(cart, ONE_PLUS_ONE);
    expect(cart.offers.map((application) => application.offer.id)).toEqual(['offer-1p1']);
    expect(total(cart)).toBe(1000 + 900 + 800 + 400);
  });

  it('each offer preview is against the cart with no offer', () => {
    const cart = applyOffer(cartWith(1000, 900, 800, 700, 600, 500, 400), TWO_PLUS_THREE);
    expect(previewOffer(cart.units, SETTINGS, [], ONE_PLUS_ONE)).toEqual({
      applicable: true,
      withoutOffer: fromPounds(4900),
      withOffer: fromPounds(3100),
      customerSaving: fromPounds(1800),
    });
    expect(previewOffer(cartWith(100, 90, 80).units, SETTINGS, [], TWO_PLUS_THREE)).toEqual({
      applicable: false,
      minUnits: 5,
    });
  });

  it('removing a paid or free piece cancels the offer; a piece outside it changes nothing', () => {
    let cart = applyOffer(cartWith(1000, 900, 800, 700, 600, 500, 400), TWO_PLUS_THREE);
    expect(offerOfUnit(cart, 7)).toBeNull();
    cart = removeUnit(cart, 7);
    expect(cart.offers).toHaveLength(1);
    expect(offerOfUnit(cart, 3)?.offer.id).toBe('offer-2p3');
    cart = removeUnit(cart, 3);
    expect(cart.offers).toHaveLength(0);
    expect(total(cart)).toBe(1000 + 900 + 700 + 600 + 500);
  });

  it('applying the offer again takes the pieces added after it', () => {
    let cart = applyOffer(cartWith(1000, 900, 800, 700, 600), TWO_PLUS_THREE);
    cart = addUnit(cart, {
      barcode: 'B1-M',
      itemCode: 'B1',
      size: 'M',
      listPrice: 50000,
      salePrice: 50000,
      discountable: true,
    });
    expect(total(cart)).toBe(1000 + 900 + 500);
    cart = removeOffer(cart, TWO_PLUS_THREE.id);
    expect(cart.offers).toHaveLength(0);
    cart = applyOffer(cart, TWO_PLUS_THREE);
    expect(total(cart)).toBe(1000 + 900 + 500);
  });

  it('keeps no-discount items out of the offer', () => {
    let cart = cartWith(1000, 900);
    cart = addUnit(cart, {
      barcode: 'X1-M',
      itemCode: 'X1',
      size: 'M',
      listPrice: 50000,
      salePrice: 50000,
      discountable: false,
    });
    cart = applyOffer(cart, ONE_PLUS_ONE);
    expect(total(cart)).toBe(1000 + 500);
    expect(() => createOfferApplication(cartWith(1000).units, [], ONE_PLUS_ONE)).toThrow(DomainError);
  });
});

describe('pricing engine with a list of offers', () => {
  // Invoices are stored with a list of offers; the engine prices them in order, each on pieces
  // the earlier ones did not take (kept for invoices made while several offers were allowed).
  it('prices 2+3 then 1+1 on different pieces', () => {
    const cart = cartWith(1000, 900, 800, 700, 600, 500, 400);
    const first = createOfferApplication(cart.units, [], TWO_PLUS_THREE);
    const second = createOfferApplication(cart.units, [first], ONE_PLUS_ONE);
    expect(toPounds(priceCart(cart.units, SETTINGS, [first, second]).totals.total)).toBe(1000 + 900 + 500);
  });

  it('refuses the same offer twice', () => {
    const cart = applyOffer(cartWith(1000, 900, 800, 700), ONE_PLUS_ONE);
    expect(() => priceCart(cart.units, SETTINGS, [...cart.offers, ...cart.offers])).toThrow(DomainError);
  });
});
