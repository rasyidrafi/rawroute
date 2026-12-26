import { useEffect, useState } from "react"
import type { CatalogOffer } from "../../contracts/domain"
import type { ModelPriceSummary } from "../../contracts/model-editor"
import { formatModelRate } from "../../contracts/usage-display"

/**
 * USD input/output rates per 1M tokens. During a promotion the list price is
 * struck through above the discounted price; unpriced models show a muted label.
 */
export function ModelPrice({ price, offer }: { price: ModelPriceSummary | undefined; offer?: CatalogOffer }) {
  if (!price) return <span className="text-muted-foreground">Not priced</span>
  const deadline = price.promotionEndsAt ?? offer?.staleAt
  const endsAt = deadline ? Date.parse(deadline) : Number.NaN
  const rates = `${formatModelRate(price.inputMicrosPerMillion)} / ${formatModelRate(price.outputMicrosPerMillion)}`
  if (!Number.isFinite(endsAt)) return <span className="tabular-nums">{rates}</span>
  return <TimedPrice price={price} offer={offer} rates={rates} endsAt={endsAt} />
}

function TimedPrice({ price, offer, rates, endsAt }: { price: ModelPriceSummary; offer?: CatalogOffer; rates: string; endsAt: number }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (endsAt <= now) return
    const timer = setTimeout(() => setNow(Date.now()), Math.min(endsAt - Date.now(), 2_147_483_647))
    return () => clearTimeout(timer)
  }, [endsAt, now])
  const snapshot = offer?.kind === "discount" && !price.promotionEndsAt && now < endsAt ? offer.list : undefined
  const input = price.listInputMicrosPerMillion ?? snapshot?.inputMicrosPerMillion
  const output = price.listOutputMicrosPerMillion ?? snapshot?.outputMicrosPerMillion
  if (input === undefined || output === undefined) return <span className="tabular-nums">{rates}</span>
  const list = `${formatModelRate(input)} / ${formatModelRate(output)}`
  if (now >= endsAt) return <span className="tabular-nums">{list}</span>
  return <span className="grid gap-0.5 tabular-nums">
    <span className="text-xs text-muted-foreground line-through">{list}</span>
    <span className="font-medium">{rates}</span>
  </span>
}
