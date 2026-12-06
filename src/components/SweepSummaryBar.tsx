import { ArrowRight } from 'lucide-react'
import { formatUsd } from '../lib/format'
import { NearDustLogo } from './NearDustLogo'

interface SweepSummaryBarProps {
  count: number
  totalUsd: number
  estimatedUsdc: number
  disabled?: boolean
  busy?: boolean
  onSweep: () => void
}

export function SweepSummaryBar({
  count,
  totalUsd,
  estimatedUsdc,
  disabled = false,
  busy = false,
  onSweep,
}: SweepSummaryBarProps) {
  return (
    <div className="summary-bar">
      <div className="summary-values">
        <span>{count} selected</span>
        <strong className="font-mono tabular-nums">{formatUsd(totalUsd, true)}</strong>
        <small>~{formatUsd(estimatedUsdc, true)} USDC after fees</small>
      </div>
      <button className="button button-primary sweep-button" type="button" disabled={disabled || busy} onClick={onSweep}>
        {busy ? <NearDustLogo size={20} animated /> : <ArrowRight size={17} />}
        {busy ? 'Sweep in progress' : 'Sweep to NEAR'}
      </button>
    </div>
  )
}
