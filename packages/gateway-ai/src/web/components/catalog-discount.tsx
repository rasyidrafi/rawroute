import { useEffect, useState } from "react"
import { Badge } from "@rawroute/ui/badge"
import type { CatalogOffer, CatalogPromotion, SubscriberPerk } from "../../contracts/domain"

const compactNumber = new Intl.NumberFormat("en-US", { notation: "compact" })

export function SubscriberAllowance({ perk }: { perk: SubscriberPerk }) {
  const end = Date.parse(perk.endsAt)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!Number.isFinite(end) || end <= now) return
    const timer = setTimeout(() => setNow(Date.now()), Math.min(end - now, 2_147_483_647))
    return () => clearTimeout(timer)
  }, [end, now])
  if (!(now < end)) return null
  const amount = compactNumber.format(perk.dailyTokens)
  const date = new Date(end).toLocaleDateString("en-US", { timeZone: "Asia/Jakarta", month: "short", day: "numeric", year: "numeric" })
  const details = `Subscribers share ${amount} free input and output tokens per workspace daily. Resets at 07:00 WIB. Ends ${date} at 07:00 WIB. Standard billing applies after the allowance.`
  return <Badge variant="success" className="ml-2" title={details} aria-label={details}>Subscribers · {amount} free tokens/day</Badge>
}

export function CatalogDiscount({ promotion, offer }: { promotion?: CatalogPromotion; offer?: CatalogOffer }) {
  const end = Date.parse(promotion?.endsAt ?? offer?.endsAt ?? offer?.staleAt ?? "")
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!Number.isFinite(end) || end <= now) return
    const timer = setTimeout(() => setNow(Date.now()), Math.min(end - Date.now(), 2_147_483_647))
    return () => clearTimeout(timer)
  }, [end, now])
  if (now >= end) return null
  if (promotion) return <PromotionBadge discounts={promotion.discounts} end={end} />
  return offer ? <OfferBadge offer={offer} end={end} /> : null
}

function OfferBadge({ offer, end }: { offer: CatalogOffer; end: number }) {
  if (offer.kind === "discount" && offer.discounts && Object.keys(offer.discounts).length)
    return <PromotionBadge discounts={offer.discounts} />
  const label = offer.kind === "free" ? "Free offer" : offer.percent ? `${offer.percent}% off` : "Discounted"
  return <Badge variant="success" className="ml-2" title={offer.endsAt ? `Ends ${new Date(end).toLocaleString()}` : undefined}>{label}</Badge>
}

function PromotionBadge({ discounts, end }: { discounts: CatalogPromotion["discounts"]; end?: number }) {
  const { input, output, cache_read, cache_write } = discounts
  const rates = [input, output, cache_read, cache_write].filter((rate): rate is number => !!rate)
  if (!rates.length) return null
  const percent = (rate: number) => rate < 0.01 ? "<0.01%" : `${Number(rate.toFixed(2))}%`
  const label = input && output && rates.every(rate => rate === input) ? `${percent(input)} off` : `Up to ${percent(Math.max(...rates))} off`
  const details = [input && `Input ${percent(input)}`, output && `Output ${percent(output)}`, cache_read && `Cache read ${percent(cache_read)}`,
    cache_write && `Cache write ${percent(cache_write)}`, end && `Ends ${new Date(end).toLocaleString()}`].filter(Boolean).join(" · ")
  return <Badge variant="success" className="ml-2" title={details} aria-label={`${label}. ${details}`}>{label}</Badge>
}
