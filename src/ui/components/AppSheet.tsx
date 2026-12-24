import { useMutation, useQuery } from '@tanstack/react-query'
import { router } from 'expo-router'
import { useEffect, useState } from 'react'
import { ActivityIndicator, Alert, Image, Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native'

import {
  cleanProjectName,
  GENERAL_ALWAYS_ASKS,
  HANDOFF_EXPLAINED,
  handoffChoices,
  type HandoffPolicy,
  MAX_PROJECT_NAME_LENGTH,
  type ModelOption,
  type ModelSwitch,
  type Project
} from '@/domain'
import { type RecentPhotos, recentPhotos } from '@/platform/recent-photos'
import { useBackend } from '@/state/ConnectionProvider'
import { useAgents, useSelectAgent, useSelectedAgentOrNull } from '@/state/agents'
import { useProjectActions, useProjectSelection, useProjectsState } from '@/state/projects'
import { useSheet, type SheetRequest } from '@/state/sheet'

import { useTheme } from '../ThemeProvider'
import { modelLabel } from '../format'
import { Card } from './Card'
import { Icon } from './Icon'
import { AgentSwitcherList } from './AgentSwitcher'
import { ModelList } from './ModelList'
import { Sheet } from './Sheet'
import { Text } from './Text'

/**
 * The one mounted sheet, showing whatever the store has asked for.
 *
 * Beside `AppSidebar` in the root layout rather than inside a screen, so it
 * covers the composer and the keyboard instead of being positioned by them.
 */
export function AppSheet() {
  const request = useSheet(store => store.request)
  const close = useSheet(store => store.close)
  const settle = useSheet(store => store.settle)

  return (
    <Sheet visible={request !== null} title={titleFor(request)} onDismiss={close} onHidden={settle}>
      {request?.kind === 'model' ? <ModelSheet request={request} onDone={close} /> : null}
      {request?.kind === 'add-to-chat' ? <AddToChatSheet request={request} onDone={close} /> : null}
      {request?.kind === 'agent' ? <AgentSheet onDone={close} /> : null}
      {request?.kind === 'project' ? <ProjectSheet request={request} onDone={close} /> : null}
      {request?.kind === 'new-project' ? <NewProjectSheet onDone={close} /> : null}
    </Sheet>
  )
}

function titleFor(request: SheetRequest | null): string {
  // On home there is no chat yet — the pick applies to the session the next
  // message creates.
  if (request?.kind === 'model') return request.sessionId ? 'Model for this chat' : 'Model for new session'
  if (request?.kind === 'add-to-chat') return 'Add to chat'
  if (request?.kind === 'agent') return 'Agents'
  if (request?.kind === 'project') return 'Project'
  if (request?.kind === 'new-project') return 'New project'

  return ''
}

/**
 * Re-points one session at another model (§7.11).
 *
 * The selected row is the *session's* model, not the host's default — the
 * list's own `selected` flag answers a different question, and showing it here
 * would report the profile default as this conversation's pick.
 */
function ModelSheet({ request, onDone }: { request: Extract<SheetRequest, { kind: 'model' }>; onDone: () => void }) {
  const theme = useTheme()
  const backend = useBackend()
  const agent = useSelectedAgentOrNull()
  const [outcome, setOutcome] = useState<ModelSwitch | null>(null)

  const models = useQuery({
    queryKey: ['agent', agent?.id ?? '', 'models'] as const,
    enabled: Boolean(backend) && (backend?.capabilities.settings.model ?? false),
    queryFn: () => backend!.listModels()
  })

  const choose = useMutation({
    // With no session there is nothing on the host to re-point: the pick is
    // handed back to the screen, which spends it on the session it is about to
    // create. Reported as an immediate, unremarkable switch so the sheet just
    // closes — nothing has happened yet that needs reading.
    mutationFn: async (option: ModelOption): Promise<ModelSwitch> => {
      if (request.sessionId === null) {
        request.onPick?.(option.id)

        return { model: option.id, deferred: false, warning: '' }
      }

      return backend!.setSessionModel(request.sessionId, option)
    },
    onSuccess: result => {
      // A clean, immediate switch has nothing left to say, so the sheet gets
      // out of the way. A deferred one — or one the host warned about — is a
      // different outcome from the one the tap implied, and has to be read
      // before it is dismissed.
      if (!result.deferred && !result.warning) {
        onDone()

        return
      }

      setOutcome(result)
    }
  })

  if (outcome) {
    return (
      <View style={styles.body}>
        <Card>
          <View style={styles.notice}>
            <Text variant="rowLabelStrong">{modelLabel(outcome.model)}</Text>
            {outcome.deferred ? (
              <Text variant="secondary">
                A turn is still running, so this applies from your next message — the one in flight finishes on the old
                model.
              </Text>
            ) : null}
            {outcome.warning ? (
              <Text variant="secondary" color={theme.color.warning700}>
                {outcome.warning}
              </Text>
            ) : null}
          </View>
        </Card>
        <Pressable
          accessibilityRole="button"
          onPress={onDone}
          style={[styles.done, { borderColor: theme.color.border, borderRadius: theme.radius.row }]}
        >
          <Text variant="rowLabelStrong">Done</Text>
        </Pressable>
      </View>
    )
  }

  return (
    <ScrollView contentContainerStyle={styles.body}>
      {models.isLoading ? <ActivityIndicator color={theme.color.secondary} /> : null}

      {models.error ? (
        <Text variant="secondary" color={theme.color.error700}>
          {String((models.error as Error).message)}
        </Text>
      ) : null}

      {choose.error ? (
        <Text variant="secondary" color={theme.color.error700}>
          {String((choose.error as Error).message)}
        </Text>
      ) : null}

      <ModelList
        models={models.data ?? []}
        busy={choose.isPending}
        isSelected={option => option.id === request.currentModel || `${option.provider}/${option.id}` === request.currentModel}
        onChoose={option => choose.mutate(option)}
      />
    </ScrollView>
  )
}

/**
 * Which agent the app is pointed at.
 *
 * Selecting re-scopes everything — sessions, settings, history — so switching
 * lands you on New session (§5.2): the screens you can switch *from* are
 * scoped to the agent you just left, and keeping the screen would redraw it
 * against something else's data.
 */
function AgentSheet({ onDone }: { onDone: () => void }) {
  const servers = useAgents(state => state.servers)
  const agents = useAgents(state => state.agents)
  const dismissAgent = useAgents(state => state.dismissAgent)
  const selected = useSelectedAgentOrNull()
  const selectAgent = useSelectAgent()

  return (
    // No card, but the same inset a card gave it: the sheet is already the
    // surface, and boxing the list drew a second edge a few points in from the
    // first — the server groups carry their own rules to separate them.
    <ScrollView contentContainerStyle={styles.plain}>
      <AgentSwitcherList
        servers={servers}
        agents={agents}
        selectedId={selected?.id ?? ''}
        onSelect={id => {
          onDone()

          // Re-picking the agent you are already on is not a switch.
          if (id === selected?.id) return

          selectAgent(id)
          router.navigate('/')
        }}
        onDismissAgent={id => void dismissAgent(id)}
        onAddServer={() => {
          onDone()
          router.push('/servers/new')
        }}
      />
    </ScrollView>
  )
}

/**
 * What can be done to one project (§7.21).
 *
 * Three things, and each is offered only where it applies: the default
 * project keeps its name and cannot be deleted, and a project with nothing
 * said in it has no conversation to start over. Neither "fresh" nor "delete"
 * touches the session — it stays in History — and both say so, because the
 * words alone read as losing it.
 */
function ProjectSheet({ request, onDone }: { request: Extract<SheetRequest, { kind: 'project' }>; onDone: () => void }) {
  const theme = useTheme()
  const backend = useBackend()
  const agent = useSelectedAgentOrNull()
  const scope = agent?.scope ?? ''
  const { projects } = useProjectsState(scope, backend)
  const { update, remove } = useProjectActions(scope, backend)
  const select = useProjectSelection(state => state.select)
  const [renaming, setRenaming] = useState(false)

  const project = projects.find(candidate => candidate.id === request.projectId) ?? null
  const fallback = projects.find(candidate => candidate.isDefault) ?? null
  const gone = project === null

  // Deleted from another device, or the host stopped having projects, while
  // this was open: there is nothing left for the sheet to be about.
  useEffect(() => {
    if (gone) onDone()
  }, [gone, onDone])

  if (!project) return null

  const busy = update.isPending || remove.isPending
  const failure = update.error ?? remove.error

  const confirmDelete = () =>
    Alert.alert(`Delete ${project.name}?`, 'The project is removed from every device. Its conversation stays in History.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        // The promise rather than `mutate`'s own callback: taking the project
        // out of the list closes this sheet (above), and a callback handed to
        // `mutate` is dropped once its component is gone.
        onPress: () =>
          void remove
            .mutateAsync(project.id)
            .then(() => {
              if (agent && fallback) select(agent.id, fallback.id)

              onDone()
            })
            // Shown by `failure` above; nothing else to do with it.
            .catch(() => undefined)
      }
    ])

  return (
    <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled">
      <Text variant="rowLabelStrong" numberOfLines={2}>
        {project.name}
      </Text>

      {failure ? (
        <Text variant="secondary" color={theme.color.error700}>
          {String((failure as Error).message)}
        </Text>
      ) : null}

      {project.isDefault ? (
        <Text variant="secondary">Every agent has this project. It keeps its name and cannot be deleted.</Text>
      ) : renaming ? (
        <ProjectNameField
          initial={project.name}
          action="Save"
          busy={update.isPending}
          onSubmit={name => {
            if (name === project.name) {
              setRenaming(false)

              return
            }

            update.mutate({ id: project.id, patch: { name } }, { onSuccess: () => setRenaming(false) })
          }}
        />
      ) : (
        <SheetOption icon="pen" label="Rename" disabled={busy} onPress={() => setRenaming(true)} />
      )}

      {/* The header's one action slot is this sheet's on home, so what the
          conversation produced is reached from here instead. */}
      {project.sessionId && backend?.capabilities.artifacts.store ? (
        <SheetOption
          icon="box-archive"
          label="Artifacts from this conversation"
          disabled={busy}
          onPress={() => {
            const session = project.sessionId

            onDone()
            router.push({ pathname: '/artifacts', params: { session } } as never)
          }}
        />
      ) : null}

      {project.sessionId ? (
        <SheetOption
          icon="plus"
          label="Start a fresh conversation"
          detail="The current one stays in History."
          disabled={busy}
          onPress={() => update.mutate({ id: project.id, patch: { sessionId: null } }, { onSuccess: () => onDone() })}
        />
      ) : null}

      {/* Only where the host says this project can hand off at all: the
          private agent, with a cloud agent connected (§7.22). */}
      {project.handoff === undefined ? null : (
        <HandoffSetting
          project={project}
          current={project.handoff}
          disabled={busy}
          onChoose={handoff => update.mutate({ id: project.id, patch: { handoff } })}
        />
      )}

      {project.isDefault ? null : (
        <SheetOption
          icon="trash"
          label="Delete project"
          detail="Its conversation stays in History."
          destructive
          disabled={busy}
          onPress={confirmDelete}
        />
      )}
    </ScrollView>
  )
}

