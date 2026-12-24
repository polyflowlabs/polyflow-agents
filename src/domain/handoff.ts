/**
 * The rules about handing a task to the cloud agent that hold on this side of
 * the seam (§7.22).
 *
 * The host decides whether a hand-off happens; nothing here can send one or
 * allow one. What is here is what the phone has to get right to show it: which
 * settings a project is offered, how often to ask the host whether something
 * is waiting, and reading the apps a finished hand-off names.
 */

import type { CloudAppRef, HandoffPolicy, Project } from './models'

/** The agent's tool, as the host registers it (`host/polyflow_agents_push/handoff.py`). */
export const HANDOFF_TOOL = 'handoff_to_cloud'

const POLICIES: readonly HandoffPolicy[] = ['ask', 'allow', 'never']

export function isHandoffPolicy(value: unknown): value is HandoffPolicy {
  return typeof value === 'string' && (POLICIES as readonly string[]).includes(value)
}

export interface HandoffChoice {
  policy: HandoffPolicy
  label: string
  detail: string
}

const CHOICES: Record<HandoffPolicy, HandoffChoice> = {
  ask: {
    policy: 'ask',
    label: 'Ask every time',
    detail: 'You read the task and choose before anything is sent.'
  },
  allow: {
    policy: 'allow',
    label: 'Allow without asking',
    detail: 'Tasks from this project are sent to the cloud agent without being shown to you first.'
  },
  never: {
    policy: 'never',
    label: 'Never hand off',
    detail: 'Everything in this project stays with the private agent.'
  }
}

/**
 * The settings a project is offered, in the order they are drawn.
 *
 * The default project is not offered "allow without asking", and the host
 * refuses it there too. See `GENERAL_ALWAYS_ASKS`.
 */
export function handoffChoices(project: Pick<Project, 'isDefault'>): HandoffChoice[] {
  return (project.isDefault ? (['ask', 'never'] as const) : POLICIES).map(policy => CHOICES[policy])
}

/** Why the default project has no "allow without asking". Said in the sheet, under its choices. */
export const GENERAL_ALWAYS_ASKS =
  'General cannot hand off without asking. The private agent writes the task, and here it may include something private, so you read it each time.'

/** What the setting is about, said once above the choices. */
export const HANDOFF_EXPLAINED =
  'For hard tasks that are not private, your agent can ask the cloud agent for help. Only the task it writes is sent.'

/**
 * How often to ask the host whether a hand-off is waiting, or `false` to stop.
 *
 * The host has no way to tell an open chat that a tool call has started
 * waiting on the person, so the chat asks: while a turn is running, because
 * that is the only time one can appear, and while one is on screen, so the
 * card leaves when it is answered elsewhere or runs out. Never against a host
 * that has said it has no such route.
 */
export function handoffPollInterval(input: { turnActive: boolean; waiting: boolean; refused: boolean }): number | false {
  if (input.refused) return false
  if (input.waiting) return 2000

  return input.turnActive ? 2500 : false
}

/** A REST status carried on a thrown error, read structurally (see `state/artifacts.ts`). */
function statusOf(error: unknown): number | null {
  if (typeof error !== 'object' || error === null) return null

  const status = (error as { status?: unknown }).status

  return typeof status === 'number' ? status : null
}

/**
 * The host answered, and has no hand-offs for us: no plugin, or one from
 * before them. Asking again gets the same answer, so nothing asks again.
 */
export function handoffsRefused(error: unknown): boolean {
  const status = statusOf(error)

  return status !== null && status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 408 && status !== 429
}

/**
 * The apps a finished hand-off says the cloud agent built.
 *
 * Read from the tool's own result, which the host writes: the list is the
 * host's account of what appeared in its store, not something the cloud
 * model said. Anything that is not that result — another tool's output, a
 * result cut short, a refusal — yields nothing.
 */
export function cloudAppsFromToolOutput(output: string | undefined): CloudAppRef[] {
  if (!output || !output.includes('"apps"')) return []

  let parsed: unknown

  try {
    parsed = JSON.parse(output)
  } catch {
    return []
  }

  if (typeof parsed !== 'object' || parsed === null || (parsed as { handed_off?: unknown }).handed_off !== true) return []

  const rows = (parsed as { apps?: unknown }).apps

  if (!Array.isArray(rows)) return []

  const seen = new Set<string>()
  const apps: CloudAppRef[] = []

  for (const row of rows) {
    if (typeof row !== 'object' || row === null) continue

    const { id, name, profile } = row as { id?: unknown; name?: unknown; profile?: unknown }

    // The host's app ids are 24 hex characters (`apps.py`); the demo agent's are its own.
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id) || seen.has(id)) continue

    seen.add(id)
    apps.push({
      id,
      name: typeof name === 'string' && name.trim() ? name.trim().slice(0, 60) : 'App',
      ...(typeof profile === 'string' && profile ? { profile } : {})
    })
  }

  return apps
}
