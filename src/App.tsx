import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowUpRight, Check, ChevronDown, CircleAlert, ExternalLink, RefreshCw, ShieldCheck, Wallet, X } from 'lucide-react'
import { config } from './config'
import { DustCard, DustCardSkeleton } from './components/DustCard'
import { NearDustLogo } from './components/NearDustLogo'
import { SweepSummaryBar } from './components/SweepSummaryBar'
import { formatAmount, formatUnits, truncateAddress } from './lib/format'
import {
  connectHotWallet,
  isHotWalletInjected,
  sendEvmTransaction,
  sendNearTransactions,
  sendSolanaTransaction,
  sendTonTransaction,
  subscribeHotWallet,
  type HotSession,
} from './services/hotWallet'
import { assessTokens } from './services/assessor'
import { invalidateBalances, scanBalances, type ScanResult } from './services/balanceScanner'
import {
  createDepositPayload,
  requestDepositQuote,
  resolveDestinationAsset,
  submitDepositTx,
  waitForSwap,
  type QuoteInput,
} from './services/intentsService'
import { CHAIN_META, CHAINS, isViable, type ChainScanState, type SweepProgressItem, type TokenAssessment } from './types/dust'
import './App.css'

const EMPTY_ASSESSMENTS: TokenAssessment[] = []

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : 'Something went wrong. Please try again.'
}

