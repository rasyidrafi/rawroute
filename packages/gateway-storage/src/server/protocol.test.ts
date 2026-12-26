import { expect, test } from "bun:test"
import { xmlEscape } from "./protocol"

test("storage listing fields preserve plain values and escape each XML delimiter", () => {
  expect(xmlEscape("photos/雪.jpg")).toBe("photos/雪.jpg")
  expect(xmlEscape(0)).toBe("0")
  expect(xmlEscape(false)).toBe("false")
  expect(xmlEscape(undefined)).toBe("")
  for (const [char, entity] of Object.entries({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" })) {
    expect(xmlEscape(`雪${char}key${char}`)).toBe(`雪${entity}key${entity}`)
  }
  expect(xmlEscape("</Key>&amp;")).toBe("&lt;/Key&gt;&amp;amp;")
})
