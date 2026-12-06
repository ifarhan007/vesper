import { useStore } from '../store'

/**
 * The owner's yes or no to an administrator command.
 *
 * The bridge will not run anything as administrator until this page answers,
 * and this page only ever answers "approved" from a button a person pressed.
 * Everything else — the request timing out, a second request arriving, the
 * page being closed — is a no. Nothing VESPER hears or reads can press it.
 */

type Answer = (payload: { approved: boolean }) => void

let answer: Answer | null = null
let timer = 0

/** Shorter than the bridge's own wait, so "no" arrives rather than silence. */
const GIVE_UP_MS = 85_000

export function requestApproval(req: { id: string; reason: string; command: string }, reply: Answer) {
  // One at a time. A new request while one is showing declines the old one —
  // the box on screen must always be about the command that will actually run.
  settle(false)
  answer = reply
  useStore.getState().setApproval(req)
  timer = window.setTimeout(() => settle(false), GIVE_UP_MS)
}

export function settle(approved: boolean) {
  clearTimeout(timer)
  const reply = answer
  answer = null
  if (useStore.getState().approval) useStore.getState().setApproval(null)
  reply?.({ approved })
}