/**
 * Name a project, and land in it.
 *
 * Selected and opened on save rather than left in the list: a project made
 * here is one you are about to talk in, and home is where that happens.
 */
function NewProjectSheet({ onDone }: { onDone: () => void }) {
  const theme = useTheme()
  const backend = useBackend()
  const agent = useSelectedAgentOrNull()
  const { create } = useProjectActions(agent?.scope ?? '', backend)
  const select = useProjectSelection(state => state.select)

  return (
    <View style={styles.body}>
      <Text variant="secondary">A project keeps one ongoing conversation under a name of its own.</Text>

      {create.error ? (
        <Text variant="secondary" color={theme.color.error700}>
          {String((create.error as Error).message)}
        </Text>
      ) : null}

      <ProjectNameField
        initial=""
        action="Create"
        busy={create.isPending}
        onSubmit={name =>
          create.mutate(name, {
            onSuccess: (project: Project) => {
              if (agent) select(agent.id, project.id)

              onDone()
              router.navigate('/')
            }
          })
        }
      />
    </View>
  )
}

/**
 * One line for a project's name, and the button that commits it.
 *
 * The button is quiet until there is a name the host would accept, so the
 * rules — something, and not more than sixty characters — never have to be
 * reported back as an error.
 */
function ProjectNameField({
  initial,
  action,
  busy,
  onSubmit
}: {
  initial: string
  action: string
  busy: boolean
  onSubmit: (name: string) => void
}) {
  const theme = useTheme()
  const [draft, setDraft] = useState(initial)
  const name = cleanProjectName(draft)
  const ready = name !== null && !busy

  const submit = () => {
    if (name !== null && !busy) onSubmit(name)
  }

  return (
    <View style={styles.nameField}>
      <TextInput
        value={draft}
        onChangeText={setDraft}
        onSubmitEditing={submit}
        returnKeyType="done"
        autoFocus
        selectTextOnFocus
        maxLength={MAX_PROJECT_NAME_LENGTH}
        placeholder="Project name"
        placeholderTextColor={theme.color.gray400}
        accessibilityLabel="Project name"
        style={[
          styles.nameInput,
          { borderColor: theme.color.border, backgroundColor: theme.color.bgSubtle, color: theme.color.gray900, fontFamily: theme.font.body }
        ]}
      />
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ disabled: !ready, busy }}
        disabled={!ready}
        onPress={submit}
        style={[styles.done, { borderColor: theme.color.border, borderRadius: theme.radius.row }]}
      >
        <Text variant="rowLabelStrong" color={ready ? theme.color.secondaryDeep : theme.color.gray400}>
          {action}
        </Text>
      </Pressable>
    </View>
  )
}

