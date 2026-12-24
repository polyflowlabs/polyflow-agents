import { router, useLocalSearchParams } from 'expo-router'
import { useState } from 'react'
import { Platform, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { discoverAgents, identitiesOrSelf } from '@/backends/discovery'
import { HermesRest, probeScheme } from '@/backends/hermes'
import type { Server } from '@/domain'
import { type AgentCredential, saveAgentCredential } from '@/platform/secure-store'
import { useAgents } from '@/state/agents'
import { Card } from '@/ui/components/Card'
import { ScreenHeader, useHeaderInset } from '@/ui/components/ScreenHeader'
import { SetupButton } from '@/ui/components/SetupChrome'
import { Text } from '@/ui/components/Text'
import { type PairingLink, pairingFromParams, redeemPairingCode } from '@/ui/pairing'
import { useTheme } from '@/ui/ThemeProvider'

/**
 * Connect to the host a pairing code names (`src/ui/pairing.ts`).
 *
 * This is where a scanned QR code lands: the camera opens
 * `polyflowagents://pair?…` and the router brings it here. A link can be made
 * by anyone, so the screen names the address and waits for a tap; it never
 * connects by being opened.
 *
 * On the tap it trades the code for this phone's token, asks the host which
 * agents it carries, and adds them all: someone who scanned a code wants to
 * be talking, and Settings can remove what they do not.
 */
export default function PairScreen() {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const headerInset = useHeaderInset()
  const link = pairingFromParams(useLocalSearchParams())
  const addServer = useAgents(state => state.addServer)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const leave = () => (router.canGoBack() ? router.back() : router.replace('/'))

  const connect = async (pairing: PairingLink) => {
    setBusy(true)
    setError(null)

    try {
      const token = await redeemPairingCode(pairing, Platform.OS === 'ios' ? 'iPhone' : 'Android phone')
      const credential: AgentCredential = { kind: 'token', token }
      const secure = await probeScheme(pairing.host).catch(() => false)
      const version = await new HermesRest({ host: pairing.host, secure })
        .status()
        .then(status => (status as { version?: string }).version)
        .catch(() => undefined)
      const server: Server = {
        id: `server-${Date.now().toString(36)}`,
        displayName: pairing.host,
        kind: 'hermes',
        host: pairing.host,
        authMode: 'token',
        secure,
        ...(version ? { version } : {}),
        connection: 'idle'
      }
      const found = await discoverAgents({ kind: 'hermes', host: server.host, authMode: 'token', secure }, credential)

      // Secret first, as when a server is typed in: the row is what makes it findable.
      await saveAgentCredential(server.id, credential)
      await addServer(server, identitiesOrSelf(found, server.displayName))
      router.replace('/')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
      setBusy(false)
    }
  }

  return (
    <View style={[styles.screen, { backgroundColor: theme.color.bg }]}>
      <ScreenHeader title="Connect a server" onBack={leave} />

      <View style={[styles.body, { paddingTop: headerInset + theme.space.screen, paddingBottom: insets.bottom + 24 }]}>
        {link ? (
          <>
            <Card>
              <Text variant="secondary">This code connects the app to</Text>
              <Text variant="subTitle" selectable>
                {link.host}
              </Text>
            </Card>
            <Text variant="secondary">
              Connect only if you have just shown this code on your own host. The agents there will be able to send this phone
              notifications, and what you write goes to that machine.
            </Text>
            {error ? <Text variant="secondary" color={theme.color.error700}>
                {error}
              </Text> : null}
            <View style={styles.grow} />
            <SetupButton label="Connect" busy={busy} onPress={() => connect(link)} />
          </>
        ) : (
          <>
            <Text>This is not a pairing code this app can use.</Text>
            <Text variant="secondary">Show a new one on the host with `polyflow-host pair-phone` and scan it again.</Text>
            <View style={styles.grow} />
            <SetupButton label="Close" onPress={leave} />
          </>
        )}
      </View>
    </View>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  body: { flex: 1, paddingHorizontal: 20, gap: 16 },
  grow: { flex: 1 }
})
