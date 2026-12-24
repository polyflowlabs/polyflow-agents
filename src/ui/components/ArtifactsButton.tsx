import { StyleSheet, View } from 'react-native'

import { useTheme } from '../ThemeProvider'
import { IconButton } from './IconButton'
import { Text } from './Text'

/**
 * What a conversation or a project has produced, one tap away.
 *
 * The count is on the button so it says whether there is anything behind it
 * before you tap. Absent at zero rather than "0": an empty badge is noise on
 * every chat that made nothing.
 */
export function ArtifactsButton({
  count,
  of,
  edge = 'right',
  onPress
}: {
  count: number
  /** What the artifacts are from, for the label: "this session", "this project". */
  of: string
  edge?: 'right' | 'none'
  onPress: () => void
}) {
  const theme = useTheme()

  return (
    <View>
      <IconButton
        name="box-archive"
        accessibilityLabel={count ? `${count} artifacts from ${of}` : `Artifacts from ${of}`}
        edge={edge}
        outlined
        onPress={onPress}
      />
      {count > 0 ? (
        <View
          pointerEvents="none"
          style={[styles.badge, edge === 'none' ? styles.badgeInset : null, { backgroundColor: theme.color.secondary, borderColor: theme.color.bg }]}
        >
          <Text variant="tabLabel" color={theme.color.onAccent}>
            {count > 99 ? '99+' : String(count)}
          </Text>
        </View>
      ) : null}
    </View>
  )
}

const styles = StyleSheet.create({
  badge: {
    position: 'absolute',
    top: -2,
    right: -4,
    minWidth: 18,
    height: 18,
    paddingHorizontal: 4,
    borderRadius: 9,
    borderWidth: 2,
    alignItems: 'center',
    justifyContent: 'center'
  },
  // Not on the trailing edge, the button keeps its whole 44px slot, and the
  // ring's rim is 2px further in.
  badgeInset: { right: -2 }
})