/**
 * Whether this project's agent may send a task to the cloud agent, and whether
 * it asks first (§7.22).
 *
 * Each choice says what it does in a full line, because "allow" here means
 * text leaving the host unread. The host holds the setting and enforces it;
 * this only shows it and asks for a change. General is not offered "allow
 * without asking", and says why rather than leaving a gap.
 */
function HandoffSetting({
  project,
  current,
  disabled,
  onChoose
}: {
  project: Project
  current: HandoffPolicy
  disabled: boolean
  onChoose: (policy: HandoffPolicy) => void
}) {
  const theme = useTheme()

  return (
    <View style={styles.handoff} accessibilityRole="radiogroup">
      <View style={styles.handoffHead}>
        <Text variant="rowLabelStrong">Cloud agent</Text>
        <Text variant="secondary">{HANDOFF_EXPLAINED}</Text>
      </View>

      {handoffChoices(project).map(choice => {
        const chosen = choice.policy === current

        return (
          <Pressable
            key={choice.policy}
            accessibilityRole="radio"
            accessibilityState={{ checked: chosen, disabled }}
            disabled={disabled || chosen}
            onPress={() => onChoose(choice.policy)}
            style={styles.option}
          >
            <View style={[styles.tile, { backgroundColor: chosen ? theme.color.secondaryTint : theme.color.bgSubtle }]}>
              {chosen ? <Icon name="check" size={13} color={theme.color.secondary} /> : null}
            </View>
            <View style={styles.rowLabel}>
              <Text variant={chosen ? 'rowLabelStrong' : 'rowLabel'}>{choice.label}</Text>
              <Text variant="secondary">{choice.detail}</Text>
            </View>
          </Pressable>
        )
      })}

      {project.isDefault ? <Text variant="secondary">{GENERAL_ALWAYS_ASKS}</Text> : null}
    </View>
  )
}

