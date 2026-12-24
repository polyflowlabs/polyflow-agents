import { useLocalSearchParams } from 'expo-router'

import { useAgentScopedRoute } from '@/state/agent-scope'
import { withAgent } from '@/ui/components/AgentGate'
import { ChatView } from '@/ui/components/ChatView'

/**
 * One session, by id — where History, search and a notification tap land.
 *
 * The conversation itself is `ChatView`, which home also shows for the current
 * project (§7.21). What is the route's own is the address: the id in the path,
 * and what happens to it when the agent changes.
 */
function ChatScreen() {
  const { id } = useLocalSearchParams<{ id: string }>()

  /**
   * Whether the agent moved on under this session.
   *
   * The id in the route only resolves against the agent it was opened for
   * (§5.2), so once the selection changes this screen is holding an address
   * nobody can look up. The view stops reading, and the hook steps the screen
   * off the stack as soon as it is the one in front of you.
   */
  const stale = useAgentScopedRoute()

  return <ChatView sessionId={id} stale={stale} />
}

export default withAgent(ChatScreen)
