import { describe, expect, it } from 'vitest';
import { addUnit, applyOffer, createCart, offerOfUnit, removeOffer, removeUnit, type CartState } from '../src/cart.ts';
import { DomainError } from '../src/errors.ts';
import { fromPounds, toPounds } from '../src/money.ts';
import type { Offer } from '../src/offer.ts';
import { createOfferApplication, previewOffer, priceCart } from '../src/pricing.ts';

// The stores' real setup: no regular discount, two offers running together.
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
const treatments = (cart: CartState) => priced(cart).units.map((unit) => `${unit.treatment}:${unit.offerId ?? '-'}`);

describe('several offers at the same time', () => {
  it('1+1 alone: the most expensive half is paid, the cheaper half is free', () => {
    const cart = applyOffer(cartWith(1000, 900, 800, 700, 600, 500, 400), ONE_PLUS_ONE);
    // 3 complete pairs: 1000, 900, 800 paid; 700, 600, 500 free; 400 outside at full price.
    expect(total(cart)).toBe(1000 + 900 + 800 + 400);
  });

  it('2+3 on five pieces, then 1+1 on the two left over', () => {
    let cart = applyOffer(cartWith(1000, 900, 800, 700, 600, 500, 400), TWO_PLUS_THREE);
    expect(total(cart)).toBe(1000 + 900 + 500 + 400);
    cart = applyOffer(cart, ONE_PLUS_ONE);
    expect(total(cart)).toBe(1000 + 900 + 500);
    expect(treatments(cart)).toEqual([
      'offer_paid:offer-2p3',
      'offer_paid:offer-2p3',
      'offer_free:offer-2p3',
      'offer_free:offer-2p3',
      'offer_free:offer-2p3',
      'offer_paid:offer-1p1',
      'offer_free:offer-1p1',
    ]);
  });

  it('a second offer only uses pieces no other offer has taken', () => {
    const cart = applyOffer(cartWith(1000, 900, 800, 700, 600, 500), TWO_PLUS_THREE);
    expect(() => applyOffer(cart, ONE_PLUS_ONE)).toThrow(DomainError);
    expect(previewOffer(cart.units, SETTINGS, cart.offers, ONE_PLUS_ONE)).toEqual({ applicable: false, minUnits: 2 });
  });

  it('the preview of a second offer starts from the total with the first one', () => {
    const cart = applyOffer(cartWith(1000, 900, 800, 700, 600, 500, 400), TWO_PLUS_THREE);
    expect(previewOffer(cart.units, SETTINGS, cart.offers, ONE_PLUS_ONE)).toEqual({
      applicable: true,
      withoutOffer: fromPounds(2800),
      withOffer: fromPounds(2400),
      customerSaving: fromPounds(400),
    });
  });

  it('removing a piece cancels only the offer it belongs to', () => {
    let cart = applyOffer(applyOffer(cartWith(1000, 900, 800, 700, 600, 500, 400), TWO_PLUS_THREE), ONE_PLUS_ONE);
    expect(offerOfUnit(cart, 7)?.offer.id).toBe('offer-1p1');
    expect(offerOfUnit(cart, 3)?.offer.id).toBe('offer-2p3');
    cart = removeUnit(cart, 7);
    expect(cart.offers.map((application) => application.offer.id)).toEqual(['offer-2p3']);
    expect(total(cart)).toBe(1000 + 900 + 500);
  });

  it('removing a piece outside every offer cancels nothing', () => {
    let cart = applyOffer(cartWith(1000, 900, 800, 700, 600, 500, 400), TWO_PLUS_THREE);
    expect(offerOfUnit(cart, 7)).toBeNull();
    cart = removeUnit(cart, 7);
    expect(cart.offers).toHaveLength(1);
    expect(total(cart)).toBe(1000 + 900 + 500);
  });

  it('cancelling the first offer keeps the second one on its own pieces', () => {
    let cart = applyOffer(applyOffer(cartWith(1000, 900, 800, 700, 600, 500, 400), TWO_PLUS_THREE), ONE_PLUS_ONE);
    cart = removeOffer(cart, TWO_PLUS_THREE.id);
    expect(cart.offers.map((application) => application.offer.id)).toEqual(['offer-1p1']);
    expect(total(cart)).toBe(1000 + 900 + 800 + 700 + 600 + 500);
  });

  it('applying an active offer again takes the new pieces too, without touching the other offer', () => {
    let cart = applyOffer(applyOffer(cartWith(1000, 900, 800, 700, 600, 500, 400), TWO_PLUS_THREE), ONE_PLUS_ONE);
    cart = addUnit(cart, {
      barcode: 'B1-M',
      itemCode: 'B1',
      size: 'M',
      listPrice: 30000,
      salePrice: 30000,
      discountable: true,
    });
    cart = addUnit(cart, {
      barcode: 'B2-M',
      itemCode: 'B2',
      size: 'M',
      listPrice: 20000,
      salePrice: 20000,
      discountable: true,
    });
    expect(total(cart)).toBe(1000 + 900 + 500 + 300 + 200);
    cart = applyOffer(cart, ONE_PLUS_ONE);
    // 1+1 now has 500, 400, 300, 200: 500 and 400 paid, 300 and 200 free.
    expect(total(cart)).toBe(1000 + 900 + 500 + 400);
    expect(cart.offers.map((application) => application.offer.id)).toEqual(['offer-2p3', 'offer-1p1']);
  });

  it('keeps no-discount items out of every offer', () => {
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

  it('refuses the same offer twice in one invoice', () => {
    const cart = applyOffer(cartWith(1000, 900, 800, 700), ONE_PLUS_ONE);
    const twice = [...cart.offers, ...cart.offers];
    expect(() => priceCart(cart.units, SETTINGS, twice)).toThrow(DomainError);
  });
});
