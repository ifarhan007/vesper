import { useEffect, useState } from 'react'
import { useStore, type Launch as LaunchEvent } from '../store'
import { Icon, type IconName } from './Dashboard'
import './launch.css'

/**
 * The launch card: whatever he opens is seen to come from him.
 *
 * The program itself opens in its own window, which belongs to Windows and the
 * program and cannot be restyled from here. What VESPER can do is make the
 * moment of opening his: a beam from the globe, and a holographic card naming
 * what is coming up, scanned in and out in his blue, while the real window
 * appears behind it.
 */

const SHOW_MS = 2600

const LABEL: Record<LaunchEvent['kind'], string> = {
  app: 'Launching application',
  folder: 'Opening folder',
  website: 'Opening website',
  settings: 'Opening settings',
}
const ICON: Record<LaunchEvent['kind'], IconName> = {
  app: 'core',
  folder: 'files',
  website: 'browser',
  settings: 'settings',
}

/** "https://www.youtube.com/watch?v=..." -> "youtube.com"; "task manager" -> "Task Manager". */
function display(kind: LaunchEvent['kind'], name: string): string {
  if (kind === 'website') {
    try {
      return new URL(/^https?:\/\//i.test(name) ? name : `https://${name}`).hostname.replace(/^www\./, '')
    } catch {
      return name
    }
  }
  return name.replace(/\b\w/g, (c) => c.toUpperCase())
}

export function Launch() {
  const launch = useStore((s) => s.launch)
  const [shown, setShown] = useState<LaunchEvent | null>(null)

  useEffect(() => {
    if (!launch) return
    setShown(launch)
    const id = window.setTimeout(() => setShown((s) => (s?.at === launch.at ? null : s)), SHOW_MS)
    return () => window.clearTimeout(id)
  }, [launch])

  if (!shown) return null
  return (
    <div className="launch" key={shown.at} aria-live="polite">
      <i className="launch-beam" aria-hidden="true" />
      <section className="launch-card">
        <span className="launch-scan" aria-hidden="true" />
        <span className="launch-icon" aria-hidden="true">
          <Icon name={ICON[shown.kind]} />
        </span>
        <span className="launch-text">
          <span className="launch-kicker">{LABEL[shown.kind]}</span>
          <b>{display(shown.kind, shown.name)}</b>
        </span>
        <span className="launch-bar" aria-hidden="true">
          <i />
        </span>
      </section>
    </div>
  )
}
