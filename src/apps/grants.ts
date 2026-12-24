/**
 * What the person has said about an app's domains (`docs/artifacts.md` §8.3).
 *
 * A manifest only *asks* for domains. Each one is put to the person once;
 * what they answered is kept on this phone, per agent and per app, and only
 * a domain they allowed ever reaches the app's policy. This file is the
 * bookkeeping — pure, so the rules can be tested; `state/app-grants.ts`
 * keeps it on disk.
 */

/** One app's answers. A domain is in at most one of the two lists. */
export interface AppGrant {
  granted: string[]
  declined: string[]
}

/** Every answer on this phone: agent id → app id → answers. */
export type AppGrants = Record<string, Record<string, AppGrant>>

const NONE: AppGrant = { granted: [], declined: [] }

const own = <T,>(record: Record<string, T> | undefined, key: string): T | undefined =>
  record !== undefined && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined

export function grantFor(grants: AppGrants, agentId: string, appId: string): AppGrant {
  return own(own(grants, agentId), appId) ?? NONE
}

/**
 * The domains the app's policy may hold right now.
 *
 * Allowed *and still asked for*: a domain the person allowed for an earlier
 * version is not carried into a version that no longer names it, and one
 * that fails today's rules (`requestable` is already cleaned) is not
 * honoured because it was stored when the rules were looser.
 */
export function effectiveDomains(grant: AppGrant, requestable: readonly string[]): string[] {
  return requestable.filter(domain => grant.granted.includes(domain))
}

/**
 * The domains nobody has been asked about yet.
 *
 * Empty means there is nothing to put to the person: every domain the app
 * names was allowed or declined. A new version that names a new domain
 * makes this non-empty again, which is what brings the question back —
 * and only for the new domain.
 */
export function undecidedDomains(grant: AppGrant, requestable: readonly string[]): string[] {
  return requestable.filter(domain => !grant.granted.includes(domain) && !grant.declined.includes(domain))
}

/**
 * Record an answer about some domains.
 *
 * `allowed` become granted and `refused` declined, each leaving the other
 * list; nothing else changes. A domain in both is refused — the two lists
 * disagreeing must never come out as a grant.
 */
export function withDecision(
  grants: AppGrants,
  agentId: string,
  appId: string,
  decision: { allowed: readonly string[]; refused: readonly string[] }
): AppGrants {
  const current = grantFor(grants, agentId, appId)
  const refused = new Set(decision.refused)
  const allowed = new Set(decision.allowed.filter(domain => !refused.has(domain)))
  const touched = (domain: string) => allowed.has(domain) || refused.has(domain)

  const next: AppGrant = {
    granted: [...current.granted.filter(domain => !touched(domain)), ...allowed],
    declined: [...current.declined.filter(domain => !touched(domain)), ...refused]
  }

  return { ...grants, [agentId]: { ...own(grants, agentId), [appId]: next } }
}

/** Forget everything about one app — when it is deleted. */
export function withoutApp(grants: AppGrants, agentId: string, appId: string): AppGrants {
  const apps = own(grants, agentId)

  if (!apps || !own(apps, appId)) return grants

  const { [appId]: _gone, ...rest } = apps

  return { ...grants, [agentId]: rest }
}

/**
 * Stored grants read back off disk, with anything malformed dropped.
 *
 * The file is this app's own, but it decides what a hostile page may
 * reach, so it is read as carefully as anything else: wrong shapes are
 * nothing, not a crash and not a grant.
 */
export function parseAppGrants(raw: unknown): AppGrants {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return {}

  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [])
  const grants: AppGrants = {}

  // Keys that would land on the object's own machinery rather than in it.
  const unsafe = (key: string) => key === '__proto__' || key === 'constructor' || key === 'prototype'

  for (const [agentId, apps] of Object.entries(raw)) {
    if (unsafe(agentId) || typeof apps !== 'object' || apps === null || Array.isArray(apps)) continue

    const kept: Record<string, AppGrant> = {}

    for (const [appId, grant] of Object.entries(apps as Record<string, unknown>)) {
      if (unsafe(appId) || typeof grant !== 'object' || grant === null || Array.isArray(grant)) continue

      const declined = strings((grant as AppGrant).declined)

      kept[appId] = { granted: strings((grant as AppGrant).granted).filter(domain => !declined.includes(domain)), declined }
    }

    grants[agentId] = kept
  }

  return grants
}
