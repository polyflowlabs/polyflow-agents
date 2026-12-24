/**
 * The UI runtime an app loads as `polyflow-ui.js` (`docs/artifacts.md` §8.7).
 *
 * One classic script, built by `scripts/build-app-ui.mjs`: React, ReactDOM,
 * the Polyflow component library and `htm`, handed to the page as globals.
 * An app has no build step and no modules (its pages are opened from disk),
 * so everything it needs has to be on `window` by the time its own script
 * runs.
 *
 * Nothing here is trusted by the phone. It runs inside the app's sealed page
 * like any script the agent wrote, and can do only what such a script can.
 */

/* global __APP_UI_VERSION__, __APP_UI_VERSIONS__ -- written in by the build */

import * as React from 'react'
import { createPortal, flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import htm from 'htm'
import * as PolyflowUI from '@polyflowrobotics/ui-components'

import * as PolyflowIcons from './icons.mjs'

const html = htm.bind(React.createElement)
const root = document.documentElement

/**
 * The library's themes are classes on an ancestor (`.theme-dark *`), so the
 * class goes on `<html>` and every element under it, portals included, is
 * themed. The phone says which theme through `data-theme` (the bridge sets
 * it before the page's first byte); a page opened anywhere else falls back
 * to what the system prefers.
 */
function applyTheme() {
  let theme = root.getAttribute('data-theme')

  if (theme !== 'dark' && theme !== 'light') {
    theme = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  }

  root.classList.remove('theme-light', 'theme-dark')
  root.classList.add('theme-' + theme)

  return theme
}

try {
  // The bridge may have been told how the phone looks before there was an
  // element to write it on. Called with nothing, it writes what it was told.
  if (typeof window.__polyflowLook === 'function') window.__polyflowLook()
} catch {}

let theme = applyTheme()
const themeListeners = new Set()

// The bridge says so whenever the phone's look changes.
document.addEventListener('polyflowlook', () => {
  const next = applyTheme()

  if (next === theme) return

  theme = next
  themeListeners.forEach(listener => listener())
})

/** The phone's theme, `'light'` or `'dark'`, re-rendering when it changes. */
function useTheme() {
  return React.useSyncExternalStore(
    listener => {
      themeListeners.add(listener)

      return () => themeListeners.delete(listener)
    },
    () => theme
  )
}

/**
 * Draw a component into the page: `PolyflowApp.mount(App)`.
 *
 * Into `#root` when the page has one, otherwise into a new element at the
 * end of the body. Wrapped in the library's toast provider and container so
 * `useToast` works without the app setting either up.
 */
function mount(Component, target) {
  let element = typeof target === 'string' ? document.querySelector(target) : target

  if (!element) element = document.getElementById('root')

  if (!element) {
    element = document.createElement('div')
    element.id = 'root'
    document.body.appendChild(element)
  }

  const app = createRoot(element)

  app.render(
    React.createElement(
      PolyflowUI.ToastProvider,
      null,
      React.createElement(Component),
      React.createElement(PolyflowUI.ToastContainer, { position: 'bottom-right', direction: 'up' })
    )
  )

  return app
}

/**
 * State the host keeps: `const [value, setValue, ready] = useStored('key', initial)`.
 *
 * Reads `polyflow.storage` once, then writes every change back. `ready` is
 * false until the stored value has arrived, so a page can hold off drawing
 * the initial value as if it were the real one. A failed read or write
 * leaves the state as it is in the page; the app still works, unsaved.
 */
function useStored(key, initial) {
  const [value, setValue] = React.useState(initial)
  const [ready, setReady] = React.useState(false)
  const current = React.useRef(value)

  current.current = value

  React.useEffect(() => {
    let live = true
    const storage = window.polyflow && window.polyflow.storage

    if (!storage) {
      setReady(true)

      return undefined
    }

    storage.get(key).then(
      stored => {
        if (!live) return
        if (stored !== null && stored !== undefined) setValue(stored)
        setReady(true)
      },
      () => live && setReady(true)
    )

    return () => {
      live = false
    }
  }, [key])

  const set = React.useCallback(
    next => {
      const resolved = typeof next === 'function' ? next(current.current) : next

      current.current = resolved
      setValue(resolved)

      const storage = window.polyflow && window.polyflow.storage

      if (storage) storage.set(key, resolved).catch(() => undefined)
    },
    [key]
  )

  return [value, set, ready]
}

/**
 * What the library's `Modal` takes as `state`: `{ isOpen, open, close, toggle, setOpen }`.
 * The package does not export the hook that makes one.
 */
function useOverlayState(initiallyOpen) {
  const [isOpen, setOpen] = React.useState(Boolean(initiallyOpen))

  return React.useMemo(
    () => ({ isOpen, setOpen, open: () => setOpen(true), close: () => setOpen(false), toggle: () => setOpen(open => !open) }),
    [isOpen]
  )
}

/** `const toast = useToast(); toast({ title, description?, variant?, delay? })`. */
function useToast() {
  return React.useContext(PolyflowUI.ToastContext).createToast
}

const PolyflowApp = Object.freeze({
  version: __APP_UI_VERSION__,
  versions: __APP_UI_VERSIONS__,
  mount,
  useStored,
  useOverlayState,
  useToast,
  useTheme
})

window.React = React
window.ReactDOM = Object.freeze({ createRoot, createPortal, flushSync })
window.PolyflowUI = PolyflowUI
window.PolyflowIcons = PolyflowIcons
window.PolyflowApp = PolyflowApp
window.html = html
