/**
 * The shared principal every operator connection on a listener's direct path
 * belongs to. It keys the per-operator state the gateway holds outside one
 * connection — workspace presence, push subscriptions — so the name is stated
 * once rather than inferred from a role.
 */
export const OPERATOR_PRINCIPAL = "operator"

/** Every guest principal is this prefix and the invitation's token id. */
export const GUEST_PRINCIPAL_PREFIX = "guest:"

/**
 * The principal of one operator on the tailnet path: the shared operator's
 * name, a colon, and the login Tailscale vouched for. Each such operator has
 * its own presence and push subscriptions in the one shared workspace.
 */
export function tailnetOperatorPrincipal(login: string) {
  return `${OPERATOR_PRINCIPAL}:${login}`
}
