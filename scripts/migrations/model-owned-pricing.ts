import { migrateModelOwnedPricing } from "@rawroute/gateway-ai/server/maintenance/model-owned-pricing"

const args = process.argv.slice(2)
const value = (flag: string) => args[args.indexOf(flag) + 1]
if (!args.includes("--sqlite") || !value("--sqlite") || value("--sqlite")!.startsWith("--")) throw new Error("Required: --sqlite <stopped database>; optional --apply --writers-stopped --backup <new file>")
if (args.includes("--backup") && (!value("--backup") || value("--backup")!.startsWith("--"))) throw new Error("--backup requires a new file")
console.log(JSON.stringify(migrateModelOwnedPricing(value("--sqlite")!, { apply: args.includes("--apply"), writersStopped: args.includes("--writers-stopped"), backup: args.includes("--backup") ? value("--backup") : undefined }), null, 2))
