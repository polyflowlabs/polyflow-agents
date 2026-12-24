/**
 * A hand-off waiting on the person, as server state (§7.22).
 *
 * Asked for rather than pushed: the host's tool call is blocked inside a
 * plugin, which has no way onto the session's event stream, so the open chat
 * asks the plugin's route while a turn is running. How often is decided in
 * the domain (`handoffPollInterval`); this file is the query around it.
 */

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'

import {
  type AgentBackend,
  type HandoffDecision,
  type HandoffRequest,
  handoffPollInterval,
  handoffsRefused,
  type SessionId
} from '@/domain'

export const handoffsKey = (scope: string, sessionId: SessionId) => ['agent', scope, 'handoffs', sessionId] as const

/** Whether this backend kind has hand-offs at all. */
export function supportsHandoff(backend: AgentBackend | null): boolean {
  return backend?.capabilities.handoff === true
}

export function useHandoff(scope: string, backend: AgentBackend | null, sessionId: SessionId, turnActive: boolean) {
  const queryClient = useQueryClient()
  const queryKey = handoffsKey(scope, sessionId)

  const query = useQuery<HandoffRequest[]>({
    queryKey,
    enabled: supportsHandoff(backend),
    queryFn: () => backend!.listHandoffs(sessionId),
    // What is waiting is only true now: a card drawn from a minute-old
    // answer may be about a hand-off that has since run out.
    staleTime: 0,
    gcTime: 0,
    retry: (count, error) => !handoffsRefused(error) && count < 1,
    refetchInterval: current =>
      handoffPollInterval({
        turnActive,
        waiting: (current.state.data?.length ?? 0) > 0,
        refused: handoffsRefused(current.state.error)
      })
  })

  const respond = useMutation({
    mutationFn: async ({ request, decision }: { request: HandoffRequest; decision: HandoffDecision }): Promise<void> => {
      if (!backend) throw new Error('Not connected')

      await backend.respondToHandoff(request, decision)
    },
    // Taken or refused, the card as drawn is over: the host is asked what is
    // waiting now, and a refusal (answered elsewhere, out of time, a text
    // that changed) is shown by `respond.error` until then.
    onSuccess: (_result, { request }) =>
      queryClient.setQueryData<HandoffRequest[]>(queryKey, current => current?.filter(candidate => candidate.id !== request.id)),
    onSettled: () => void queryClient.invalidateQueries({ queryKey })
  })

  return {
    /** The oldest one waiting in this session, or null. One tool call waits at a time. */
    request: query.data?.[0] ?? null,
    respond
  }
}
