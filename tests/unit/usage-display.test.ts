import { expect, test } from "bun:test"
import { formatCost, formatModelRate, formatDuration, formatRequestCount, formatTokenCount } from "../../packages/gateway-ai/src/contracts/usage-display"

test.each([
  [0, "0"], [-0, "0"], [508, "508"], [999, "999"], [1000, "1k"], [1200, "1.2k"],
  [999_949, "999.9k"], [999_950, "1M"], [1_000_000, "1M"], [1_250_000, "1.3M"],
  [999_950_000, "1B"], [1_000_000_000, "1B"], [1_250_000_000, "1.3B"],
  [999_950_000_000, "1T"], [1_000_000_000_000, "1T"], [1_250_000_000_000, "1.3T"],
  [NaN, "Unavailable"], [Infinity, "Unavailable"], [-Infinity, "Unavailable"], [-1, "Unavailable"],
])("formats %s requests as %s", (value, expected) => {
  expect(formatRequestCount(value)).toBe(expected)
})

test.each([
  [NaN, "Unavailable"], [Infinity, "Unavailable"], [-Infinity, "Unavailable"], [-1, "Unavailable"],
  [0, "0 ms"], [0.1, "<1 ms"], [1, "1 ms"], [1.5, "2 ms"],
  [999.4, "999 ms"], [999.5, "1 s"], [1000, "1 s"], [1005, "1.01 s"],
  [5285, "5.29 s"], [9300, "9.3 s"], [59_994, "59.99 s"], [59_995, "1 min"],
  [60_000, "1 min"], [65_000, "1 min 5 s"], [119_500, "2 min"],
  [3_599_499, "59 min 59 s"], [3_599_500, "1 h"], [3_600_000, "1 h"],
  [3_720_000, "1 h 2 min"], [7_170_000, "2 h"],
  [86_369_999, "23 h 59 min"], [86_370_000, "1 d"], [86_400_000, "1 d"],
  [93_600_000, "1 d 2 h"], [171_000_000, "2 d"],
])("formats %s milliseconds as %s", (value, expected) => {
  expect(formatDuration(value)).toBe(expected)
})

test.each([
  [0, "0"], [999, "999"], [1000, "1.00K"], [43_542, "43.5K"],
  [999_499, "999K"], [999_500, "1.00M"], [1_000_000, "1.00M"],
  [28_500_000, "28.5M"], [999_500_000, "1.00B"], [1_000_000_000, "1.00B"],
  [999_500_000_000, "1.00T"], [1_000_000_000_000, "1.00T"], [-43_542, "-43.5K"],
])("formats %s tokens as %s", (value, expected) => {
  expect(formatTokenCount(value)).toBe(expected)
})

test.each([
  [0, "$0.00"], [1, "$0.000001"], [10, "$0.00001"], [100, "$0.0001"],
  [499, "$0.000499"], [5430, "$0.00543"], [999_999, "$0.999999"],
  [1_000_000, "$1.00"], [11_230_000, "$11.23"], [11_234_567, "$11.23"],
  [-1, "-$0.000001"], [-11_230_000, "-$11.23"],
])("formats %s micro-dollars as %s", (value, expected) => {
  expect(formatCost(value)).toBe(expected)
})

test("model prices truncate to three decimals without making small rates look free", () => {
  expect(formatModelRate(48_339)).toBe("$0.048")
  expect(formatModelRate(122_749)).toBe("$0.122")
  expect(formatModelRate(1_234_999)).toBe("$1.234")
  expect(formatModelRate(10)).toBe("<$0.001")
  expect(formatModelRate(0)).toBe("$0")
})
