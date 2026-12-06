import { useEffect, useMemo, useState } from 'react'
import { useStore } from '../store'
import { BRIDGE_HTTP_URL } from '../config'
import { pc } from '../lib/pc'
import './processlist.css'

/**
 * Every process, from Active Processes' "View all".
 *
 * Grouped by program, heaviest first, refreshed every few seconds while open.
 * Windows' own background parts are hidden unless asked for. It only shows:
 * ending a program stays in Task Manager, one press away at the bottom, where
 * Windows asks about unsaved work.
 */

type Proc = { name: string; image: string; count: number; mb: number; background: boolean }

function size(mb: number): string {
  return mb >= 1024 ? `${(mb / 1024).toFixed(mb >= 10240 ? 0 : 1)} GB` : `${mb} MB`
}

export function ProcessList() {
  const open = useStore((s) => s.processesOpen)
  const [list, setList] = useState<Proc[] | null>(null)
  const [query, setQuery] = useState('')
  const [all, setAll] = useState(false)

  useEffect(() => {
    if (!open) return
    let gone = false
    const load = async () => {
      try {
        const res = await fetch(`${BRIDGE_HTTP_URL}/processes`, { cache: 'no-store', signal: AbortSignal.timeout(15000) })
        const body = (await res.json()) as { processes?: Proc[] }
        if (!gone) setList(body.processes ?? [])
      } catch {
        if (!gone) setList((l) => l ?? [])
      }
    }
    void load()
    const id = window.setInterval(load, 4000)
    return () => {
      gone = true
      window.clearInterval(id)
    }
  }, [open])

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    return (list ?? []).filter(
      (p) => (all || !p.background) && (!q || p.name.toLowerCase().includes(q) || p.image.toLowerCase().includes(q)),
    )
  }, [list, query, all])

  if (!open) return null
  const close = () => useStore.getState().setProcessesOpen(false)
  const peak = Math.max(1, ...shown.map((p) => p.mb))
  const total = shown.reduce((n, p) => n + p.mb, 0)

  return (
    <div
      className="ov-veil"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close()
      }}
      onKeyDown={(e) => {
        e.stopPropagation()
        if (e.key === 'Escape') close()
      }}
    >
      <section className="am pl" role="dialog" aria-modal="true" aria-label="All processes">
        <header className="am-head">
          <span className="am-bar" />
          <h2>Active Processes</h2>
          <span className="am-count">
            {list ? `${shown.length} programs · ${size(total)}` : 'Reading'}
          </span>
          <form className="am-search pl-search" onSubmit={(e) => e.preventDefault()}>
            <span aria-hidden="true">&gt;</span>
            <input
              autoFocus
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search a program"
              aria-label="Search processes"
              spellCheck={false}
              autoComplete="off"
              maxLength={40}
            />
          </form>
          <button type="button" className="am-close" onClick={close} aria-label="Close" title="Close (Esc)">
            ×
          </button>
        </header>

        <div className="pl-tools">
          <label>
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
            Show Windows background processes
          </label>
        </div>

        <div className="am-body pl-body">
          {list === null ? (
            <p className="am-note">Reading what is running…</p>
          ) : shown.length === 0 ? (
            <p className="am-note">{query ? `Nothing running matches “${query}”.` : 'Nothing to show.'}</p>
          ) : (
            <ul className="pl-list">
              {shown.map((p) => (
                <li key={p.image} data-bg={p.background ? '1' : '0'}>
                  <span className="pl-letter" aria-hidden="true">
                    {p.name.charAt(0).toUpperCase()}
                  </span>
                  <span className="pl-name">
                    <b>{p.name}</b>
                    <span>
                      {p.image}.exe · {p.count} process{p.count === 1 ? '' : 'es'}
                    </span>
                  </span>
                  <span className="pl-bar" aria-hidden="true">
                    <i style={{ width: `${Math.max(2, (100 * p.mb) / peak)}%` }} />
                  </span>
                  <span className="pl-mb">{size(p.mb)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>

        <footer className="am-foot pl-foot">
          <span>Memory in use · updates every few seconds</span>
          <button
            type="button"
            className="pl-tm"
            onClick={(e) => {
              e.currentTarget.blur()
              void pc('app', 'task manager')
            }}
          >
            Open Task Manager
          </button>
        </footer>
      </section>
    </div>
  )
}
