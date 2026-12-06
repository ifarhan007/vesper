import { BACKEND, BRIDGE_HTTP_URL } from '../config'
import { useStore } from '../store'

/**
 * The dashboard's hands on the computer.
 *
 * A page cannot open a program or lock a screen, so these go to the bridge,
 * which can (bridge/pc.mjs) — and only does when the owner of the machine has
 * set VESPER_PC_CONTROL=1. The set of actions is fixed on that side; this is
 * just the messenger.
 */
export type PcKind = 'app' | 'folder' | 'website' | 'settings' | 'volume' | 'power' | 'window'

export type PcResult = { ok: boolean; message: string }

export type InstalledApp = { name: string; icon: string | null; game?: boolean }

/** Every installed application, for the app menu. Empty if it cannot be read. */
export async function installedApps(): Promise<InstalledApp[]> {
  if (BACKEND !== 'bridge') return []
  try {
    const res = await fetch(`${BRIDGE_HTTP_URL}/apps`, { signal: AbortSignal.timeout(25000) })
    const body = (await res.json()) as { apps?: InstalledApp[] }
    return body.apps ?? []
  } catch {
    return []
  }
}

export type PhoneLink = {
  enabled: boolean
  /** Whether Tailscale is installed, and signed in and connected. */
  installed: boolean
  online: boolean
  /** What to type into the phone app: this PC's private-network addresses. */
  addresses: string[]
  /** Whether the secure (https) address was asked for, and whether Tailscale is serving it. */
  secure?: boolean
  secureReady?: boolean
  devices: { id: string; name: string; paired: number; seen: number }[]
  /** Present only after asking for a new pairing code. */
  code?: string
  expires?: number
}

/** The phone link: `pair` mints a new code, `revoke` removes a device. */
export async function phoneLink(action: 'status' | 'pair' | 'revoke', id?: string): Promise<PhoneLink | null> {
  if (BACKEND !== 'bridge') return null
  try {
    const res = await fetch(`${BRIDGE_HTTP_URL}/remote/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
      signal: AbortSignal.timeout(25000),
    })
    return (await res.json()) as PhoneLink
  } catch {
    return null
  }
}

export const appIconUrl =(id: string) => `${BRIDGE_HTTP_URL}/appicon?id=${id}`

export async function pc(kind: PcKind, value: string, extra?: number | string): Promise<PcResult> {
  if (BACKEND !== 'bridge') {
    return report({ ok: false, message: 'PC control needs the bridge running.' })
  }
  try {
    const res = await fetch(`${BRIDGE_HTTP_URL}/pc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind, value, extra }),
      signal: AbortSignal.timeout(12000),
    })
    const result = (await res.json()) as PcResult
    // The dashboard's own buttons get the same launch card as his tools do.
    if (result.ok && (kind === 'app' || kind === 'folder' || kind === 'website' || kind === 'settings')) {
      useStore.getState().showLaunch(kind, value)
    }
    return report(result)
  } catch {
    return report({ ok: false, message: 'The bridge did not answer.' })
  }
}

/** A failure belongs where the user is already looking: the status bar. */
function report(result: PcResult): PcResult {
  useStore.getState().setError(result.ok ? null : result.message)
  return result
}
