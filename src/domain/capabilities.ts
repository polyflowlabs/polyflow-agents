/**
 * Capability negotiation (§4.1).
 *
 * The backend declares what it supports and the UI omits what is not there.
 * The governing rule, taken from the design:
 *
 * > Absent capabilities are stated once, never rendered as blank tiles — and
 * > never shown disabled.
 */

export interface Capabilities {
  sessions: { search: boolean; rename: boolean; pin: boolean }
  settings: { schemaDriven: boolean; model: boolean; providers: boolean; sessionModel: boolean }
  extras: { cron: boolean; skills: boolean; mcp: boolean }
  approvals: { requests: boolean; policy: boolean }
  logs: { events: boolean }
  media: { images: boolean; audioIn: boolean; audioOut: boolean }
  /**
   * Whether this backend *kind* has anywhere to register a push device.
   *
   * Structural, like every other flag here: it says a Hermes host has the
   * route if the plugin is installed, not that this one does. Whether a given
   * host actually answers is a 404 at registration time, which the settings
   * screen reports as "not installed" rather than as a failure — an absent
   * plugin is a host that has not been set up, not a broken app.
   */
  push: { register: boolean }
  /**
   * Whether this backend *kind* keeps artifacts (`docs/artifacts.md`).
   *
   * Structural like `push.register`: a Hermes host has the routes once the
   * plugin is installed, and a host without it answers 404, which the
   * Artifacts screen reports as "not set up" rather than as a failure.
   * `share` is whether links can be minted at all; whether one works for an
   * outsider is the host's auth gate's decision, which the screen says.
   * `apps` is whether an artifact of kind `app` can be fetched and run
   * (`docs/artifacts.md` §8). A host whose plugin predates apps never lists
   * one, so nothing asks.
   */
  artifacts: { store: boolean; share: boolean; apps: boolean }
  /**
   * Whether this backend *kind* keeps projects (§7.21).
   *
   * Structural like `push.register`: true of a Hermes host once the plugin is
   * installed. One without it — or with a plugin from before projects —
   * answers 404 to the list, and the app is then exactly what it was before
   * projects existed. See `projectsAvailability`.
   */
  projects: boolean
  /**
   * Whether this backend *kind* can have a private agent hand a task to a
   * cloud agent, with the person asked first (§7.22).
   *
   * Structural like `projects`, and the newest part of the same plugin. Two
   * things then say whether a given agent can: its projects carry a `handoff`
   * setting, and the list of waiting hand-offs answers rather than 404s. An
   * agent where neither is true is the app as it was, with nothing said.
   */
  handoff: boolean
}

/** Everything off — the floor a backend builds up from. */
export const NO_CAPABILITIES: Capabilities = {
  sessions: { search: false, rename: false, pin: false },
  settings: { schemaDriven: false, model: false, providers: false, sessionModel: false },
  extras: { cron: false, skills: false, mcp: false },
  approvals: { requests: false, policy: false },
  logs: { events: false },
  media: { images: false, audioIn: false, audioOut: false },
  push: { register: false },
  artifacts: { store: false, share: false, apps: false },
  projects: false,
  handoff: false
}

/**
 * Human-readable names for the things an agent does not report, so a screen can
 * state the absence once (design §7 non-Hermes variant, §8).
 */
export function missingCapabilityLabels(caps: Capabilities): string[] {
  const missing: string[] = []

  if (!caps.media.audioIn && !caps.media.audioOut) missing.push('Voice')
  if (!caps.extras.skills) missing.push('Skills')
  if (!caps.extras.cron) missing.push('Scheduled jobs')
  if (!caps.extras.mcp) missing.push('MCP')
  if (!caps.approvals.requests) missing.push('Approvals')
  if (!caps.artifacts.store) missing.push('Artifacts')

  return missing
}
