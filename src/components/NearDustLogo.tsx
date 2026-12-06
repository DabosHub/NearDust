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
      <svg viewBox="0 0 48 48" fill="none" xmlns="http://www.w3.org/2000/svg">
        <path d="M10 7L34 31" stroke="#00EC97" strokeWidth="4.5" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M29.5 24.5L35.5 30.5" stroke="#00C47D" strokeWidth="5.5" strokeLinecap="round" strokeLinejoin="round" />
        <path d="M29 27L42 40L38.5 44L25 31.5L29 27Z" fill="#00EC97" />
        <path d="M29 32L25 39M33 36L29.5 43M37 40L35 45M41 42L40.5 46" stroke="#00C47D" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  )
}
