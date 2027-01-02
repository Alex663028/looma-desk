import React from 'react';
// The phone surface ships its own shared-component stylesheet (tokens + the
// primitives it uses) instead of the full desktop styles.css, so a phone does not
// download ~48 kB of desktop panel CSS.
import './mobile-ui.css';
import './mobile.css';
import type { Agent, Group, Message, Identifier, AuditRecord } from '../../contracts/domain.ts';
import { getLocale, t } from '../view-model/i18n.ts';
import { changeLocale, useLocale } from '../view-model/use-locale.ts';
import { browserStorage } from '../view-model/browser-storage.ts';
import {
  buildInbox, buildAgents, buildUsage, buildSettings, mobileTabs,
  type MobileCard, type MobileTab,
} from './mobile-model.ts';
import { formatCost, formatTokens, formatRelativeTime } from '../view-model/format.ts';
import { Badge, Button, Card, EmptyState, Field } from '../components/primitives.tsx';
import {
  createIdentity, signBytes, randomToken, requestDigest, signingPayload,
  type BrowserIdentity,
} from './phone-crypto.ts';
import {
  fetchServerIdentity, pairMobile, handshakeMobile, isMobileIdentityError,
  type MobileSession, type ServerIdentity,
} from './mobile-pairing.ts';
import {
  classifyMobileRefreshFailure, isCapabilityRefusal, isSessionFailure, MobileRequestError,
} from './mobile-session.ts';
import { loadPhoneState, savePhoneState } from './phone-storage.ts';
import { readPairingOffer } from './pairing-offer.ts';

type Phase = 'checking' | 'unsupported' | 'pair' | 'connecting' | 'ready' | 'error';

type Credentials = Pick<MobileSession, 'deviceId' | 'token'>;

interface MobileUsage {
  total: { tokensIn: number; tokensOut: number; cost: number };
  byGroup?: Record<string, { tokensIn: number; tokensOut: number; cost: number }>;
  byAgent?: Record<string, { tokensIn: number; tokensOut: number; cost: number }>;
}

/** The display name for a message's author: "you", the agent's name, or the system. */
function authorLabel(message: Message, agents: Agent[]): string {
  if (message.author.kind === 'human') return t('groups.you');
  if (message.author.kind === 'agent') {
    const agentId = message.author.agentId;
    return agents.find((a) => a.id === agentId)?.displayName ?? t('mobile.agentFallback');
  }
  return t('groups.system');
}

