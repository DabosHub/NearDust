import type { CSSProperties } from 'react'

interface NearDustLogoProps {
  size?: number
  animated?: boolean
  className?: string
}

export function NearDustLogo({ size = 32, animated = false, className = '' }: NearDustLogoProps) {
  const classes = ['neardust-logo', animated && 'neardust-logo-animated', className].filter(Boolean).join(' ')

  return (
    <span
      className={classes}
      style={{ '--neardust-logo-size': `${size}px` } as CSSProperties}
      aria-hidden="true"
    >
      <img src="/neardust-app-icon.png" alt="" draggable="false" />
    </span>
  )
}