function App() {
  const [walletInjected, setWalletInjected] = useState<boolean | null>(null)
  const [session, setSession] = useState<HotSession | null>(null)
  const [connectionBusy, setConnectionBusy] = useState(false)
  const [connectionStep, setConnectionStep] = useState('')
  const [scanBusy, setScanBusy] = useState(false)
  const [scanResult, setScanResult] = useState<ScanResult | null>(null)
  const [assessments, setAssessments] = useState<TokenAssessment[]>(EMPTY_ASSESSMENTS)
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set())
  const [selectionTouched, setSelectionTouched] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [sweepBusy, setSweepBusy] = useState(false)
  const [progress, setProgress] = useState<SweepProgressItem[]>([])
  const [quoteConfirmation, setQuoteConfirmation] = useState<{ resolve: (confirmed: boolean) => void } | null>(null)
  const [drawerOpen, setDrawerOpen] = useState(false)
  const connectionAbort = useRef<AbortController | null>(null)
  const scanAbort = useRef<AbortController | null>(null)

  useEffect(() => {
    let active = true
    isHotWalletInjected()
      .then((injected) => {
        if (active) setWalletInjected(injected)
      })
      .catch((reason: unknown) => {
        if (active) {
          setWalletInjected(false)
          setError(`Could not check HOT Wallet: ${errorText(reason)}`)
        }
      })
    return () => {
      active = false
      connectionAbort.current?.abort()
      scanAbort.current?.abort()
    }
  }, [])

  const scanWallet = useCallback(async (wallet: HotSession, force = false) => {
    scanAbort.current?.abort()
    const controller = new AbortController()
    scanAbort.current = controller
    setScanBusy(true)
    setError(null)
    setScanResult(null)
    setAssessments([])
    setSelectedIds(new Set())
    setSelectionTouched(false)

    try {
      const result = await scanBalances(wallet.addresses, { force, signal: controller.signal })
      if (controller.signal.aborted) return
      setScanResult(result)

      let destinationAssetId: string | null = null
      try {
        destinationAssetId = (await resolveDestinationAsset()).assetId
      } catch (reason) {
        if (!controller.signal.aborted) setError(`Could not load the NEAR USDC route: ${errorText(reason)}`)
      }

      const assessed = await assessTokens(result.tokens, {
        addresses: wallet.addresses,
        nativePrices: result.nativePrices,
        destinationAssetId,
        signal: controller.signal,
        onUpdate: (assessment) => {
          setAssessments((current) => {
            const index = current.findIndex((item) => item.token.id === assessment.token.id)
            if (index < 0) return [...current, assessment]
            const next = [...current]
            next[index] = assessment
            return next
          })
        },
      })
      if (controller.signal.aborted) return
      setAssessments(assessed)
      if (!selectionTouched) setSelectedIds(new Set(assessed.filter(isViable).map((item) => item.token.id)))
    } catch (reason) {
      if (!controller.signal.aborted) setError(`Could not scan wallet balances: ${errorText(reason)}`)
    } finally {
      if (!controller.signal.aborted) setScanBusy(false)
    }
  }, [selectionTouched])

  useEffect(() => {
    if (!session) return
    let active = true
    let unsubscribe: (() => void) | null = null
    subscribeHotWallet({
      onSignedOut: () => {
        if (!active) return
        setSession(null)
        setScanResult(null)
        setAssessments([])
        setSelectedIds(new Set())
        setError('Wallet disconnected.')
      },
      onAccountsChanged: () => {
        if (!active) return
        scanAbort.current?.abort()
        setSession(null)
        setScanResult(null)
        setAssessments([])
        setSelectedIds(new Set())
        setError('Wallet accounts changed. Reconnect to scan the current accounts.')
      },
    })
      .then((off) => {
        if (active) unsubscribe = off
        else off()
      })
      .catch((reason: unknown) => {
        if (active) setError(`Could not listen for wallet changes: ${errorText(reason)}`)
      })
    return () => {
      active = false
      unsubscribe?.()
    }
  }, [session])

  const viableAssessments = useMemo(() => assessments.filter(isViable), [assessments])
  const selectedAssessments = useMemo(
    () => viableAssessments.filter((item) => selectedIds.has(item.token.id)),
    [selectedIds, viableAssessments],
  )
  const selectedUsd = selectedAssessments.reduce((sum, item) => sum + (item.token.usdValue ?? 0), 0)
  const selectedUsdc = selectedAssessments.reduce((sum, item) => sum + Number(item.quote?.netUsdc ?? 0), 0)

  const handleConnect = async () => {
    setError(null)
    if (!walletInjected) {
      setError('Open NearDust inside HOT Wallet to connect your accounts.')
      return
    }
    const controller = new AbortController()
    connectionAbort.current = controller
    setConnectionBusy(true)
    try {
      const connected = await connectHotWallet(controller.signal, setConnectionStep)
      setSession(connected)
      await scanWallet(connected, true)
    } catch (reason) {
      if (!controller.signal.aborted) setError(`Could not connect HOT Wallet: ${errorText(reason)}`)
    } finally {
      setConnectionBusy(false)
      setConnectionStep('')
    }
  }

  const toggleSelected = (id: string) => {
    setSelectionTouched(true)
    setSelectedIds((current) => {
      const next = new Set(current)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }

  const updateProgress = (tokenId: string, updates: Partial<SweepProgressItem>) => {
    setProgress((current) => current.map((item) => (item.tokenId === tokenId ? { ...item, ...updates } : item)))
  }

  const confirmQuote = () => new Promise<boolean>((resolve) => setQuoteConfirmation({ resolve }))

  const decideQuote = (confirmed: boolean) => {
    quoteConfirmation?.resolve(confirmed)
    setQuoteConfirmation(null)
  }

  const runSweep = async () => {
    if (!session || selectedAssessments.length === 0 || sweepBusy) return
    setError(null)
    setSweepBusy(true)
    setDrawerOpen(true)
    setProgress(
      selectedAssessments.map(({ token }) => ({
        tokenId: token.id,
        step: 'pending',
        quote: null,
        usdc: null,
        txHash: null,
        error: null,
        explorerLinks: [],
      })),
    )

    try {
      const destination = await resolveDestinationAsset()
      for (const assessment of selectedAssessments) {
        const { token } = assessment
        updateProgress(token.id, { step: 'quoting' })
        try {
          if (!token.assetId) throw new Error('This token is no longer supported by NEAR Intents.')
          const quoteInput: QuoteInput = {
            assetId: token.assetId,
            destinationAssetId: destination.assetId,
            amount: assessment.depositRaw,
            recipient: session.addresses.near,
            refundTo: token.ownerAddress,
            decimals: token.decimals,
            symbol: token.symbol,
          }
          const committed = await requestDepositQuote(quoteInput)
          if (committed.deadline && Date.parse(committed.deadline) <= Date.now()) {
            throw new Error('The deposit quote expired before signing. Refresh quotes and try again.')
          }
          updateProgress(token.id, { step: 'awaiting_confirmation', quote: committed.quote })
          if (!(await confirmQuote())) {
            updateProgress(token.id, { step: 'failed', quote: null, error: 'You declined this quote.' })
            continue
          }
          updateProgress(token.id, { quote: null })
          const payload = await createDepositPayload(token, committed, token.ownerAddress)
          updateProgress(token.id, { step: 'awaiting_signature' })

          let txHash = ''
          switch (payload.kind) {
            case 'near':
              txHash = await sendNearTransactions(payload.transactions)
              break
            case 'evm':
              if (token.chain !== 'base' && token.chain !== 'arbitrum') {
                throw new Error('The wallet returned an EVM payload for a non-EVM token.')
              }
              txHash = await sendEvmTransaction(token.chain, token.ownerAddress, payload.transaction)
              break
            case 'solana':
              txHash = await sendSolanaTransaction(payload.transaction)
              break
            case 'ton':
              txHash = await sendTonTransaction(payload.request)
              break
          }
          if (!txHash) throw new Error('The wallet returned no transaction confirmation.')

          const depositLink =
            token.chain === 'ton' ? null : { label: 'Deposit transaction', url: CHAIN_META[token.chain].explorerUrl(txHash) }
          updateProgress(token.id, { step: 'settling', txHash, explorerLinks: depositLink ? [depositLink] : [] })
          await submitDepositTx(committed.depositAddress, txHash, token.chain === 'near' ? token.ownerAddress : undefined)
          const outcome = await waitForSwap(committed.depositAddress, new AbortController().signal)
          if (outcome.status === 'TIMEOUT') {
            updateProgress(token.id, { step: 'failed', error: 'The swap is still settling. Check the transaction link and refresh later.' })
          } else if (outcome.status === 'FAILED' || outcome.status === 'REFUNDED') {
            updateProgress(token.id, {
              step: 'failed',
              error: outcome.reason ?? `Swap ${outcome.status.toLowerCase()}.`,
              explorerLinks: [...(depositLink ? [depositLink] : []), ...outcome.links],
            })
          } else if (outcome.status === 'SUCCESS') {
            updateProgress(token.id, { step: 'done', usdc: outcome.usdc, explorerLinks: [...(depositLink ? [depositLink] : []), ...outcome.links] })
          }
        } catch (reason) {
          updateProgress(token.id, { step: 'failed', error: errorText(reason) })
        }
      }
      invalidateBalances()
    } catch (reason) {
      setError(`Could not start the sweep: ${errorText(reason)}`)
    } finally {
      setSweepBusy(false)
    }
  }

  const chainCounts =
    scanResult?.chains ??
    CHAINS.map((chain): ChainScanState => ({ chain, status: scanBusy ? 'scanning' : 'idle', tokenCount: 0, message: null }))
  const scannedCount = scanResult?.chains.filter((chain) => chain.status === 'done').length ?? 0

  return (
    <main className="app-shell">
      <header className="topbar">
        <a className="brand" href="/" aria-label="NearDust home">
          <NearDustLogo size={32} className="brand-mark" />
          <span>near<span className="brand-accent">dust</span></span>
        </a>
        <div className="topbar-actions">
          {session ? (
            <>
              <span className="wallet-chip"><span className="online-dot" />{truncateAddress(session.addresses.near, 5)}</span>
              <button
                type="button"
                className="icon-button"
                aria-label="Refresh balances"
                title="Refresh balances"
                disabled={scanBusy || sweepBusy}
                onClick={() => void scanWallet(session, true)}
              >
                {scanBusy ? <NearDustLogo size={19} animated /> : <RefreshCw size={17} />}
              </button>
            </>
          ) : (
            <span className="network-chip"><span className="online-dot" />NEAR Intents</span>
          )}
        </div>
      </header>

      <section className="hero-section">
        <NearDustLogo size={46} className="hero-logo" />
        <div className="eyebrow"><span className="eyebrow-line" />MULTI-CHAIN DUST SWEEPER</div>
        <h1>Small balances.<br /><span>One home.</span></h1>
        <p>Find leftover tokens across chains and sweep them into USDC on NEAR.</p>
        {!session && (
          <button type="button" className="button button-primary connect-button" onClick={() => void handleConnect()} disabled={connectionBusy || walletInjected === null}>
            {connectionBusy ? <NearDustLogo size={21} animated /> : <Wallet size={18} />}
            {connectionBusy ? connectionStep || 'Connecting wallet…' : walletInjected ? 'Connect HOT Wallet' : 'Open in HOT Wallet'}
          </button>
        )}
        {!session && walletInjected === false && (
          <a className="wallet-hint" href="https://hot-labs.org/" target="_blank" rel="noreferrer">
            Learn about HOT Wallet <ArrowUpRight size={14} />
          </a>
        )}
      </section>

      {error && (
        <div className="notice notice-error" role="alert">
          <CircleAlert size={17} />
          <span>{error}</span>
          <button type="button" className="notice-close" aria-label="Dismiss message" onClick={() => setError(null)}><X size={15} /></button>
        </div>
      )}

      {session && (
        <>
          <section className="dashboard-section">
            <div className="section-heading">
              <div>
                <div className="section-kicker">YOUR PORTFOLIO</div>
                <h2>{scanBusy ? 'Finding your dust' : scanResult ? 'Scanned balances' : 'Wallet connected'}</h2>
              </div>
              {scanBusy ? (
                <span className="scan-time scan-indicator"><NearDustLogo size={23} animated />Scanning linked chains</span>
              ) : scanResult ? (
                <span className="scan-time">{scannedCount} of 5 chains scanned</span>
              ) : null}
            </div>

            <div className="chain-strip" aria-label="Chain scan status">
              {chainCounts.map((chain) => (
                <div className={`chain-status chain-${chain.status}`} key={chain.chain} title={chain.message ?? CHAIN_META[chain.chain].label}>
                  <span className="chain-dot" />
                  <span>{CHAIN_META[chain.chain].label}</span>
                  <small>{chain.status === 'done' ? chain.tokenCount : chain.status === 'scanning' ? '…' : chain.status === 'skipped' || chain.status === 'error' ? '—' : ''}</small>
                </div>
              ))}
            </div>

            {scanResult?.assetsError && (
              <div className="notice notice-subtle"><CircleAlert size={15} />Token routes could not be loaded. Balances are shown without sweep quotes.</div>
            )}
            {scanResult?.pricingError && (
              <div className="notice notice-subtle"><CircleAlert size={15} />Price data is unavailable. Some USD values may be missing.</div>
            )}

            {scanBusy && assessments.length === 0 ? (
              <div className="dust-list" aria-label="Loading token balances">
                {[0, 1, 2].map((item) => <DustCardSkeleton key={item} />)}
              </div>
            ) : assessments.length > 0 ? (
              <div className="dust-list">
                {assessments.map((assessment) => (
                  <DustCard
                    key={assessment.token.id}
                    assessment={assessment}
                    checked={selectedIds.has(assessment.token.id)}
                    disabled={sweepBusy || scanBusy}
                    onToggle={() => toggleSelected(assessment.token.id)}
                  />
                ))}
              </div>
            ) : scanBusy ? null : scanResult && scanResult.tokens.length === 0 && scanResult.chains.some((chain) => chain.status === 'done') ? (
              <div className="empty-state">
                <div className="empty-icon"><NearDustLogo size={32} /></div>
                <h3>Nothing dusty here</h3>
                <p>No token balances were found on the linked and available networks.</p>
                <button className="button button-secondary" type="button" disabled={scanBusy} onClick={() => void scanWallet(session, true)}>
                  <RefreshCw size={15} /> Scan again
                </button>
              </div>
            ) : scanResult ? (
              <div className="empty-state compact-empty">
                <div className="empty-icon"><NearDustLogo size={30} /></div>
                <h3>No balances could be scanned</h3>
                <p>Check the chain status above and try again. API keys are optional, but enable additional networks.</p>
                <button className="button button-secondary" type="button" disabled={scanBusy} onClick={() => void scanWallet(session, true)}>
                  <RefreshCw size={15} /> Retry scan
                </button>
              </div>
            ) : (
              <div className="empty-state compact-empty">
                <div className="empty-icon"><NearDustLogo size={30} /></div>
                <h3>Wallet connected</h3>
                <p>Waiting for the first balance scan.</p>
              </div>
            )}

            {scanResult && scanResult.tokens.length > 0 && assessments.length > 0 && viableAssessments.length === 0 && !scanBusy && (
              <div className="list-footnote">No balances currently have a viable route. Tokens with missing keys, low balances, or unsupported routes are shown above.</div>
            )}
          </section>

          {config.repoUrl && (
            <footer className="app-footer">
              <span>Built for cross-chain cleanup</span>
              <a href={config.repoUrl} target="_blank" rel="noreferrer">Open source <ExternalLink size={13} /></a>
            </footer>
          )}
        </>
      )}

      {!session && (
        <section className="how-section">
          <div className="section-kicker">HOW IT WORKS</div>
          <div className="how-grid">
            <div className="how-card"><span>01</span><strong>Connect</strong><p>Link your HOT Wallet accounts.</p></div>
            <div className="how-card"><span>02</span><strong>Review</strong><p>See live routes and net USDC estimates.</p></div>
            <div className="how-card"><span>03</span><strong>Sweep</strong><p>Approve each transfer in your wallet.</p></div>
          </div>
          <p className="security-note"><ShieldCheck size={15} />Your keys stay in HOT Wallet. Every transfer needs your approval.</p>
          {config.repoUrl && <a className="footer-link" href={config.repoUrl} target="_blank" rel="noreferrer">Open source <ExternalLink size={13} /></a>}
        </section>
      )}

      {session && assessments.length > 0 && (
        <SweepSummaryBar
          count={selectedAssessments.length}
          totalUsd={selectedUsd}
          estimatedUsdc={selectedUsdc}
          disabled={selectedAssessments.length === 0 || sweepBusy || scanBusy}
          busy={sweepBusy}
          onSweep={() => void runSweep()}
        />
      )}

      {progress.length > 0 && drawerOpen && (
        <div className="drawer-backdrop" role="presentation" onMouseDown={(event) => {
          if (event.target === event.currentTarget && !sweepBusy) setDrawerOpen(false)
        }}>
          <section className="progress-drawer" role="dialog" aria-modal="true" aria-labelledby="progress-title">
            <div className="drawer-handle" />
            <div className="drawer-heading">
              <div>
                <div className="section-kicker">{sweepBusy ? 'SWEEP IN PROGRESS' : 'SWEEP SUMMARY'}</div>
                <h2 id="progress-title">{sweepBusy ? 'Moving your dust' : 'Sweep complete'}</h2>
              </div>
              {!sweepBusy && <button className="icon-button" type="button" aria-label="Close sweep summary" onClick={() => setDrawerOpen(false)}><X size={18} /></button>}
            </div>
            <div className="progress-list">
              {progress.map((item) => {
                const assessment = assessments.find((entry) => entry.token.id === item.tokenId)
                const token = assessment?.token
                const label = token ? `${token.symbol} · ${CHAIN_META[token.chain].label}` : item.tokenId
                return (
                  <div className="progress-item" key={item.tokenId}>
                    <span className={`progress-icon progress-${item.step}`}>
                      {item.step === 'done' ? <Check size={15} /> : item.step === 'failed' ? <CircleAlert size={15} /> : item.step === 'pending' ? <span className="progress-number">·</span> : item.step === 'awaiting_confirmation' ? <ShieldCheck size={15} /> : <NearDustLogo size={25} animated />}
                    </span>
                    <div className="progress-copy">
                      <strong>{label}</strong>
                      <span>
                        {item.step === 'pending' ? 'Waiting' : item.step === 'quoting' ? 'Getting a fresh quote' : item.step === 'awaiting_confirmation' ? 'Review the fresh quote below' : item.step === 'awaiting_signature' ? 'Approve in HOT Wallet' : item.step === 'settling' ? 'Waiting for USDC on NEAR' : item.step === 'done' ? `${item.usdc ? `Received ${formatAmount(item.usdc, 4)} USDC` : 'Swap complete'}` : item.error}
                      </span>
                      {item.step === 'awaiting_confirmation' && item.quote && (
                        <div className="quote-confirmation">
                          <span>
                            {assessment && token && <span className="quote-input font-mono tabular-nums">{formatAmount(formatUnits(assessment.depositRaw, token.decimals))} {token.symbol} → </span>}
                            <strong className="font-mono tabular-nums">~{formatAmount(item.quote.netUsdc, 4)} USDC</strong>
                            <small>Estimated amount after fees</small>
                          </span>
                          <div>
                            <button className="button button-secondary" type="button" onClick={() => decideQuote(false)}>Skip</button>
                            <button className="button button-primary" type="button" onClick={() => decideQuote(true)}>Confirm & continue</button>
                          </div>
                        </div>
                      )}
                    </div>
                    {item.explorerLinks.length > 0 && (
                      <a className="progress-link" href={item.explorerLinks[0].url} target="_blank" rel="noreferrer" aria-label={`View ${label} transaction`}>
                        <ExternalLink size={15} />
                      </a>
                    )}
                  </div>
                )
              })}
            </div>
            {progress.some((item) => item.step === 'done' && item.usdc) && (
              <div className="drawer-total">
                <span>USDC received</span>
                <strong className="font-mono tabular-nums">
                  {formatAmount(progress.reduce((sum, item) => sum + (item.step === 'done' && item.usdc ? Number(item.usdc) : 0), 0).toString(), 4)}
                </strong>
              </div>
            )}
            <p className="drawer-disclaimer"><ChevronDown size={14} />Swaps may take several minutes. You can close this panel after the sweep finishes.</p>
            {!sweepBusy && <button className="button button-primary drawer-done" type="button" onClick={() => setDrawerOpen(false)}>Done</button>}
          </section>
        </div>
      )}
    </main>
  )
}

export default App
