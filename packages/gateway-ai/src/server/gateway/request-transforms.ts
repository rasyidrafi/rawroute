import { decodePayload, prepareProviderRequest as prepare, ProtocolConversionError } from "@zenmux/rosetta-ai/rawroute"
import { record, rules, type Rule } from "../../contracts/request-transforms"

type Dict = Record<string, unknown>
function matcher(conditions?: Dict) {
  if (!conditions) return () => true
  const tests = Object.entries(conditions)
  return (item: unknown) => {
    if (!record(item)) return false
    for (const [key, test] of tests) {
      if (!Object.hasOwn(item, key)) return false
      const value = item[key]
      if (record(test)) {
        if (typeof value !== "string" || !value.startsWith(String(test.startsWith))) return false
      } else if (value !== test) return false
    }
    return true
  }
}
function location(root: Dict, path: string, create: boolean) {
  const parts = path.split(".")
  const key = parts.pop()!
  let parent = root
  for (const part of parts) {
    if (!Object.hasOwn(parent, part)) {
      if (!create) return
      parent[part] = {}
    }
    const child = parent[part]
    if (!record(child)) return
    parent = child
  }
  return { parent, key }
}
function merge(target: Dict, patch: Dict) {
  for (const [key, value] of Object.entries(patch)) {
    const prior = target[key]
    if (Object.hasOwn(target, key) && record(prior) && record(value)) merge(prior, value)
    else target[key] = structuredClone(value)
  }
}
function apply(root: Dict, rule: Rule) {
  const at = location(root, rule.path, ["set", "merge", "append", "prepend"].includes(rule.op))
  if (!at) return
  const { parent, key } = at
  const current = Object.hasOwn(parent, key) ? parent[key] : undefined
  switch (rule.op) {
    case "filter": {
      if (!Array.isArray(current)) break
      const remove = matcher(rule.remove)
      const where = matcher(rule.where)
      if (!rule.field) parent[key] = current.filter(item => !remove(item))
      else for (const item of current) {
        if (!record(item) || !where(item)) continue
        const nested = location(item, rule.field, false)
        if (!nested) continue
        const entries = nested.parent[nested.key]
        if (Array.isArray(entries)) nested.parent[nested.key] = entries.filter(entry => !remove(entry))
      }
      if (rule.path === "tools" && rule.field === "tools") {
        parent[key] = current.filter(tool => !record(tool) || tool.type !== "namespace" || !where(tool) || !Array.isArray(tool.tools) || tool.tools.length)
      }
      break
    }
    case "delete": delete parent[key]; break
    case "set": parent[key] = structuredClone(rule.value); break
    case "merge": {
      const target = current ?? {}
      if (record(target) && record(rule.value)) { merge(target, rule.value); parent[key] = target }
      break
    }
    case "append": case "prepend": {
      const list = current ?? []
      if (Array.isArray(list)) {
        if (rule.op === "append") list.push(structuredClone(rule.value))
        else list.unshift(structuredClone(rule.value))
        parent[key] = list
      }
      break
    }
    case "rename":
      if (current !== undefined && rule.to && rule.to !== key) { parent[rule.to] = current; delete parent[key] }
      break
    case "replace":
      if (typeof current === "string") parent[key] = current.replace(rule.from!, () => String(rule.value))
      break
  }
}
function staticFields(source?: Dict) {
  if (!source) return
  const copy = structuredClone(source)
  delete copy.$transforms
  return copy
}

// Only trusted policy supplies rules. Decode a fresh copy per attempt so fallback and history stay intact.
type Options = Parameters<typeof prepare>[1] & { aliasTransforms?: Rule[]; stripPromptCacheOptions?: boolean }
export function prepareProviderRequest(body: Uint8Array, resolved: Options, protocol: Parameters<typeof prepare>[2], session?: string) {
  const prepared = prepareTransformedRequest(body, resolved, protocol, session)
  // Filter after conversion so model defaults and combo overrides cannot restore the field.
  if (resolved.stripPromptCacheOptions && Object.hasOwn(prepared.payload, "prompt_cache_options")) {
    delete prepared.payload.prompt_cache_options
    prepared.body = new TextEncoder().encode(JSON.stringify(prepared.payload))
  }
  return prepared
}

function prepareTransformedRequest(body: Uint8Array, resolved: Options, protocol: Parameters<typeof prepare>[2], session?: string) {
  const defaults = resolved.requestDefaults?.payload
  const custom = resolved.customPayload
  if (defaults?.$transforms === undefined && custom?.$transforms === undefined && !resolved.aliasTransforms?.length) return prepare(body, resolved, protocol, session)
  const input = decodePayload(body)
  if (!input) throw new ProtocolConversionError("Request body must be a JSON object.")
  delete input.$transforms
  const base = staticFields(defaults)
  const override = staticFields(custom)
  for (const rule of [...rules(defaults), ...resolved.aliasTransforms ?? [], ...rules(custom)]) {
    if (rule.when && !matcher(rule.when)(input)) continue
    apply(input, rule)
    // Static fields are applied again after conversion. Don't restore filtered entries.
    if (rule.op === "filter" || rule.op === "delete") {
      for (const layer of [base, override]) {
        if (!layer) continue
        apply(layer, rule)
        if (record(layer.extra_body)) apply(layer.extra_body, rule)
      }
    }
  }

  return prepare(new TextEncoder().encode(JSON.stringify(input)), {
    ...resolved, customPayload: override,
    requestDefaults: { ...resolved.requestDefaults, payload: base },
  }, protocol, session)
}
