/**
 * Things the dashboard's buttons can ask the conversation to do.
 *
 * The turn machinery — the speaker, the turn counter, the idle timer — lives
 * inside App, and it has to: all of it is refs that only make sense together.
 * But a button three components away still needs to say "start listening" or
 * "ask him this". Rather than thread callbacks down through the HUD, App
 * registers its handlers here once and anything may call them. Before App has
 * mounted, or after it has gone, every call is a harmless no-op.
 */
export type Actions = {
  /** Put a question to VESPER as though it had been spoken. */
  ask: (text: string) => void
  /** Open the microphone for a turn — the same thing the space bar does. */
  talk: () => void
  /** Stop whatever he is doing and drop back to standby. */
  standDown: () => void
}

let bound: Actions | null = null

export function bindActions(next: Actions | null): void {
  bound = next
}

export const actions: Actions = {
  ask: (text) => bound?.ask(text),
  talk: () => bound?.talk(),
  standDown: () => bound?.standDown(),
}

/** The diagnostics panel owns its own open state; this is how a button reaches it. */
export const DIAGNOSTICS_EVENT = 'vesper:diagnostics'

export function toggleDiagnostics(): void {
  window.dispatchEvent(new Event(DIAGNOSTICS_EVENT))
}
