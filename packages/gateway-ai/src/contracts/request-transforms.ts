import { normalizeModelDefaultPayload, protectedComboPayloadFields } from "@zenmux/rosetta-ai/rawroute/policy"

type Dict = Record<string, unknown>
export type Rule = {
  op: string
  path: string
  value?: unknown
  when?: Dict
  where?: Dict
  field?: string
  remove?: Dict
  to?: string
  from?: string
}
const forbidden = new Set<string>([...protectedComboPayloadFields, "extra_body", "$transforms", "__proto__", "prototype", "constructor"])
export function record(value: unknown): value is Dict {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}
function path(value: unknown): asserts value is string {
  if (typeof value !== "string" || !value || value.split(".").some(part => !/^[a-zA-Z_][\w-]*$/.test(part) || forbidden.has(part))) {
    throw new Error("Invalid or protected transform path.")
  }
  // Apply the same reasoning and service-tier restrictions as static defaults.
  normalizeModelDefaultPayload(value.split(".").reduceRight<unknown>((child, key) => ({ [key]: child }), null))
}
function predicate(value: unknown) {
  if (!record(value) || !Object.keys(value).length) throw new Error("Expected a nonempty transform condition.")
  for (const test of Object.values(value)) {
    if (test === null || ["boolean", "string", "number"].includes(typeof test)) continue
    if (!record(test) || Object.keys(test).length !== 1 || typeof test.startsWith !== "string" || !test.startsWith) throw new Error("Use a literal or a nonempty startsWith condition.")
  }
}
export function rules(payload?: Dict): Rule[] {
  const list = payload?.$transforms
  if (list === undefined) return []
  if (!Array.isArray(list) || list.length > 32) throw new Error("$transforms must be an array of up to 32 rules.")
  for (const rule of list) {
    if (!record(rule)) throw new Error("Expected a transform object.")
    path(rule.path)
    if (rule.when !== undefined) predicate(rule.when)
    const keys = new Set(["op", "path", "when"])
    switch (rule.op) {
      case "filter":
        keys.add("remove"); predicate(rule.remove)
        if (rule.field !== undefined) { keys.add("field"); path(rule.field) }
        if (rule.where !== undefined) {
          if (!rule.field) throw new Error("A nested filter requires a field.")
          keys.add("where"); predicate(rule.where)
        }
        break
      case "delete": break
      case "rename":
        keys.add("to"); path(rule.to)
        if (rule.to.includes(".") || rule.path.includes(".")) throw new Error("Rename requires top-level fields.")
        break
      case "replace":
        keys.add("from")
        if (typeof rule.from !== "string" || !rule.from || typeof rule.value !== "string") throw new Error("Replace requires string from and value fields.")
        keys.add("value")
        break
      case "merge": case "set": case "append": case "prepend":
        keys.add("value")
        if (!Object.hasOwn(rule, "value") || (rule.op === "merge" && !record(rule.value))) throw new Error("Invalid transform value.")
        normalizeModelDefaultPayload(rule.path.split(".").reduceRight<unknown>((child, key) => ({ [key]: child }), rule.value))
        break
      default: throw new Error("Unknown request transform operation.")
    }
    if (Object.keys(rule).some(key => !keys.has(key))) throw new Error("Unexpected request transform field.")
  }
  return list as Rule[]
}

export function checkedPayload(normalize: typeof normalizeModelDefaultPayload) {
  return (value: unknown) => {
    const payload = normalize(value)
    rules(payload)
    return payload
  }
}