export function MobileApp(): React.ReactElement {
  // The view-model translates on every call; subscribing here makes an in-place
  // language switch recompute the current screen as well as the shell controls.
  useLocale();
  const [phase, setPhase] = React.useState<Phase>('checking');
  const [error, setError] = React.useState<string | null>(null);
  const [tab, setTab] = React.useState<MobileTab>('inbox');
  const [code, setCode] = React.useState('');
  // Empty means "use the localized default". A name the person typed is never
  // rewritten when they switch language.
  const [label, setLabel] = React.useState('');
  const [identity, setIdentity] = React.useState<BrowserIdentity | null>(null);
  const [serverIdentity, setServerIdentity] = React.useState<ServerIdentity | null>(null);
  const [session, setSession] = React.useState<MobileSession | null>(null);
  const [sessionInvalid, setSessionInvalid] = React.useState(false);
  const [agents, setAgents] = React.useState<Agent[]>([]);
  const [groups, setGroups] = React.useState<Group[]>([]);
  const [messages, setMessages] = React.useState<Record<Identifier, Message[]>>({});
  const [usage, setUsage] = React.useState<MobileUsage>({ total: { tokensIn: 0, tokensOut: 0, cost: 0 }, byGroup: {} });
  const [audit, setAudit] = React.useState<AuditRecord[]>([]);
  const [selected, setSelected] = React.useState<Identifier | null>(null);
  const [draft, setDraft] = React.useState('');
  const [now, setNow] = React.useState(() => Date.now());

  React.useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(t);
  }, []);

  React.useEffect(() => {
    void (async () => {
      try {
        const stored = await loadPhoneState();
        let offer = null;
        try {
          offer = await readPairingOffer();
        } catch (e) {
          // A QR that names a different key/origin must not be silently ignored;
          // falling back to "whatever /identity says" would recreate the MITM hole.
          setError(e instanceof Error ? e.message : String(e));
          setPhase('error');
          return;
        }
        const id = stored?.identity ?? await createIdentity();
        setIdentity(id);
        if (offer) {
          setServerIdentity({ publicKey: offer.serverKey, fingerprint: offer.fingerprint });
          setCode(offer.code);
        }
        const samePinnedServer = stored?.session
          && (!offer || stored.session.serverPublicKey === offer.serverKey);
        if (stored?.session && samePinnedServer) {
          setSession(stored.session);
          setServerIdentity({
            publicKey: stored.session.serverPublicKey,
            fingerprint: stored.session.serverFingerprint,
          });
          setPhase('ready');
          await refresh(stored.session.deviceId, stored.session.token);
          return;
        }
        if (!offer) {
          try {
            setServerIdentity(await fetchServerIdentity());
          } catch (e) {
            // The identity is shown for human comparison before pairing. Without it
            // there is nothing to compare, so pairing stays disabled until a retry.
            setError(e instanceof Error ? e.message : String(e));
          }
        }
        setPhase('pair');
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        setPhase('unsupported');
      }
    })();
  }, []);

  React.useEffect(() => {
    if (!identity) return;
    void savePhoneState({ identity, session });
  }, [identity, session]);

  const sessionExpired = session !== null && session.expiresAt <= Date.now();
  const needsReauth = sessionExpired || sessionInvalid;
  // Do not invite a send while the session is known to be dead: the host would
  // refuse it, and the person would lose a draft for no reason.
  const canWrite = !needsReauth && (session?.capabilities.includes('group.send') ?? false);
  const deviceLabel = label.trim() || t('mobile.defaultDeviceName');

  async function loadServerIdentity(): Promise<void> {
    setError(null);
    try {
      setServerIdentity(await fetchServerIdentity());
    } catch (e) {
      setServerIdentity(null);
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function pair(): Promise<void> {
    if (!identity) return;
    setError(null);
    if (!serverIdentity) {
      setError(t('mobile.serverIdentityMissing'));
      return;
    }
    setPhase('connecting');
    try {
      const paired = await pairMobile({
        identity,
        code,
        label: deviceLabel,
        expectedServerKey: serverIdentity.publicKey,
      });
      setSession(paired);
      setServerIdentity({ publicKey: paired.serverPublicKey, fingerprint: paired.serverFingerprint });
      setSessionInvalid(false);
      setPhase('ready');
      // Pass the freshly minted credentials explicitly. React state is only
      // visible on the next render, not to this async continuation.
      await refresh(paired.deviceId, paired.token);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(message);
      // A changed identity cannot be paired against the old display value. Drop
      // it so the screen offers a fresh read instead of looping on the same error.
      if (isMobileIdentityError(e)) setServerIdentity(null);
      setPhase('error');
    }
  }

  async function invoke(
    channel: string,
    payload: unknown,
    credentials: Credentials = session ?? { deviceId: '', token: '' },
  ): Promise<unknown> {
    if (!identity || !credentials.deviceId || !credentials.token) throw new Error(t('mobile.notConnected'));
    const digest = await requestDigest(channel, payload);
    const issuedAt = Date.now();
    const nonce = randomToken(24);
    const signature = await signBytes(
      identity,
      signingPayload(credentials.deviceId, nonce, issuedAt, channel, digest),
    );
    const res = await fetch('/invoke', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'accept-language': getLocale(),
        'x-session-token': credentials.token,
      },
      body: JSON.stringify({
        channel, payload,
        request: { deviceId: credentials.deviceId, nonce, issuedAt, digest, signature },
      }),
    });
    const parsed: unknown = await res.json().catch(() => null);
    const body = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as { result?: unknown; error?: unknown; code?: unknown }
      : {};
    if (!res.ok) {
      throw new MobileRequestError(
        res.status,
        typeof body.error === 'string' && body.error.length > 0
          ? body.error
          : t('mobile.requestRefused', { status: res.status }),
        body.code === 'capability-not-granted' ? 'capability-not-granted' : null,
      );
    }
    return body.result;
  }

  async function refresh(
    deviceId = session?.deviceId,
    token = session?.token,
  ): Promise<void> {
    if (!deviceId || !token) return;
    setError(null);
    const credentials = { deviceId, token };
    // A failed refresh must not blank the screen: keep whatever is on screen and
    // report the failure, so a flaky network reads as stale data, not as an
    // empty app.
    const failed: unknown[] = [];
    const [a, g, u, auditRows] = await Promise.all([
      invoke('looma:agent.list', undefined, credentials).catch((e) => { failed.push(e); return null; }),
      invoke('looma:group.list', undefined, credentials).catch((e) => { failed.push(e); return null; }),
      invoke('looma:usage.summary', undefined, credentials).catch((e) => { failed.push(e); return null; }),
      invoke('looma:remote.audit', undefined, credentials).catch((e) => { failed.push(e); return null; }),
    ]);
    const agentList = (a ?? agents) as Agent[];
    const groupList = (g ?? groups) as Group[];
    setAgents(agentList);
    setGroups(groupList);
    if (u) setUsage(u as typeof usage);
    if (Array.isArray(auditRows)) setAudit(auditRows as AuditRecord[]);
    const hist: Record<Identifier, Message[]> = {};
    // Read every group's history at once: the previous sequential await made a
    // refresh cost one round trip per conversation in series.
    await Promise.all(groupList.map(async (grp) => {
      try {
        hist[grp.id] = (await invoke(
          'looma:group.history',
          { groupId: grp.id },
          credentials,
        )) as Message[];
      } catch (e) {
        failed.push(e);
        hist[grp.id] = messages[grp.id] ?? [];
      }
    }));
    setMessages(hist);

    const failure = classifyMobileRefreshFailure(failed, 4 + groupList.length);
    if (failure?.kind === 'session-invalid') {
      setSessionInvalid(true);
      setError(t('mobile.sessionInvalid'));
      return;
    }
    // A partial refresh is still a failure: keep the successful rows, but do not
    // leave an older notice on screen as though the whole snapshot were current.
    if (failure) setError(failure.message);
    // `sessionInvalid` is cleared only by a successful pair/re-handshake. A
    // successful read after a 403 does not refresh the capability snapshot, so
    // clearing it here would re-enable a send that is still refused.
  }

  /**
   * Re-runs the mutual handshake for the already-paired device to mint a fresh
   * session token and the current capability snapshot. Called when the session
   * expired: the pairing code is single-use and already consumed, so this path
   * needs no code — the host resolves the device by its public key. On failure
   * (e.g. the device was revoked) fall back to the pairing screen so a person
   * can re-pair instead of being stuck on a dead session.
   */
  async function rehandshake(): Promise<void> {
    if (!identity || !session) return;
    setError(null);
    setPhase('connecting');
    try {
      const fresh = await handshakeMobile({
        identity,
        deviceId: session.deviceId,
        serverPublicKey: session.serverPublicKey,
      });
      setSession(fresh);
      setServerIdentity({ publicKey: fresh.serverPublicKey, fingerprint: fresh.serverFingerprint });
      setSessionInvalid(false);
      setPhase('ready');
      await refresh(fresh.deviceId, fresh.token);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setError(message);
      // The old pin cannot be used to pair again if the computer identity really
      // changed. A transient network failure keeps the pin so the next attempt can
      // still use it.
      if (isMobileIdentityError(e)) setServerIdentity(null);
      setPhase('pair');
    }
  }

  function screen(): { title: string; cards: MobileCard[]; emptyHint: string | null } {
    const opts = { canWrite, formatRelative: formatRelativeTime, now };
    switch (tab) {
      case 'agents':
        return buildAgents(agents, opts);
      case 'usage':
        // New hosts key usage by group; older hosts only have byAgent (which is
        // actually group-keyed data under a legacy name). Prefer byGroup so the
        // labels come from conversation titles, and keep byAgent as the fallback.
        return buildUsage(usage.total, usage.byGroup ?? usage.byAgent ?? {}, groups, { canWrite, formatCost, formatTokens });
      case 'settings':
        return buildSettings({
          serverLabel: typeof location !== 'undefined' ? location.host : t('mobile.thisComputer'),
          deviceLabel,
          capabilities: session?.capabilities ?? [],
          canWrite,
          sessionExpiresInMs: session ? Math.max(0, session.expiresAt - Date.now()) : 0,
        }, opts);
      case 'inbox':
      default:
        return buildInbox(groups, messages, agents, opts);
    }
  }

  const current = screen();
  const selectedMessages = selected ? messages[selected] ?? [] : [];

  async function send(): Promise<void> {
    if (!selected || draft.trim().length === 0) return;
    const groupId = selected;
    const body = draft.trim();
    const eventId = `phone-${Date.now().toString(36)}`;
    setDraft('');
    const post = () => invoke('looma:group.run-round', { groupId, eventId, body });
    try {
      await post();
      await refresh();
    } catch (e) {
      if (isCapabilityRefusal(e)) {
        // A grant made on the computer is already effective on the server; what is
        // stale is this page's capability snapshot. Re-handshake and retry once,
        // so "allow sending on the computer" does not leave the phone stuck until
        // the person finds the re-handshake button.
        await rehandshake();
        try {
          await post();
          await refresh();
          return;
        } catch (retry) {
          setError(retry instanceof Error ? retry.message : String(retry));
          setDraft(body);
          return;
        }
      }
      if (isSessionFailure(e)) {
        setSessionInvalid(true);
        setError(t('mobile.sessionInvalid'));
      } else {
        setError(e instanceof Error ? e.message : String(e));
      }
      setDraft(body); // never lose what the person typed
    }
  }

  // --- render ---------------------------------------------------------------
  if (phase === 'checking') return <MobileShell><p className="m-hint">{t('app.loading')}</p></MobileShell>;

  if (phase === 'unsupported') {
    return (
      <MobileShell>
        <Card title={t('mobile.unsupportedTitle')}>
          {error && <p className="m-hint">{error}</p>}
          <p className="m-hint">{t('mobile.unsupportedHint')}</p>
        </Card>
      </MobileShell>
    );
  }

  if (phase === 'pair' || phase === 'connecting' || phase === 'error') {
    return (
      <MobileShell>
        <Card title={t('mobile.pairTitle')}>
          <p className="m-hint">{t('mobile.pairHint')}</p>
          {serverIdentity ? (
            <p className="m-hint">
              {t('mobile.serverFingerprint')}
              <span className="mono">{serverIdentity.fingerprint}</span>
            </p>
          ) : (
            <p className="m-error">{t('mobile.serverIdentityMissing')}</p>
          )}
          {identity && (
            <p className="m-hint">
              {t('mobile.deviceFingerprint')}
              <span className="mono">{identity.fingerprint}</span>
            </p>
          )}
          <p className="m-hint">{t('mobile.fingerprintHint')}</p>
          {!serverIdentity && (
            <Button variant="ghost" onClick={() => { void loadServerIdentity(); }}>
              {t('mobile.retryIdentity')}
            </Button>
          )}
          <Field label={t('mobile.pairingCode')}>
            <input
              className="m-input"
              value={code}
              onChange={(e) => setCode(e.target.value.toUpperCase())}
              placeholder="ABCD1234"
              autoCapitalize="characters"
              autoCorrect="off"
              inputMode="text"
            />
          </Field>
          <Field label={t('mobile.deviceName')}>
            <input
              className="m-input"
              value={label}
              placeholder={t('mobile.defaultDeviceName')}
              onChange={(e) => setLabel(e.target.value)}
            />
          </Field>
          {error && <p className="m-error">{error}</p>}
          <Button
            variant="primary"
            disabled={phase === 'connecting' || code.trim().length === 0 || !serverIdentity}
            onClick={() => { void pair(); }}
          >
            {phase === 'connecting' ? t('mobile.connecting') : t('mobile.pairConnect')}
          </Button>
        </Card>
      </MobileShell>
    );
  }

  return (
    <MobileShell>
      <header className="m-head">
        <div>
          <h1 className="m-title">{selected ? groups.find((g) => g.id === selected)?.title ?? current.title : current.title}</h1>
          <p className="m-sub">
            {canWrite ? t('mobile.canAct') : t('mobile.readOnly')} · {session
              ? (sessionExpired ? t('mobile.sessionExpired') : sessionInvalid
                ? t('mobile.sessionInvalid')
                : `${Math.max(0, Math.round((session.expiresAt - Date.now()) / 60000))} ${t('mobile.minutes')}`)
              : '0'}
          </p>
        </div>
        {needsReauth && (
          <Button variant="primary" onClick={() => { void rehandshake(); }}>{t('mobile.rehandshake')}</Button>
        )}
        {selected && <Button variant="ghost" onClick={() => { setSelected(null); setTab('inbox'); }}>{t('common.cancel')}</Button>}
      </header>

      {error && <p className="m-error">{error}</p>}

      {selected ? (
        <div className="m-thread">
          {selectedMessages.length === 0 ? (
            <EmptyState title={t('groups.noMessages')} hint={t('groups.noMessagesHint')} />
          ) : (
            selectedMessages.map((m) => (
              <article key={m.id} className={`m-msg m-msg--${m.author.kind}`}>
                <div className="m-msg__head">
                  <span>{authorLabel(m, agents)}</span>
                  <time>{formatRelativeTime(m.createdAt, now)}</time>
                </div>
                <p>{m.body}</p>
              </article>
            ))
          )}
          {needsReauth ? (
            <p className="m-hint">{t('mobile.sessionInvalidHint')}</p>
          ) : canWrite ? (
            <div className="m-composer">
              <textarea
                className="m-input"
                rows={2}
                value={draft}
                placeholder={t('mobile.composerPlaceholder')}
                onChange={(e) => setDraft(e.target.value)}
              />
              <Button variant="primary" disabled={draft.trim().length === 0} onClick={() => { void send(); }}>{t('common.send')}</Button>
            </div>
          ) : (
            <>
              <p className="m-hint">{t('mobile.readOnlyHint')}</p>
              <Button variant="ghost" onClick={() => { void rehandshake(); }}>
                {t('mobile.refreshPermissions')}
              </Button>
            </>
          )}
        </div>
      ) : current.cards.length === 0 ? (
        <EmptyState title={t('mobile.nothingHere')} hint={current.emptyHint ?? ''} />
      ) : (
        <ul className="m-cards">
          {current.cards.map((c) => (
            <li key={c.id}>
              <button
                type="button"
                className="m-card"
                onClick={() => { if (tab === 'inbox') { setSelected(c.id); } }}
              >
                <span className="m-card__row">
                  <span className="m-card__title">{c.title}</span>
                  {c.badge && <Badge tone={c.tone}>{c.badge}</Badge>}
                </span>
                <span className="m-card__sub">{c.subtitle}</span>
                {c.meta && <span className="m-card__meta">{c.meta}</span>}
              </button>
            </li>
          ))}
        </ul>
      )}

      <nav className="m-tabs">
        {mobileTabs(canWrite).map((item) => (
          <button
            key={item.id}
            type="button"
            className={`m-tab${tab === item.id && !selected ? ' m-tab--on' : ''}`}
            onClick={() => { setTab(item.id); setSelected(null); void refresh(); }}
          >
            {item.label}
          </button>
        ))}
      </nav>
      {audit.length > 0 && <p className="m-hint">{t('mobile.auditedActions', { n: audit.length })}</p>}
    </MobileShell>
  );
}

function MobileShell({ children }: { children: React.ReactNode }): React.ReactElement {
  const locale = useLocale();
  return (
    <div className="m-app">
      <div className="m-toolbar">
        <div className="theme-toggle" role="group" aria-label={t('settings.language')}>
          <button type="button" aria-pressed={locale === 'zh'} onClick={() => changeLocale('zh', browserStorage())}>中文</button>
          <button type="button" aria-pressed={locale === 'en'} onClick={() => changeLocale('en', browserStorage())}>EN</button>
        </div>
      </div>
      {children}
    </div>
  );
}
