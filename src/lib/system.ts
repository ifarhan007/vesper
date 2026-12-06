import { useEffect, useState } from 'react'
import { BACKEND, BRIDGE_HTTP_URL } from '../config'

/**
 * Live machine telemetry for the dashboard, polled from the bridge.
 *
 * A page cannot measure the computer it runs on, so the bridge does (see
 * bridge/system.mjs) and this asks it every couple of seconds. The same poll
 * doubles as the link indicator: if the bridge answers, the brain is
 * reachable; if it does not, the dashboard says so instead of freezing on the
 * last good numbers as though nothing were wrong.
 */

export type SystemStats = {
  /** Percentages, 0..100. null when the platform cannot report one. */
  cpu: number | null
  mem: number | null
  disk: number | null
  /** Bytes per second. */
  net: { down: number; up: number } | null
  /** Heaviest applications, largest first. */
  procs: { name: string; mb: number }[]
  /** Seconds since the machine started. */
  uptime?: number
  /** Degrees C from LibreHardwareMonitor, when it is running. */
  temp?: { cpu: number | null; gpu: number | null } | null
  /** Installed and free memory, in megabytes. */
  memTotal?: number
  memFree?: number
  /** Whether administrator commands may be requested (VESPER_ADMIN=1). */
  admin?: boolean
  /** Whether the phone gateway is running (VESPER_REMOTE=1). */
  remote?: boolean
  /** Whether the bridge will act on the machine (VESPER_PC_CONTROL=1). */
  pc?: boolean
}

export type SystemFeed = {
  stats: SystemStats | null
  /** Whether the last poll reached the bridge. */
  online: boolean
  /** Recent network throughput (bytes/s, down + up), oldest first. */
  traffic: number[]
}

const POLL_MS = 2000
const HISTORY = 44

export function useSystem(active: boolean): SystemFeed {
  const [feed, setFeed] = useState<SystemFeed>({ stats: null, online: false, traffic: [] })

  useEffect(() => {
    if (!active) return

    // Direct mode has no bridge to measure anything. The link then simply
    // means "the browser thinks it has a network".
    if (BACKEND !== 'bridge') {
      const sync = () => setFeed((f) => ({ ...f, online: navigator.onLine }))
      sync()
      window.addEventListener('online', sync)
      window.addEventListener('offline', sync)
      return () => {
        window.removeEventListener('online', sync)
        window.removeEventListener('offline', sync)
      }
    }

    let gone = false
    let busy = false

    const poll = async () => {
      // A hidden tab has nobody looking at the gauges.
      if (busy || document.hidden) return
      busy = true
      try {
        const res = await fetch(`${BRIDGE_HTTP_URL}/system`, {
          signal: AbortSignal.timeout(POLL_MS - 200),
        })
        if (!res.ok) throw new Error(String(res.status))
        const stats = (await res.json()) as SystemStats
        if (gone) return
        setFeed((f) => ({
          stats,
          online: true,
          traffic: stats.net
            ? [...f.traffic, stats.net.down + stats.net.up].slice(-HISTORY)
            : f.traffic,
        }))
      } catch {
        if (!gone) setFeed((f) => (f.online ? { ...f, online: false } : f))
      } finally {
        busy = false
      }
    }

    void poll()
    const id = setInterval(() => void poll(), POLL_MS)
    return () => {
      gone = true
      clearInterval(id)
    }
  }, [active])

  return feed
}

/** 300 -> "0.3 KB/s", 2_400_000 -> "2.3 MB/s". */
export function formatRate(bytesPerSecond: number): string {
  const kb = bytesPerSecond / 1024
  if (kb < 1000) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB/s`
  const mb = kb / 1024
  return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB/s`
}
