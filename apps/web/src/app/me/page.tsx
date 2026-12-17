'use client';
import { useCallback, useEffect, useState } from 'react';
import { checkWalletBalances, type WalletReadiness } from '@skillescrow/shared/src/readiness';
import { errorText } from '@/lib/errors';
import { connect, signLinkMessage, WalletUxError } from '@/lib/wallet';
import { explorerTx, formatAddress, money, type TokenInfo } from '@/lib/api';
import { horizonAccountPath, networkPassphrase } from '@/lib/network';
import { useSignedTransaction } from '@/lib/useSignedTransaction';
import { CopyButton } from '@/components/CopyButton';
import { EarningsList, FundedList, loadList, type Earning, type Funded, type ListState } from './account-lists';
import { ConfirmDialog } from './confirm-dialog';

interface Me { login: string; wallet: string | null; csrfToken: string }

export default function Account() {
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [funded, setFunded] = useState<ListState<Funded>>({ kind: 'loading' });
  const [readiness, setReadiness] = useState<WalletReadiness | null>(null);
  const [tokens, setTokens] = useState<TokenInfo[]>([]);
  const [earnings, setEarnings] = useState<ListState<Earning>>({ kind: 'loading' });
  const [submitted, setSubmitted] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<{ id: string; kind: 'release' | 'refund' } | null>(null);
  const tx = useSignedTransaction();

  const loadFunded = useCallback(() => {
    setFunded({ kind: 'loading' });
    void loadList<Funded>('/api/me/funded').then(setFunded);
  }, []);
  const loadEarnings = useCallback(() => {
    setEarnings({ kind: 'loading' });
    void loadList<Earning>('/api/me/earnings').then(setEarnings);
  }, []);

  useEffect(() => {
    fetch('/api/auth/me').then((r) => (r.ok ? r.json() : null)).then(setMe, () => setMe(null));
    loadFunded();
    loadEarnings();
    fetch('/api/config').then((r) => (r.ok ? r.json() : null)).then((c) => setTokens(c?.tokens ?? []), () => setTokens([]));
  }, [loadFunded, loadEarnings]);

  useEffect(() => {
    if (!me?.wallet) {
      setReadiness(null);
      return;
    }
    // Same-origin: next.config.mjs forwards this to the Horizon of the configured network.
    fetch(horizonAccountPath(me.wallet))
      .then((r) => (r.ok ? r.json() : null))
      .then((acc) => {
        const res = checkWalletBalances(acc?.balances, 'USDC');
        setReadiness(res);
      })
      .catch(() => {
        setReadiness(checkWalletBalances(undefined, 'USDC'));
      });
  }, [me?.wallet]);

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
  }

  function onConfirm() {
    if (!confirm) return;
    const { id, kind } = confirm;
    setConfirm(null);
    void act(id, kind);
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
          {readiness && (
            <div className={`panel ${readiness.ready ? 'ok-panel' : 'warn-panel'}`} style={{ marginBottom: '1rem' }}>
              <p style={{ margin: 0 }}>
                <strong>Payout Readiness: </strong>
                {readiness.ready ? (
                  <span className="badge">Ready for USDC payouts</span>
                ) : (
                  <span className="badge" style={{ color: 'var(--red, #e53e3e)' }}>Setup needed</span>
                )}
              </p>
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
      {msg && <p role="status" className={msg.ok ? 'ok' : 'error'}>{msg.text}</p>}
      <h2>Funded bounties</h2>
      <FundedList state={funded} tokens={tokens} busy={working} onRetry={loadFunded} onAction={(id, kind) => setConfirm({ id, kind })} />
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
      <EarningsList state={earnings} tokens={tokens} onRetry={loadEarnings} />
      {submitted && <p className="muted" role="status">Tracking confirmation… <a href={explorerTx(submitted)} rel="noreferrer noopener">View transaction ↗</a></p>}
      <p className="muted">We never ask for your secret key; you only sign a message in Freighter.</p>
    </>
  );
}
