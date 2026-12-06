import { useStore, type DiagnosisCheck } from '../store'
import './diagnosis.css'

/**
 * The PC health check, as a report.
 *
 * He says the headline; this holds the rest, so a dozen checks do not have to
 * be recited. Problems first, then things to look at, then what is fine. Like
 * the other overlays it swallows the keyboard while it is up, so Space does
 * not start a conversation behind it.
 */

const LABEL: Record<DiagnosisCheck['status'], string> = {
  bad: 'Problem',
  warn: 'Look at',
  ok: 'Checked',
  unavailable: 'Unavailable',
}

function Check({ check }: { check: DiagnosisCheck }) {
  return (
    <li className="dx-check" data-status={check.status}>
      <h3>
        <b />
        {check.title}
      </h3>
      <p>{check.summary}</p>
      {check.detail && <p className="dx-detail">{check.detail}</p>}
      <span className="dx-tag">{LABEL[check.status]}</span>
    </li>
  )
}

export function DiagnosisBox() {
  const diagnosis = useStore((s) => s.diagnosis)
  if (!diagnosis) return null
  const close = () => useStore.getState().setDiagnosis(null)
  const { report, running } = diagnosis

  const attention = report?.checks.filter((c) => c.status === 'bad' || c.status === 'warn') ?? []
  const rest = report?.checks.filter((c) => c.status === 'ok' || c.status === 'unavailable') ?? []
  const tone = !report ? 'run' : report.counts.bad ? 'bad' : report.counts.warn ? 'warn' : 'ok'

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
      <section className="am dx" role="dialog" aria-modal="true" aria-label="Computer diagnosis" data-tone={tone}>
        <header className="am-head">
          <span className="am-bar" />
          <h2>Diagnose computer</h2>
          <span className="am-count">
            {report ? new Date(report.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : 'Running'}
          </span>
          <button type="button" className="am-close dx-x" onClick={close} aria-label="Close" title="Close (Esc)" autoFocus>
            ×
          </button>
        </header>

        <div className="am-body dx-body">
          {running || !report ? (
            <div className="dx-running">
              <i className="dx-ring" />
              <p>Checking disks, memory, network, protection, updates and the event log…</p>
              <p className="dx-detail">About twenty seconds. Nothing is being changed.</p>
            </div>
          ) : (
            <>
              <div className="dx-top">
                <i className="dx-ring" />
                <div>
                  <span className="dx-kicker">Report</span>
                  <h3 className="dx-headline">{report.headline}</h3>
                </div>
              </div>

              <div className="dx-counts">
                <span data-status="ok">
                  <b>{String(report.counts.ok).padStart(2, '0')}</b> Fine
                </span>
                <span data-status="warn">
                  <b>{String(report.counts.warn).padStart(2, '0')}</b> To look at
                </span>
                <span data-status="bad">
                  <b>{String(report.counts.bad).padStart(2, '0')}</b> Problems
                </span>
                <span data-status="unavailable">
                  <b>{String(report.counts.unavailable).padStart(2, '0')}</b> Unavailable
                </span>
              </div>

              {attention.length > 0 && (
                <>
                  <h4 className="dx-section">Needs attention</h4>
                  <ul className="dx-grid">
                    {attention.map((c) => (
                      <Check key={c.id} check={c} />
                    ))}
                  </ul>
                </>
              )}

              <h4 className="dx-section">Completed checks</h4>
              <ul className="dx-grid">
                {rest.map((c) => (
                  <Check key={c.id} check={c} />
                ))}
              </ul>
            </>
          )}
        </div>

        <footer className="am-foot">
          <span>Read-only · nothing on this PC was changed</span>
          <span>Esc to close · say “diagnose my computer” to run it again</span>
        </footer>
      </section>
    </div>
  )
}
