import { ArrowDownToLine, CircleHelp } from 'lucide-react'
import { formatAmount, formatUsd, reasonLabel } from '../lib/format'
import { CHAIN_META, isRetryable, isViable, type TokenAssessment } from '../types/dust'
import { NearDustLogo } from './NearDustLogo'

interface DustCardProps {
  assessment: TokenAssessment
  checked: boolean
  disabled?: boolean
  onToggle: () => void
}

export function DustCard({ assessment, checked, disabled = false, onToggle }: DustCardProps) {
  const { token } = assessment
  const viable = isViable(assessment)
  const retryable = isRetryable(assessment)

  return (
    <article className={`dust-card${checked ? ' is-selected' : ''}${!viable ? ' is-muted' : ''}`}>
      <button
        className="token-select"
        type="button"
        aria-label={`${checked ? 'Deselect' : 'Select'} ${token.symbol} on ${CHAIN_META[token.chain].label}`}
        aria-pressed={checked}
        disabled={!viable || disabled}
        onClick={onToggle}
      >
        <span className={`selection-mark${checked ? ' checked' : ''}`} aria-hidden="true">
          {checked ? '✓' : ''}
        </span>
      </button>

      <div className="token-identity">
        <div className="token-logo" aria-hidden="true">
          {token.logoUri ? (
            <img src={token.logoUri} alt="" loading="lazy" referrerPolicy="no-referrer" />
          ) : (
            <span>{token.symbol.slice(0, 1).toUpperCase()}</span>
          )}
        </div>
        <div className="token-name">
          <strong>{token.symbol}</strong>
          <span>{CHAIN_META[token.chain].label}</span>
        </div>
      </div>

      <div className="token-balance">
        <strong className="font-mono tabular-nums">{formatAmount(token.amount)}</strong>
        <span className="font-mono tabular-nums">{token.usdValue === null ? '—' : formatUsd(token.usdValue, true)}</span>
      </div>

      <div className="token-assessment">
        {assessment.quoteState === 'quoting' || assessment.quoteState === 'pending' ? (
          <span className="status-pill status-loading">
            <NearDustLogo size={18} animated />
            {assessment.quoteState === 'quoting' ? 'Getting quote' : 'Checking'}
          </span>
        ) : viable && assessment.quote ? (
          <span className="net-estimate">
            <ArrowDownToLine size={14} />
            <span className="font-mono tabular-nums">~{formatAmount(assessment.quote.netUsdc, 4)} USDC</span>
          </span>
        ) : retryable ? (
          <span className="status-pill status-warning">
            <CircleHelp size={13} />
            Quote unavailable
          </span>
        ) : (
          <span className="status-pill status-blocked">
            {assessment.reasons[0] ? reasonLabel(assessment.reasons[0], token.chain) : 'Not available'}
          </span>
        )}
        {assessment.note && <small className="assessment-note">{assessment.note}</small>}
      </div>
    </article>
  )
}

export function DustCardSkeleton() {
  return (
    <div className="dust-card skeleton-card" aria-hidden="true">
      <span className="skeleton skeleton-check" />
      <span className="skeleton skeleton-identity" />
      <span className="skeleton skeleton-balance" />
      <span className="skeleton skeleton-status" />
    </div>
  )
}