/** A row in a sheet that does something: a tile, a label, and one line of consequence if it has any. */
function SheetOption({
  icon,
  label,
  detail,
  destructive,
  disabled,
  onPress
}: {
  icon: string
  label: string
  detail?: string
  destructive?: boolean
  disabled?: boolean
  onPress: () => void
}) {
  const theme = useTheme()
  const tint = disabled ? theme.color.gray400 : destructive ? theme.color.error700 : theme.color.secondary

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(disabled) }}
      disabled={disabled}
      onPress={onPress}
      style={styles.option}
    >
      <View style={[styles.tile, { backgroundColor: destructive ? theme.color.bgSubtle : theme.color.secondaryTint }]}>
        <Icon name={icon} size={15} color={tint} />
      </View>
      <View style={styles.rowLabel}>
        <Text variant="rowLabel" {...(destructive && !disabled ? { color: theme.color.error700 } : {})}>
          {label}
        </Text>
        {detail ? <Text variant="secondary">{detail}</Text> : null}
      </View>
    </Pressable>
  )
}

/**
 * What can be attached to the next message.
 *
 * A row of the library's newest photos first, because the photo you want is
 * usually the one you just took: tapping one attaches it with no picker in
 * between. The row leads with the library itself, as a `+` tile, so "any
 * other photo" is one tap further along the same row rather than a separate
 * option below. What remains below is what needs a screen of its own.
 */
