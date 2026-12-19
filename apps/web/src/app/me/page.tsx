'use client';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { checkWalletBalances, type PayoutToken } from '@skillescrow/shared/src/readiness';
import { errorText } from '@/lib/errors';
import { connect, signLinkMessage, WalletUxError } from '@/lib/wallet';
import { explorerTx, formatAddress, money, symbolFor, type TokenInfo } from '@/lib/api';
import { networkPassphrase } from '@/lib/network';
import { useSignedTransaction } from '@/lib/useSignedTransaction';
import { CopyButton } from '@/components/CopyButton';
import { EarningsList, FundedList, loadList, type Earning, type Funded, type ListState } from './account-lists';
import { ConfirmDialog } from './confirm-dialog';
import { startAccountLookup, type WalletAccount } from './wallet-account';
import { signOutOtherSessions, type SessionRow } from './sessions';

interface Me { login: string; wallet: string | null; csrfToken: string }

export default function Account() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [funded, setFunded] = useState<ListState<Funded>>({ kind: 'loading' });
  const [fundedCursor, setFundedCursor] = useState<string | null>(null);
  const [lookup, setLookup] = useState<WalletAccount | null>(null);
  const [tokens, setTokens] = useState<TokenInfo[]>([]);
  const [earnings, setEarnings] = useState<ListState<Earning>>({ kind: 'loading' });
  const [earningsCursor, setEarningsCursor] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ id: string; kind: 'release' | 'refund' } | null>(null);
  const [sessions, setSessions] = useState<SessionRow[] | null>(null);
  const tx = useSignedTransaction();

  const loadFunded = useCallback(() => {
    setFunded({ kind: 'loading' });
    setFundedCursor(null);
    void loadList<Funded>('/api/me/funded').then((result) => {
      if (result.kind === 'ok') {
        setFunded({ kind: 'ok', items: result.items, nextCursor: result.nextCursor });
        setFundedCursor(result.nextCursor);
      } else {
        setFunded(result);
      }
    });
  }, []);
  const loadEarnings = useCallback(() => {
    setEarnings({ kind: 'loading' });
    setEarningsCursor(null);
    void loadList<Earning>('/api/me/earnings').then((result) => {
      if (result.kind === 'ok') {
        setEarnings({ kind: 'ok', items: result.items, nextCursor: result.nextCursor });
        setEarningsCursor(result.nextCursor);
      } else {
        setEarnings(result);
      }
    });
  }, []);
  const loadMoreFunded = useCallback(() => {
    if (!fundedCursor) return;
    void loadList<Funded>(`/api/me/funded?cursor=${fundedCursor}`).then((result) => {
      if (result.kind === 'ok' && funded.kind === 'ok') {
        setFunded({ kind: 'ok', items: [...funded.items, ...result.items], nextCursor: result.nextCursor });
        setFundedCursor(result.nextCursor);
      }
    });
  }, [fundedCursor, funded]);
  const loadMoreEarnings = useCallback(() => {
    if (!earningsCursor) return;
    void loadList<Earning>(`/api/me/earnings?cursor=${earningsCursor}`).then((result) => {
      if (result.kind === 'ok' && earnings.kind === 'ok') {
        setEarnings({ kind: 'ok', items: [...earnings.items, ...result.items], nextCursor: result.nextCursor });
        setEarningsCursor(result.nextCursor);
      }
    });
  }, [earningsCursor, earnings]);

  const loadSessions = useCallback(() => {
    void fetch('/api/auth/sessions').then((r) => (r.ok ? r.json() : [])).then((rows: SessionRow[]) => setSessions(Array.isArray(rows) ? rows : []), () => setSessions([]));
  }, []);

  useEffect(() => {
    fetch('/api/auth/me').then((r) => (r.ok ? r.json() : null)).then(setMe, () => setMe(null));
    loadFunded();
    loadEarnings();
    loadSessions();
    fetch('/api/config').then((r) => (r.ok ? r.json() : null)).then((c) => setTokens(c?.tokens ?? []), () => setTokens([]));
  }, [loadFunded, loadEarnings, loadSessions]);

  // #358: the lookup is aborted when the wallet changes, and its result is ignored after that.
  useEffect(() => {
    if (!me?.wallet) return;
    const stop = startAccountLookup(me.wallet, setLookup);
    return () => {
      stop();
      setLookup(null);
    };
  }, [me?.wallet]);
  /** Only a result for the wallet shown counts; anything else means the check is still running. */
  const walletAccount = me?.wallet && lookup?.wallet === me.wallet ? lookup : null;
  const checkingReadiness = Boolean(me?.wallet) && !walletAccount;

  /** Tokens to check: those of open bounties and of unpaid earnings. Defaults to USDC. */
  const payoutTokens = useMemo<PayoutToken[]>(() => {
    const symbols = new Set<string>();
    if (funded.kind === 'ok') for (const f of funded.items) if (f.status === 'OPEN') symbols.add(symbolFor(f.token, tokens));
    if (earnings.kind === 'ok') for (const e of earnings.items) if (!e.txHash) symbols.add(symbolFor(e.bounty.token, tokens));
    const known = Array.from(symbols).filter((s): s is PayoutToken => s === 'USDC' || s === 'XLM');
    return known.length > 0 ? known : ['USDC'];
  }, [funded, earnings, tokens]);

  const readiness = useMemo(
    () => (walletAccount
      ? checkWalletBalances(walletAccount.account, payoutTokens, { usdcIssuer: process.env.NEXT_PUBLIC_USDC_ISSUER })
      : null),
    [walletAccount, payoutTokens],
  );

  const closeConfirm = useCallback(() => setConfirm(null), []);

  /** Maintainer actions: the API builds the transaction, the wallet signs it, the API relays it. */
  async function act(id: string, kind: 'release' | 'refund') {
    if (!me?.wallet) return;
    const wallet = me.wallet;
    setMsg(null);
    const r = await tx.run({
      csrfToken: me.csrfToken,
      buildUrl: `/api/bounties/${id}/${kind}/build`,
      verifyAddress: (address) => {
        if (address !== wallet) throw new WalletUxError(errorText('not_maintainer', 'Wrong wallet.'));
      },
    });
    if (!r.ok) {
      setMsg({ ok: false, text: r.error });
      return;
    }
    setSubmitted(r.hash);
    setMsg({ ok: true, text: `${kind === 'release' ? 'Release' : 'Refund'} submitted.` });
    // The transaction has been accepted; refresh both views so the old OPEN
    // row is not left on screen while the indexer catches up.
    loadFunded();
    loadEarnings();
  }

  function onConfirm() {
    if (!confirm) return;
    const { id, kind } = confirm;
    setConfirm(null);
    void act(id, kind);
  }

  /** #322: remove a wrongly linked wallet; pending payouts simply wait for a new link. */
  async function unlink() {
    if (!me) return;
    const ok = window.confirm('Unlink this wallet? Payouts waiting for it will stay pending until you link another wallet.');
    if (!ok) return;
    setBusy(true); setMsg(null);
    try {
      const r = await fetch('/api/wallet', { method: 'DELETE', headers: { 'x-csrf-token': me.csrfToken } });
      if (!r.ok) throw new WalletUxError('Could not unlink the wallet.');
      setMe({ ...me, wallet: null });
      setMsg({ ok: true, text: 'Wallet unlinked.' });
    } catch {
      setMsg({ ok: false, text: 'Could not unlink the wallet. Please try again.' });
    } finally { setBusy(false); }
  }

  /** #320: revoke one other session of this account. */
  async function revokeSession(id: string) {
    if (!me) return;
    const r = await fetch(`/api/auth/sessions/${id}`, { method: 'DELETE', headers: { 'x-csrf-token': me.csrfToken } });
    setMsg({ ok: r.ok, text: r.ok ? 'Session revoked.' : 'Could not revoke that session.' });
    loadSessions();
  }

  /** #321: end every session except this one, via /auth/logout-all with keepCurrent. */
  async function signOutOthers() {
    if (!me) return;
    setBusy(true); setMsg(null);
    try {
      const r = await signOutOtherSessions(me.csrfToken);
      setMsg(r.ok
        ? { ok: true, text: r.signedOut === 1 ? 'Signed out 1 other session.' : `Signed out ${r.signedOut} other sessions.` }
        : { ok: false, text: 'Could not sign out the other sessions. Please try again.' });
    } catch {
      setMsg({ ok: false, text: 'Could not sign out the other sessions. Please try again.' });
    } finally {
      setBusy(false);
      loadSessions();
    }
  }

  async function link() {
    if (!me) return;
    setBusy(true); setMsg(null);
    try {
      const address = await connect(networkPassphrase());
      const h = { 'content-type': 'application/json', 'x-csrf-token': me.csrfToken };
      const c = await fetch('/api/wallet/challenge', { method: 'POST', headers: h, body: JSON.stringify({ address }) });
      const cj = await c.json();
      if (!c.ok) throw new WalletUxError(cj.error?.message ?? 'Could not start linking.');
      const signature = await signLinkMessage(cj.message, address, networkPassphrase());
      const v = await fetch('/api/wallet/verify', { method: 'POST', headers: h, body: JSON.stringify({ challengeId: cj.challengeId, signature }) });
      const vj = await v.json();
      if (!v.ok) throw new WalletUxError(vj.error?.message ?? 'Verification failed.');
      setMe({ ...me, wallet: vj.address }); setMsg({ ok: true, text: 'Wallet linked.' });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof WalletUxError ? e.message : 'Something went wrong. Please try again.' });
    } finally { setBusy(false); }
  }

  if (me === undefined) return <p className="muted">Loading…</p>;
  if (me === null) return (
    <>
      <h1>Account</h1>
      <p className="lede">You are not signed in.</p>
      <a className="cta" href="/api/auth/login?next=/me">Sign in with GitHub</a>
    </>
  );

  const confirmed = confirm && funded.kind === 'ok' ? funded.items.find((f) => f.id === confirm.id) : undefined;
  const working = busy || tx.busy;
  return (
    <>
      <p className="eyebrow" style={{ marginTop: '2.5rem' }}>Account</p>
      <h1>{me.login}</h1>
      <h2>Wallet</h2>
      {me.wallet ? (
        <>
          <p>Linked: <code data-address={me.wallet} title={me.wallet}>{formatAddress(me.wallet).display}</code><CopyButton value={me.wallet} label="wallet address" /></p>
          {checkingReadiness && <p className="muted" role="status" aria-live="polite">Checking payout readiness…</p>}
          {readiness && (
            <div className={`panel ${readiness.ready ? 'ok-panel' : 'warn-panel'}`} style={{ marginBottom: '1rem' }}>
              <p style={{ margin: 0 }}>
                <strong>Payout Readiness</strong>
              </p>
              {readiness.tokens.map((t) => (
                <p key={t.token} style={{ margin: '0.25rem 0 0' }}>
                  {t.token}:{' '}
                  {t.ready ? (
                    <span className="badge">Ready for {t.token} payouts</span>
                  ) : (
                    <span className="badge" style={{ color: 'var(--red, #e53e3e)' }}>Setup needed</span>
                  )}
                </p>
              ))}
              {readiness.warnings.length > 0 && (
                <ul style={{ margin: '0.5rem 0 0 1rem', padding: 0 }}>
                  {readiness.warnings.map((w, idx) => (
                    <li key={idx} className="muted small">{w}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      ) : (
        <p className="muted">No wallet linked. Link one to be paid when your PR is merged.</p>
      )}
      <button onClick={link} disabled={working}>{busy ? 'Waiting for Freighter…' : me.wallet ? 'Change wallet' : 'Link wallet'}</button>
      {me.wallet && <button onClick={unlink} disabled={working}>Unlink wallet</button>}
      {msg && <p role="status" className={msg.ok ? 'ok' : 'error'}>{msg.text}</p>}
      <h2>Sessions</h2>
      {sessions === null ? <p className="muted">Loading sessions…</p> : sessions.length === 0 ? <p className="muted">No sessions recorded.</p> : (
        <ul style={{ margin: 0, paddingLeft: '1rem' }}>
          {sessions.map((row) => (
            <li key={row.id} className="muted small">
              {row.current && <strong>This browser · </strong>}
              Signed in {new Date(row.createdAt).toLocaleString()}
              {row.lastSeenAt && <> · last seen {new Date(row.lastSeenAt).toLocaleString()}</>}
              {' · '}{row.ipPrefix || 'unknown network'} · {row.userAgent ? row.userAgent.slice(0, 60) : 'unknown client'}
              {!row.current && (
                <>
                  {' '}
                  <button onClick={() => void revokeSession(row.id)} disabled={working}>Revoke</button>
                </>
              )}
            </li>
          ))}
        </ul>
      )}
      {sessions && sessions.some((row) => !row.current) && (
        <button onClick={() => void signOutOthers()} disabled={working}>Sign out everywhere else</button>
      )}
      <h2>Funded bounties</h2>
      <FundedList state={funded} tokens={tokens} busy={working} onRetry={loadFunded} onAction={(id, kind) => setConfirm({ id, kind })} onLoadMore={loadMoreFunded} />
      {confirm && confirmed && (
        <ConfirmDialog
          action={confirm.kind}
          amount={money(confirmed.amount, confirmed.token, tokens)}
          recipient={confirmed.winnerAddress ?? confirmed.payouts?.[0]?.winnerAddress}
          busy={working}
          onConfirm={onConfirm}
          onCancel={closeConfirm}
        />
      )}
      <h2>Contributor earnings</h2>
      <EarningsList state={earnings} tokens={tokens} onRetry={loadEarnings} onLoadMore={loadMoreEarnings} />
      {submitted && <p className="muted" role="status">Tracking confirmation… <a href={explorerTx(submitted)} rel="noreferrer noopener">View transaction ↗</a></p>}
      <p className="muted">We never ask for your secret key; you only sign a message in Freighter.</p>
    </>
  );
}
