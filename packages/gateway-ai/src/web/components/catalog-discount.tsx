import { useEffect, useState } from "react"
import { Badge } from "@rawroute/ui/badge"
import type { CatalogOffer, CatalogPromotion } from "../../contracts/domain"

export function CatalogDiscount({ promotion, offer }: { promotion?: CatalogPromotion; offer?: CatalogOffer }) {
  const end = Date.parse(promotion?.endsAt ?? offer?.endsAt ?? offer?.staleAt ?? "")
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!Number.isFinite(end) || end <= now) return
    const timer = setTimeout(() => setNow(Date.now()), Math.min(end - Date.now(), 2_147_483_647))
    return () => clearTimeout(timer)
  }, [end, now])
  if (!promotion) {
    if (!offer || now >= end) return null
    const label = offer.kind === "free" ? "Free offer" : "Discounted"
    return <Badge variant="success" className="ml-2" title={offer.endsAt ? `Ends ${new Date(end).toLocaleString()}` : undefined}>{label}</Badge>
  }
  if (now >= end) return null
  return <PromotionBadge promotion={promotion} end={end} />
}

function PromotionBadge({ promotion, end }: { promotion: CatalogPromotion; end: number }) {
  const { input, output, cache_read, cache_write } = promotion.discounts
  const rates = [input, output, cache_read, cache_write].filter((rate): rate is number => !!rate)
  if (!rates.length) return null
  const percent = (rate: number) => rate < 0.01 ? "<0.01%" : `${Number(rate.toFixed(2))}%`
  const label = input && output && rates.every(rate => rate === input) ? `${percent(input)} off` : `Up to ${percent(Math.max(...rates))} off`
  const details = [input && `Input ${percent(input)}`, output && `Output ${percent(output)}`, cache_read && `Cache read ${percent(cache_read)}`,
    cache_write && `Cache write ${percent(cache_write)}`, `Ends ${new Date(end).toLocaleString()}`].filter(Boolean).join(" · ")
  return <Badge variant="success" className="ml-2" title={details} aria-label={`${label}. ${details}`}>{label}</Badge>
}
