import { expect, test } from "bun:test"
import { renderToStaticMarkup } from "react-dom/server"
import { RadarCard } from "../../src/web/components/codex-reset-radar"

test("radar displays readable confidence labels for each forecast", () => {
  for (const [confidence, label] of [["high", "High confidence"], ["medium", "Medium confidence"], ["low", "Low confidence"], ["unexpected_value", "Confidence unknown"]]) {
    const markup = renderToStaticMarkup(<RadarCard loading={false} data={{ stale: false, global: { confidence }, combined: { confidence } }} />)
    expect(markup.split(label)).toHaveLength(3)
    expect(markup).not.toContain("unexpected_value")
  }
})

test("radar links to Codex Reset in both loading and loaded states", () => {
  for (const loading of [true, false]) {
    const markup = renderToStaticMarkup(<RadarCard loading={loading} />)
    expect(markup).toContain('href="https://codex-reset.com/"')
    expect(markup).toContain(">Codex Reset<svg")
  }
})
