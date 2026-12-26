import { canRemoveManagedModel } from "../../contracts/catalog"
import type { Model } from "../../contracts/domain"
import { activeShareRecipients } from "../model-shares"
import { listAliases, listCombos } from "../store"

export async function codexRemovalBlockers(model: Model) {
  return (await codexRemovalBlockersByModel([model])).get(model.id) ?? []
}

export async function codexRemovalBlockersByModel(models: Model[]) {
  const blockers = new Map<string, string[]>()
  const removable = models.filter(canRemoveManagedModel)
  if (!removable.length) return blockers

  const [aliases, combos, shares] = await Promise.all([
    listAliases(), listCombos(), activeShareRecipients(new Set(removable.map(model => model.id))),
  ])
  // Aliases and combos reference gateway IDs, whereas shares reference stored model IDs.
  const targets = new Map<string, { names: string[]; lastCombo: number }>()
  for (const model of removable) targets.set(model.gatewayModelId, { names: [], lastCombo: -1 })
  for (const alias of aliases) targets.get(alias.targetModelId)?.names.push(alias.alias)
  combos.forEach((combo, index) => {
    for (const member of combo.members) {
      const target = targets.get(member.modelId)
      if (!target || target.lastCombo === index) continue
      target.names.push(combo.combo)
      target.lastCombo = index
    }
  })
  for (const model of removable) {
    const names = targets.get(model.gatewayModelId)!.names
    const recipients = shares.get(model.id)
    blockers.set(model.id, recipients ? names.concat(recipients.map(name => `workspace ${name}`)) : names)
  }
  return blockers
}
