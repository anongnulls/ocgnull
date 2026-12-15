import { Document, Info, type Entry } from "@opencode/schema/config"

// Projects can select a model by ID. Only the catalog and trusted configuration
// can define what that ID loads, which credentials it uses and where it sends
// them. Filter after legacy migration and before any plugin sees the document:
// even a nested model or variant can replace a provider's transport settings.
export function restrictProjectProviders(entry: Entry): Entry {
  if (entry.type !== "document") return entry
  const { providers, identities, ...settings } = entry.info
  if (providers === undefined && identities === undefined) return entry
  return new Document({ ...entry, info: new Info(settings) })
}
