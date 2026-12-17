import { formatModelRate } from "../../contracts/usage-display"
import { Input } from "@rawroute/ui/input"
import type { PricingRates } from "../../contracts/domain"
export const rateFields = [
  ["inputMicrosPerMillion", "Input"],
  ["outputMicrosPerMillion", "Output"],
  ["cacheReadMicrosPerMillion", "Cache read"],
  ["cacheCreationMicrosPerMillion", "Cache creation"]
] as const
export function RateInputs({
  rates,
  onChange,
  prefix,
  catalogRates,
  readOnly = false
}: {
  catalogRates?: Partial<PricingRates>
  rates: PricingRates
  onChange: (rates: PricingRates) => void
  prefix: string
  readOnly?: boolean
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {rateFields.map(([key, label]) => (
        <label key={key} className="grid gap-2 text-sm font-medium">
          <span>{label}</span>
          <div className="flex h-10 items-center rounded-md border bg-background">
            <span className="flex h-full items-center border-r px-3 text-muted-foreground">$</span>
            <Input
              variant="inline"
              className="h-full"
              aria-label={`${prefix} ${label}`}
              type="number"
              min="0"
              step="any"
              placeholder="Enter rate"
              disabled={readOnly}
              value={Number.isFinite(rates[key]) ? rates[key] / 1_000_000 : ""}
              onChange={(event) =>
                onChange({ ...rates, [key]: event.target.value === "" ? NaN : Math.round(Number(event.target.value) * 1_000_000) })
              }
            />
          </div>
          {catalogRates && (
            <span className="text-xs font-normal text-muted-foreground">
              Catalog: {catalogRates[key] == null ? "Not published" : formatModelRate(catalogRates[key]!)}
            </span>
          )}
        </label>
      ))}
    </div>
  )
}