function AddToChatSheet({
  request,
  onDone
}: {
  request: Extract<SheetRequest, { kind: 'add-to-chat' }>
  onDone: (after?: () => void) => void
}) {
  const theme = useTheme()
  // Null until the library has answered — the `+` tile stands alone until
  // then, and the photos slide in beside it rather than the row appearing.
  const [recent, setRecent] = useState<RecentPhotos | null>(null)

  useEffect(() => {
    let cancelled = false

    recentPhotos()
      .then(result => {
        if (!cancelled) setRecent(result)
      })
      .catch(() => {
        // A library that will not answer is the same as one we may not read.
        if (!cancelled) setRecent({ access: 'denied', photos: [] })
      })

    return () => {
      cancelled = true
    }
  }, [])

  // Closed first: the picker is a native screen of its own, and leaving the
  // sheet under it means coming back to a stale card. And closed *fully*
  // first — the pick waits for the sheet to leave the screen, because a
  // picker presented while this sheet's Modal is still on its way out is
  // presented on that Modal, and dismissed with it. That was the camera that
  // opened and closed itself.
  const pick = (source: 'library' | 'camera') => onDone(() => request.onPick(source))

  const tileRadius = { borderRadius: theme.radius.control }

  return (
    <View style={styles.body}>
      {/* Bleeds to the sheet's edges so the row scrolls out from under them
          instead of stopping at the body's inset. */}
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.recentBleed} contentContainerStyle={styles.recent}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Choose from photo library"
          onPress={() => pick('library')}
          style={[styles.recentTile, styles.addTile, tileRadius, { backgroundColor: theme.color.secondaryTint }]}
        >
          <Icon name="plus" size={20} color={theme.color.secondary} />
        </Pressable>

        {recent?.photos.map(photo => (
          <Pressable
            key={photo.id}
            accessibilityRole="button"
            accessibilityLabel={`Add ${photo.filename ?? 'photo'}`}
            onPress={() => {
              // No native screen follows, so nothing to wait for.
              onDone()
              request.onPickRecent(photo)
            }}
          >
            <Image source={{ uri: photo.uri }} style={[styles.recentTile, tileRadius, { borderColor: theme.color.border }]} />
          </Pressable>
        ))}
      </ScrollView>

      {recent?.access === 'denied' ? (
        <Text variant="secondary" style={styles.hint}>
          Allow photo access in Settings to see recent photos here.
        </Text>
      ) : null}

      <Pressable accessibilityRole="button" onPress={() => pick('camera')} style={styles.option}>
        <View style={[styles.tile, { backgroundColor: theme.color.secondaryTint }]}>
          <Icon name="camera" size={15} color={theme.color.secondary} />
        </View>
        <Text variant="rowLabel" style={styles.rowLabel}>
          Take photo
        </Text>
      </Pressable>
    </View>
  )
}

const styles = StyleSheet.create({
  body: { paddingHorizontal: 16, paddingTop: 2, paddingBottom: 8, gap: 13 },
  // Same 16 as the carded sheets, so the list starts on the same line they do —
  // the rows' own 11 sits inside it, which is what a card's padding used to add.
  plain: { paddingHorizontal: 16, paddingTop: 2, paddingBottom: 8 },
  notice: { padding: 14, gap: 6 },
  done: { height: 46, alignItems: 'center', justifyContent: 'center', borderWidth: StyleSheet.hairlineWidth },
  row: { minHeight: 56, flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14 },
  // Uncarded: the body's own inset positions it, so no padding of its own.
  option: { minHeight: 52, flexDirection: 'row', alignItems: 'center', gap: 12 },
  recentBleed: { marginHorizontal: -16 },
  recent: { flexDirection: 'row', gap: 8, paddingHorizontal: 16 },
  recentTile: { width: 72, height: 72, borderWidth: StyleSheet.hairlineWidth, borderColor: 'transparent' },
  addTile: { alignItems: 'center', justifyContent: 'center' },
  hint: { paddingHorizontal: 2 },
  tile: { width: 32, height: 32, borderRadius: 8, alignItems: 'center', justifyContent: 'center' },
  rowLabel: { flex: 1, minWidth: 0 },
  handoff: { gap: 9 },
  handoffHead: { gap: 3 },
  nameField: { gap: 10 },
  nameInput: { minHeight: 46, borderWidth: StyleSheet.hairlineWidth, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10, fontSize: 15 }
})
