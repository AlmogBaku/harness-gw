/** What every default node name ends with. */
const SUFFIX = "-harness-gw"
/** The longest DNS label. */
const LABEL_MAX = 63
/** The name when the machine's hostname leaves nothing to use. */
const FALLBACK = "harness-gw"

/**
 * The node's name on the tailnet when the configuration names none: the
 * machine's hostname, first DNS label, lowercased, every character outside
 * `[a-z0-9-]` a `-`, no `-` at either end, cut short so the name with
 * `-harness-gw` fits one DNS label. A hostname that leaves nothing is
 * `harness-gw`.
 */
export function defaultNodeName(machineHostname: string): string {
  const label = (machineHostname.split(".")[0] ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]/gu, "-")
    .slice(0, LABEL_MAX - SUFFIX.length)
    .replace(/^-+|-+$/gu, "")
  return label ? `${label}${SUFFIX}` : FALLBACK
}
