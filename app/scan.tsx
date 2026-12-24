import { router } from 'expo-router'
import { useEffect, useRef, useState } from 'react'
import { Linking, StyleSheet, View } from 'react-native'
import { useSafeAreaInsets } from 'react-native-safe-area-context'

import { ScreenHeader, useHeaderInset } from '@/ui/components/ScreenHeader'
import { SetupButton } from '@/ui/components/SetupChrome'
import { Text } from '@/ui/components/Text'
import { parsePairingLink } from '@/ui/pairing'
import { useTheme } from '@/ui/ThemeProvider'

type CameraModule = typeof import('expo-camera')

/**
 * Loaded when the screen opens, never at startup.
 *
 * `expo-camera` is a native module, and a build made before it was added does
 * not have one. Updates over the air reach those builds too, and a static
 * import would take the whole app down on launch there; this way the only
 * thing such a build loses is the scanner, which says so.
 */
async function loadCamera(): Promise<CameraModule | null> {
  try {
    return await import('expo-camera')
  } catch {
    return null
  }
}

/**
 * Scan the QR code `polyflow-host pair-phone` shows.
 *
 * The phone's own camera can read the code too, and opens the app through its
 * link. This screen is for where that does not work: inside Expo Go, which
 * does not answer the app's links, and for anyone who looks for the scanner in
 * the app, which is where most people look.
 *
 * Reading a code connects to nothing. It hands the link to the pairing screen
 * (`app/pair.tsx`), which names the address and waits for a tap.
 */
export default function ScanScreen() {
  const theme = useTheme()
  const insets = useSafeAreaInsets()
  const headerInset = useHeaderInset()
  const [camera, setCamera] = useState<CameraModule | null | 'loading'>('loading')

  useEffect(() => {
    let live = true

    void loadCamera().then(module => {
      if (live) setCamera(module)
    })

    return () => {
      live = false
    }
  }, [])

  const leave = () => (router.canGoBack() ? router.back() : router.replace('/'))

  return (
    <View style={[styles.screen, { backgroundColor: theme.color.bg }]}>
      <ScreenHeader title="Scan a pairing code" onBack={leave} />

      <View style={[styles.body, { paddingTop: headerInset + theme.space.screen, paddingBottom: insets.bottom + 24 }]}>
        {camera === 'loading' ? null : camera === null ? (
          <>
            <Text>This build of the app has no scanner.</Text>
            <Text variant="secondary">
              Scan the code with the phone&apos;s own camera instead, or copy the link the host prints and paste it where the
              address goes.
            </Text>
            <View style={styles.grow} />
            <SetupButton label="Back" onPress={leave} />
          </>
        ) : (
          <Scanner camera={camera} onLeave={leave} />
        )}
      </View>
    </View>
  )
}

function Scanner({ camera, onLeave }: { camera: CameraModule; onLeave: () => void }) {
  const theme = useTheme()
  const [permission, requestPermission] = camera.useCameraPermissions()
  const [unusable, setUnusable] = useState(false)
  // The camera reports the same code many times a second. One hand-over.
  const handed = useRef(false)

  // Asked on arrival: opening a scanner is the person asking for the camera.
  // Only the first time, which is the only time the system will show its
  // prompt; after a refusal the button below leads to Settings.
  const asked = useRef(false)

  useEffect(() => {
    if (!permission || permission.granted || !permission.canAskAgain || asked.current) return

    asked.current = true
    void requestPermission()
  }, [permission, requestPermission])

  if (!permission) return null

  if (!permission.granted) {
    return (
      <>
        <Text>The scanner needs the camera.</Text>
        <Text variant="secondary">It is used to read the code on your host&apos;s screen, and for nothing else here.</Text>
        <View style={styles.grow} />
        <SetupButton
          label={permission.canAskAgain ? 'Allow the camera' : 'Open Settings'}
          onPress={() => (permission.canAskAgain ? void requestPermission() : void Linking.openSettings())}
        />
      </>
    )
  }

  const onScanned = ({ data }: { data: string }) => {
    if (handed.current) return

    const pairing = parsePairingLink(data)

    if (!pairing) {
      // Some other QR code. Say so and keep looking: the right one may be
      // next to it.
      setUnusable(true)

      return
    }

    handed.current = true
    router.replace({
      pathname: '/pair',
      params: { h: pairing.host, p: pairing.door.slice(pairing.door.lastIndexOf(':') + 1), c: pairing.code }
    } as never)
  }

  const { CameraView } = camera

  return (
    <>
      <View style={[styles.frame, { borderColor: theme.color.gray400 }]}>
        <CameraView
          style={StyleSheet.absoluteFill}
          facing="back"
          barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
          onBarcodeScanned={onScanned}
        />
      </View>
      <Text variant="secondary">
        {unusable
          ? 'That is not a pairing code. Point the camera at the one `polyflow-host pair-phone` shows.'
          : 'On your host, run `polyflow-host pair-phone` and point the camera at the code it shows.'}
      </Text>
      <View style={styles.grow} />
      <SetupButton label="Cancel" onPress={onLeave} />
    </>
  )
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  body: { flex: 1, paddingHorizontal: 20, gap: 16 },
  grow: { flex: 1 },
  frame: { aspectRatio: 1, borderRadius: 20, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' }
})
