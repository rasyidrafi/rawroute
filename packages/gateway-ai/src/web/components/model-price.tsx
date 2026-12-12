import { useEffect, useState } from "react"
import type { ModelPriceSummary } from "../../contracts/model-editor"
import { formatModelRate } from "../../contracts/usage-display"

/**
 * USD input/output rates per 1M tokens. During a promotion the list price is
 * struck through above the discounted price; unpriced models show a muted label.
 */
export function ModelPrice({ price }: { price: ModelPriceSummary | undefined }) {
  const endsAt = price?.promotionEndsAt ? Date.parse(price.promotionEndsAt) : Number.NaN
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!Number.isFinite(endsAt) || endsAt <= now) return
    const timer = setTimeout(() => setNow(Date.now()), Math.min(endsAt - Date.now(), 2_147_483_647))
    return () => clearTimeout(timer)
  }, [endsAt, now])
  if (!price) return <span className="text-muted-foreground">Not priced</span>
  const hasList = price.listInputMicrosPerMillion !== undefined && price.listOutputMicrosPerMillion !== undefined
    && Number.isFinite(endsAt)
  const rates = `${formatModelRate(price.inputMicrosPerMillion)} / ${formatModelRate(price.outputMicrosPerMillion)}`
  if (!hasList) return <span className="tabular-nums">{rates}</span>
  const list = `${formatModelRate(price.listInputMicrosPerMillion!)} / ${formatModelRate(price.listOutputMicrosPerMillion!)}`
  if (now >= endsAt) return <span className="tabular-nums">{list}</span>
  return <span className="grid gap-0.5 tabular-nums">
    <span className="text-xs text-muted-foreground line-through">{list}</span>
    <span className="font-medium">{rates}</span>
  </span>
}
