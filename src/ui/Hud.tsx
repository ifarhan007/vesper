import { useEffect } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { useStore, accentFor } from '../store'
import { Dashboard } from './Dashboard'
import { BladeSweep, Blades } from './Blades'
import { Effects } from './Effects'
import { Overlays } from './Overlays'
import { Pointer } from './Pointer'
import { GestureGuide } from './GestureGuide'

/**
 * Everything drawn over the 3D scene.
 *
 * The standing chrome — title bar, instrument panels, the voice panel, the
 * status bar — is the Dashboard. What stays here is what comes and goes on top
 * of it: the tool readout, the blades VESPER opens, one-shot effects, and the
 * gesture overlays.
 *
 * Note what this component does *not* subscribe to: the microphone level. It
 * changes every frame, and the things that follow it (the voice trace, the
 * ring round the microphone) read it from the frame loop instead, so the HUD
 * re-renders when something happens rather than sixty times a second.
 */
export function Hud() {
  const phase = useStore((s) => s.phase)
  const activeTool = useStore((s) => s.activeTool)
  const gestures = useStore((s) => s.gestures)
  const looking = useStore((s) => s.looking)
  const ui = useStore((s) => s.ui)

  // accentFor folds VESPER's overrides in over the phase colour, so one
  // variable on the root carries a theme change into every .hud-* rule without
  // a single component knowing a theme exists.
  const colour = accentFor(phase, ui)

  useEffect(() => {
    // The ground has to be set on the document, not painted here: the HUD sits
    // above the 3D scene, so a background drawn inside it would cover the
    // reactor rather than sit behind it. --bg is what html, body, #root and the
    // boot screen all pin themselves to.
    const root = document.documentElement
    if (ui.background) root.style.setProperty('--bg', ui.background)
    else root.style.removeProperty('--bg')
  }, [ui.background])

  return (
    <div className="hud" data-phase={phase} style={{ ['--accent' as string]: colour }}>
      {/* First in the tree on purpose. Everything after it is positioned with
          `z-index: auto`, so paint order is document order and the sweep stays
          behind the panels without a z-index war. */}
      <BladeSweep />

      <Dashboard />

      <AnimatePresence>
        {activeTool && ui.chrome.toolBadge && (
          <motion.div
            className="tool-badge"
            // Anchored under the title bar, in its own band, where it can never
            // collide with the voice trace or a panel. Framer owns `transform`
            // on an animated element, so the centring (x: -50%) lives in these
            // props, not the stylesheet.
            initial={{ opacity: 0, x: '-50%', y: -8, filter: 'blur(6px)' }}
            animate={{ opacity: 1, x: '-50%', y: 0, filter: 'blur(0px)' }}
            exit={{ opacity: 0, x: '-50%', y: -8, filter: 'blur(6px)' }}
            transition={{ type: 'spring', stiffness: 300, damping: 26 }}
          >
            <span className="tool-kicker">
              <span className="spinner" />
              accessing
            </span>
            <span className="tool-name">{activeTool.replace(/[_-]/g, ' ')}</span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* The one surface for anything VESPER shows you. Panels.tsx is unmounted
          rather than deleted so the design system it documents stays findable. */}
      <Blades />

      {/* Last, so a flash or a tear reads as being on the glass rather than
          underneath the chrome. It is pointer-events: none and unmounts the
          instant it finishes. */}
      <Effects />

      {/* The app menu and the administrator approval box: over everything
          that is merely shown, under the pointer that aims at them. */}
      <Overlays />

      {/* Above even the effects: the reticle shows where a press will land, and
          a press that lands under a flourish is a press you cannot aim. */}
      <Pointer />
      {(gestures || looking) && (
        <div className="hands-live">
          {looking ? `LOOKING — ${looking.toUpperCase()}` : 'CAMERA ON · G TO STOP'}
        </div>
      )}
      <GestureGuide live={gestures} />
    </div>
  )
}
