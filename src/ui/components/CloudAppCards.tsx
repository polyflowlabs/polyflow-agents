import { router } from 'expo-router'
import { memo } from 'react'
import { Pressable, StyleSheet, View } from 'react-native'

import type { CloudAppRef } from '@/domain'
import { useBackend } from '@/state/ConnectionProvider'
import { useAgents, useSelectAgent } from '@/state/agents'
import { supportsApps } from '@/state/artifacts'
import { resolveTapTarget } from '@/state/notification-routing'

import { useTheme } from '../ThemeProvider'
import { Icon } from './Icon'
import { Text } from './Text'

/**
 * The apps the cloud agent built in a hand-off, under the work that asked for
 * them (§7.22).
 *
 * An app belongs to the agent that built it and opens under that agent and
 * no other: an app can ask its agent questions, and one written by the cloud
 * model must not be able to ask the private agent, which can read mail. So
 * opening one from here switches to the cloud agent first, the way tapping
 * one of its notifications does, and the card says so before the tap. Where
 * this phone does not know that agent, the card says where the app is.
 */
export const CloudAppCards = memo(function CloudAppCards({ apps }: { apps: CloudAppRef[] }) {
  const theme = useTheme()
  const backend = useBackend()
  const agents = useAgents(state => state.agents)
  const selectedId = useAgents(state => state.selectedAgentId)
  const selectAgent = useSelectAgent()

  if (!supportsApps(backend)) return null

  return (
    <View style={styles.list}>
      {apps.map(app => {
        // No profile named: the app is this agent's own.
        const owner = app.profile ? resolveTapTarget(agents, selectedId, { profile: app.profile }) : selectedId
        const elsewhere = owner !== null && owner !== selectedId
        const ownerName = agents.find(agent => agent.id === owner)?.displayName ?? 'the cloud agent'

        const open = () => {
          if (owner === null) return
          if (elsewhere) selectAgent(owner)

          router.push(`/apps/${app.id}` as never)
        }

        return (
          <Pressable
            key={app.id}
            accessibilityRole="button"
            accessibilityState={{ disabled: owner === null }}
            accessibilityLabel={owner === null ? `${app.name}, an app the cloud agent built` : `Open ${app.name}`}
            disabled={owner === null}
            onPress={open}
            style={({ pressed }) => [
              styles.card,
              { backgroundColor: theme.color.surface, borderColor: theme.color.border, borderRadius: theme.radius.card, opacity: pressed ? 0.8 : 1 }
            ]}
          >
            <View style={[styles.tile, { backgroundColor: theme.color.secondaryTint }]}>
              <Icon name="mobile-screen" size={16} color={theme.color.secondary} />
            </View>
            <View style={styles.label}>
              <Text variant="rowLabelStrong" numberOfLines={1}>
                {app.name}
              </Text>
              <Text variant="secondary">
                {owner === null
                  ? "Built by the cloud agent. Open it from the cloud agent's Artifacts."
                  : elsewhere
                    ? `Built by the cloud agent. Opens under ${ownerName}, and switches you to it.`
                    : 'Built by the cloud agent.'}
              </Text>
            </View>
            {owner === null ? null : <Icon name="chevron-right" size={11} color={theme.color.secondaryDeep} />}
          </Pressable>
        )
      })}
    </View>
  )
})

const styles = StyleSheet.create({
  list: { gap: 8, paddingVertical: 6 },
  card: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 12, borderWidth: StyleSheet.hairlineWidth },
  tile: { width: 36, height: 36, borderRadius: 9, alignItems: 'center', justifyContent: 'center' },
  label: { flex: 1, minWidth: 0, gap: 2 }
})
