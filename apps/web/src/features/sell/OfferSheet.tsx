import { previewOffer, priceCart, type CartState, type PricingSettings } from '@ravin-sales/domain';
import { Icon } from '../../components/Icon.tsx';
import { Price } from '../../components/Price.tsx';
import { Sheet } from '../../components/Sheet.tsx';
import type { ConfigOffer } from '../../data/appData.ts';
import { useI18n } from '../../i18n/I18nProvider.tsx';
import { formatMoney } from '../../lib/format.ts';

interface OffersSheetProps {
  readonly cart: CartState;
  readonly offers: readonly ConfigOffer[];
  readonly pricing: PricingSettings;
  readonly onApply: (offer: ConfigOffer) => void;
  readonly onRemove: (offerId: string) => void;
  readonly onClose: () => void;
}

export const freeQty = (offer: { readonly buyQty: number; readonly payQty: number }) => offer.buyQty - offer.payQty;

/**
 * Every offer running today, each with what the customer would pay with it, so the seller chooses
 * with the customer. One offer per invoice: choosing another one replaces the current offer.
 */
export function OffersSheet({ cart, offers, pricing, onApply, onRemove, onClose }: OffersSheetProps) {
  const { t } = useI18n();
  const money = (amount: number) => `${formatMoney(amount)} ${t.currency}`;
  const withoutOffers = priceCart(cart.units, pricing, []).totals.total;
  const previews = new Map(offers.map((offer) => [offer.id, previewOffer(cart.units, pricing, [], offer)]));
  const best = [...previews.entries()]
    .flatMap(([id, preview]) =>
      preview.applicable && preview.customerSaving > 0 ? [{ id, total: preview.withOffer }] : [],
    )
    .sort((a, b) => a.total - b.total)[0]?.id;
  const current = cart.offers[0] ?? null;

  return (
    <Sheet
      title={t.offers}
      subtitle={
        <span>
          {t.offersWithout} <Price amount={withoutOffers} className="font-semibold text-fg" />
        </span>
      }
      closeLabel={t.done}
      onClose={onClose}
    >
      <ul className="flex flex-col gap-2.5 pb-2">
        {offers.map((offer) => {
          const applied = current?.offer.id === offer.id ? current : null;
          const preview = previews.get(offer.id)!;
          const newerPieces =
            applied !== null && cart.units.some((unit) => unit.discountable && unit.seq > applied.appliedAtSeq);
          return (
            <li
              key={offer.id}
              className={`animate-rise flex flex-col gap-3 rounded-2xl p-4 ${
                applied ? 'bg-paid-bg ring-2 ring-paid' : 'bg-surface-2'
              }`}
            >
              <div className="flex items-start justify-between gap-3">
                <div>
                  <div className="font-display text-xl font-semibold">{t.offerTitle(offer.payQty, freeQty(offer))}</div>
                  <div className="text-sm text-muted">{t.offerExplain(offer.payQty, freeQty(offer))}</div>
                </div>
                {applied ? (
                  <span className="flex items-center gap-1 rounded-full bg-paid px-2.5 py-1 text-xs font-semibold text-white">
                    <Icon name="check" className="h-3.5 w-3.5" />
                    {t.offerApplied}
                  </span>
                ) : best === offer.id ? (
                  <span className="rounded-full bg-free px-2.5 py-1 text-xs font-semibold text-white">
                    {t.offerBest}
                  </span>
                ) : null}
              </div>

              {preview.applicable ? (
                <div className="flex items-baseline justify-between gap-3">
                  <span className="text-sm text-muted">{t.offerWith}</span>
                  <span className="text-end">
                    <span className="font-display text-2xl font-semibold">
                      <Price amount={preview.withOffer} />
                    </span>
                    <span
                      className={`block text-sm font-semibold ${preview.customerSaving >= 0 ? 'text-free' : 'text-promo'}`}
                    >
                      {preview.customerSaving >= 0
                        ? t.offerSavesShort(money(preview.customerSaving))
                        : t.offerCostsMoreShort(money(-preview.customerSaving))}
                    </span>
                  </span>
                </div>
              ) : null}
              {!applied && !preview.applicable ? (
                <p className="text-sm text-muted">{t.offerNeedsFree(preview.minUnits)}</p>
              ) : null}

              <div className="flex gap-2">
                {!applied && preview.applicable ? (
                  <button
                    type="button"
                    onClick={() => onApply(offer)}
                    className="press h-12 flex-1 rounded-xl bg-primary font-semibold text-primary-fg shadow-card"
                  >
                    {current ? t.switchOffer : t.applyOffer}
                  </button>
                ) : null}
                {applied && newerPieces && preview.applicable ? (
                  <button
                    type="button"
                    onClick={() => onApply(offer)}
                    className="press h-12 flex-1 rounded-xl bg-primary px-3 text-sm font-semibold text-primary-fg"
                  >
                    {t.reapplyOffer}
                  </button>
                ) : null}
                {applied ? (
                  <button
                    type="button"
                    onClick={() => onRemove(offer.id)}
                    className="press h-12 flex-1 rounded-xl bg-surface font-semibold"
                  >
                    {t.removeOffer}
                  </button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      <p className="pb-2 text-sm text-muted">{t.offersHint}</p>
    </Sheet>
  );
}
