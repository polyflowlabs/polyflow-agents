/**
 * What the person has allowed each app to reach, kept on this phone
 * (`docs/artifacts.md` §8.3).
 *
 * Device-local on purpose. The host stores what an app *asks* for; the
 * answer is the person's, given on the phone the app runs on, and a host
 * (or an agent with a way to write to it) that could store "allowed" would
 * be an app granting itself the network. The rules live in
 * `apps/grants.ts`; this is only where they are kept.
 */

import AsyncStorage from '@react-native-async-storage/async-storage'
import { create } from 'zustand'

import { parseAppGrants, withDecision, withoutApp, type AppGrants } from '@/apps/grants'

const STORAGE_KEY = 'app-grants/v1'

interface AppGrantsState {
  grants: AppGrants
  hydrated: boolean
  hydrate: () => Promise<void>
  decide: (agentId: string, appId: string, decision: { allowed: readonly string[]; refused: readonly string[] }) => void
  forget: (agentId: string, appId: string) => void
}

export const useAppGrants = create<AppGrantsState>((set, get) => {
  const save = (grants: AppGrants) => {
    set({ grants })
    void AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(grants)).catch(() => {})
  }

  return {
    grants: {},
    hydrated: false,

    async hydrate() {
      if (get().hydrated) return

      try {
        const raw = await AsyncStorage.getItem(STORAGE_KEY)

        if (raw) set({ grants: parseAppGrants(JSON.parse(raw)) })
      } catch {
        // Unreadable answers are no answers: every domain is asked about again.
      }

      set({ hydrated: true })
    },

    decide(agentId, appId, decision) {
      save(withDecision(get().grants, agentId, appId, decision))
    },

    forget(agentId, appId) {
      const next = withoutApp(get().grants, agentId, appId)

      if (next !== get().grants) save(next)
    }
  }
})
