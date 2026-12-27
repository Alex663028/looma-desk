import React from 'react';
import type { McpProbeResult } from '../../contracts/domain.ts';
import { Button, Card, Field, Toolbar } from '../components/primitives.tsx';
import { t } from '../view-model/i18n.ts';
import {
  buildNodeManifest, deriveNodeId, deriveNodeName, normalizeNodeAddress,
} from '../view-model/node-wizard.ts';

/**
 * The "add looma-node" wizard: address + token in, a governed http MCP server out.
 * The token lives only in this form's state and the manifest document handed to
 * install/probe (the host seals it as a credential); closing the wizard or a
 * successful add clears it. Installs disabled, like every MCP server.
 */
export function NodeWizard({
  busy,
  onInstall,
  onProbe,
}: {
  busy: boolean;
  onInstall: (document: string) => Promise<boolean>;
  onProbe: (document: string) => Promise<McpProbeResult>;
}): React.ReactElement {
  const [open, setOpen] = React.useState(false);
  const [address, setAddress] = React.useState('');
  const [token, setToken] = React.useState('');
  const [id, setId] = React.useState('');
  const [name, setName] = React.useState('');
  const [error, setError] = React.useState<string | null>(null);
  const [result, setResult] = React.useState<McpProbeResult | null>(null);
  const [testing, setTesting] = React.useState(false);
  const [adding, setAdding] = React.useState(false);

  const normalized = address.trim() ? normalizeNodeAddress(address) : null;

  function close(): void {
    setOpen(false);
    setToken('');
    setError(null);
    setResult(null);
  }

  function manifest(): string | null {
    if (!normalized) {
      setError(t('mcp.node.addressInvalid'));
      return null;
    }
    if (!token.trim()) {
      setError(t('mcp.node.tokenRequired'));
      return null;
    }
    setError(null);
    return buildNodeManifest({ address, token, id, name });
  }

  async function test(): Promise<void> {
    const document = manifest();
    if (!document || testing) return;
    setTesting(true);
    setResult(null);
    try {
      setResult(await onProbe(document));
    } finally {
      setTesting(false);
    }
  }

  async function add(): Promise<void> {
    const document = manifest();
    if (!document || adding) return;
    setAdding(true);
    try {
      if (await onInstall(document)) {
        setAddress('');
        setId('');
        setName('');
        close();
      }
    } finally {
      setAdding(false);
    }
  }

  if (!open) {
    return (
      <Card title={t('mcp.node.title')}>
        <p className="hint">{t('mcp.node.hint')}</p>
        <Toolbar>
          <Button variant="primary" disabled={busy} onClick={() => setOpen(true)}>
            {t('mcp.node.open')}
          </Button>
        </Toolbar>
      </Card>
    );
  }

  return (
    <Card title={t('mcp.node.title')}>
      <p className="hint">{t('mcp.node.hint')}</p>
      <div className="form">
        <Field label={t('mcp.node.address')} hint={t('mcp.node.addressHint')}>
          <input
            className="input mono"
            value={address}
            onChange={(e) => { setAddress(e.target.value); setResult(null); }}
            placeholder="192.168.3.200"
            spellCheck={false}
          />
        </Field>
        <Field label={t('mcp.node.token')} hint={t('mcp.node.tokenHint')}>
          <input
            className="input mono"
            type="password"
            value={token}
            onChange={(e) => { setToken(e.target.value); setResult(null); }}
            autoComplete="off"
            spellCheck={false}
          />
        </Field>
        <Field label={t('mcp.node.id')}>
          <input
            className="input mono"
            value={id}
            onChange={(e) => setId(e.target.value)}
            placeholder={normalized ? deriveNodeId(normalized.host) : ''}
            spellCheck={false}
          />
        </Field>
        <Field label={t('mcp.node.name')}>
          <input
            className="input"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={normalized ? deriveNodeName(normalized.host) : ''}
          />
        </Field>
        {error && <p className="hint hint--danger" role="alert">{error}</p>}
        {result?.ok && (
          <p className="hint" role="status">
            {t('mcp.node.ok', { n: result.toolCount, groups: result.groups.join(', ') || '—' })}
          </p>
        )}
        {result && !result.ok && (
          <p className="hint hint--danger" role="alert">
            {t(`mcp.node.err.${result.kind}`, { detail: result.detail })}
          </p>
        )}
        <Toolbar>
          <Button disabled={busy || testing || adding} onClick={() => { void test(); }}>
            {testing ? t('mcp.node.testing') : t('mcp.node.test')}
          </Button>
          <Button
            variant="primary"
            disabled={busy || testing || adding}
            onClick={() => { void add(); }}
          >
            {adding ? t('mcp.installing') : t('mcp.node.add')}
          </Button>
          <Button variant="ghost" disabled={testing || adding} onClick={close}>
            {t('mcp.node.close')}
          </Button>
        </Toolbar>
      </div>
    </Card>
  );
}
