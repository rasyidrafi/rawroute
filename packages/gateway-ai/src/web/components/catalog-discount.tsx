import { useEffect, useState } from "react"
import { Badge } from "@rawroute/ui/badge"
import type { CatalogPromotion } from "../../contracts/domain"

export function CatalogDiscount({ promotion }: { promotion: CatalogPromotion }) {
  const end = Date.parse(promotion.endsAt)
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (end <= now) return
    const timer = setTimeout(() => setNow(Date.now()), Math.min(end - Date.now(), 2_147_483_647))
    return () => clearTimeout(timer)
  }, [end, now])
  const { input, output, cache_read } = promotion.discounts
  const rates = [input, output, cache_read].filter((rate): rate is number => !!rate)
  if (now >= end || !rates.length) return null
  const percent = (rate: number) => rate < 0.01 ? "<0.01%" : `${Number(rate.toFixed(2))}%`
  const label = input && output && rates.every(rate => rate === input) ? `${percent(input)} off` : `Up to ${percent(Math.max(...rates))} off`
  const details = [input && `Input ${percent(input)}`, output && `Output ${percent(output)}`, cache_read && `Cache read ${percent(cache_read)}`,
    `Ends ${new Date(end).toLocaleString()}`].filter(Boolean).join(" · ")
  return <Badge variant="outline" className="ml-2 whitespace-nowrap border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300" title={details} aria-label={`${label}. ${details}`}>{label}</Badge>
}
