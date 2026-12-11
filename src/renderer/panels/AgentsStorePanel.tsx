import React from 'react';
import { Badge, Button, Card, EmptyState } from '../components/primitives.tsx';
import type { ToolchainStatus } from '../../contracts/ipc.ts';

export type { CatalogEntry } from '../view-model/catalog-view.ts';
import type { CatalogEntry, CatalogActionOutcome, CatalogPlan } from '../view-model/catalog-view.ts';

/**
 * The agent store.
 *
 * Nothing here installs on its own. Pressing a button first asks the host for the
 * exact command, shows it, and only then offers to run it — because "install an
 * agent" means running an installer, and a wrong package name is a real supply-chain
 * risk.
 */
export function AgentsStorePanel(props: {
  entries: CatalogEntry[];
  busy: boolean;
  /** the package whose install/update/remove is running */
  busyId: string | null;
  /** the outcome of the last action, shown so a click never looks ignored */
  result: CatalogActionOutcome | null;
  /** the private runtime, when one is configured */
  runtime: { kind: string; version: string | null; path: string | null; detail: string; latestLts: string | null } | null;
  runtimeBusy: boolean;
  /** where node/npm were found when PATH does not reach them */
  toolchain: ToolchainStatus | null;
  /** the toolchain card's directory input, so an edit never silently drops saved dirs */
  dirsInput: string;
  toolchainBusy: boolean;
  /** an error from reading the catalog itself */
  error: string | null;
  onRefresh: () => void;
  onPlan: (id: string) => Promise<CatalogPlan>;
  onInstall: (id: string) => void;
  onUpdate: (id: string) => void;
  onRemove: (id: string) => void;
  onInstallRuntime: () => void;
  onSetToolchainDirs: (dirs: string[]) => void;
  /** writes the directory input back to the store */
  onSetDirsInput: (value: string) => void;
}): React.ReactElement {
  const {
    entries, busy, busyId, result, error, onRefresh, onPlan, onInstall, onUpdate, onRemove,
    runtime, runtimeBusy, onInstallRuntime,
    toolchain, dirsInput, toolchainBusy, onSetToolchainDirs, onSetDirsInput,
  } = props;
  // The input is owned by the store so an edit never silently drops the saved
  // directories: what is typed is what gets saved, nothing else.
  const [confirming, setConfirming] = React.useState<{
    id: string;
    name: string;
    command: string;
    action: 'install' | 'update' | 'remove';
  } | null>(null);
  const [planError, setPlanError] = React.useState<string | null>(null);

  const installed = entries.filter((e) => e.state === 'installed' || e.state === 'outdated');
  const outdated = entries.filter((e) => e.state === 'outdated');

  async function ask(id: string, name: string, action: 'install' | 'update' | 'remove'): Promise<void> {
    setPlanError(null);
    try {
      const plan = await onPlan(id);
      // An update is the install command re-run; it mutates the global tree the same
      // way, so it gets the same confirmation as a first install.
      const command = action === 'remove' ? plan.uninstall : plan.install;
      if (!command) {
        setPlanError(
          action === 'remove'
            ? `「${name}」没有自动卸载方式，请按官方文档手动卸载。`
            : `「${name}」没有自动安装方式，请按官方文档手动安装。`,
        );
        return;
      }
      setConfirming({ id, name, command, action });
    } catch (e) {
      setPlanError(e instanceof Error ? e.message : String(e));
    }
  }

  function confirm(): void {
    if (!confirming) return;
    if (confirming.action === 'install') onInstall(confirming.id);
    else if (confirming.action === 'update') onUpdate(confirming.id);
    else onRemove(confirming.id);
    setConfirming(null);
  }

  return (
    <div className="panel">
      <Card
        title="智能体商店"
        meta={
          <div className="toolbar">
            <span>{installed.length} 个已安装</span>
            {outdated.length > 0 && <Badge tone="attention">{outdated.length} 个可更新</Badge>}
            <Button variant="ghost" disabled={busy} onClick={onRefresh}>检测</Button>
          </div>
        }
      >
        <p className="hint">
          安装、更新和卸载都会执行官方包管理器的命令。Looma Desk 不会自动执行：
          点击后先显示确切的命令，你确认后才执行。
        </p>
        <p className="hint">
          商店只负责安装与管理这些命令行工具。群聊中的推理仍使用「模型」页绑定的
          API 模型；已安装的 CLI 暂不参与对话。
        </p>
        {(planError ?? error) && <p className="hint hint--danger">{planError ?? error}</p>}
      </Card>

      {runtime && (
        <Card
          title="内置运行时"
          meta={
            <Badge tone={runtime.kind === 'downloaded' ? 'active' : 'attention'}>
              {runtime.kind === 'downloaded' ? '已就绪' : '未安装'}
            </Badge>
          }
        >
          <p className="hint">
            安装智能体需要 Node.js。如果这台电脑上没有，Looma Desk 可以自己下载一份，
            只放在应用的数据目录里，不修改系统环境。
          </p>
          <div className="inspector__kv">
            <span className="inspector__k">状态</span>
            <span className="inspector__v">{runtime.detail}</span>
          </div>
          {runtime.version && (
            <div className="inspector__kv">
              <span className="inspector__k">版本</span>
              <span className="inspector__v">{runtime.version}</span>
            </div>
          )}
          {runtime.path && (
            <div className="inspector__kv">
              <span className="inspector__k">位置</span>
              <span className="inspector__v mono">{runtime.path}</span>
            </div>
          )}
          <div className="toolbar">
            <Button
              variant="primary"
              disabled={runtimeBusy || runtime.kind === 'downloaded'}
              onClick={onInstallRuntime}
            >
              {runtimeBusy
                ? '下载中…'
                : runtime.kind === 'downloaded'
                  ? '已安装'
                  : `下载运行时${runtime.latestLts ? ` (${runtime.latestLts})` : ''}`}
            </Button>
          </div>
          <p className="hint">
            下载会校验 SHA-256 后才解压，约 30 MB。源：nodejs.org
          </p>
        </Card>
      )}

      <Card title="工具链位置">
        <p className="hint">
          安装智能体需要 Node.js 与 npm。如果它们不在 PATH 里（例如直接解压到某个盘根），
          在这里填写它们的目录，Looma Desk 会记住，下次启动自动搜索。
        </p>
        <div className="inspector__kv">
          <span className="inspector__k">Node</span>
          <span className="inspector__v mono">{toolchain?.node ?? '未找到'}</span>
        </div>
        <div className="inspector__kv">
          <span className="inspector__k">版本</span>
          <span className="inspector__v">{toolchain?.nodeVersion ?? '—'}</span>
        </div>
        <div className="inspector__kv">
          <span className="inspector__k">{toolchain?.managerLabel ?? 'npm'}</span>
          <span className="inspector__v mono">{toolchain?.npm ?? '未找到'}</span>
        </div>
        <div className="inspector__kv">
          <span className="inspector__k">版本</span>
          <span className="inspector__v">{toolchain?.npmVersion ?? '—'}</span>
        </div>
        {toolchain?.reason && <p className="hint hint--danger">{toolchain.reason}</p>}
        <div className="toolbar">
          <input
            className="input"
            value={dirsInput}
            placeholder="例如 D:\ （多个目录用分号分隔）"
            onChange={(e) => onSetDirsInput?.(e.target.value)}
            disabled={toolchainBusy}
          />
          <Button
            variant="primary"
            disabled={toolchainBusy}
            onClick={() => {
              const dirs = dirsInput
                .split(/[;,]/)
                .map((dir) => dir.trim())
                .filter((dir) => dir.length > 0);
              // An empty input clears the saved list, so the app goes back to
              // searching PATH only; passing [] through is what makes that work.
              void onSetToolchainDirs(dirs);
            }}
          >
            {toolchainBusy ? '检查中…' : dirsInput.trim() ? '保存并检查' : '清空并检查'}
          </Button>
        </div>
        {toolchain?.dirs.length ? (
          <p className="hint">
            已记住：{toolchain.dirs.join('；')}
          </p>
        ) : null}
      </Card>

      {confirming && (
        <Card title={confirming.action === 'remove' ? '确认卸载' : '确认安装'}>
          <p className="lede">
            {confirming.action === 'remove' ? '即将卸载' : confirming.action === 'update' ? '即将更新' : '即将安装'}「{confirming.name}」，
            将执行：
          </p>
          <pre className="md__code"><code>{confirming.command}</code></pre>
          <p className="hint">
            这条命令会修改这台电脑上的全局 npm 包。如果你不确认它来自官方文档，请先取消并核对。
          </p>
          <div className="toolbar">
            <Button variant="primary" onClick={confirm}>确认执行</Button>
            <Button variant="ghost" onClick={() => setConfirming(null)}>取消</Button>
          </div>
        </Card>
      )}

      {result && (
        <Card
          title={result.ok ? '操作完成' : '操作失败'}
          meta={<Badge tone={result.ok ? 'active' : 'danger'}>{result.ok ? '成功' : '失败'}</Badge>}
        >
          <p className={result.ok ? 'lede' : 'hint hint--danger'}>{result.detail}</p>
          {result.command && <p className="hint mono">执行了：{result.command}</p>}
          {!result.ok && (
            <p className="hint">
              如果命令本身没问题，可能是网络或权限问题。也可以手动在终端里执行上面这条命令，
              看它自己的报错。
            </p>
          )}
        </Card>
      )}

      {entries.length === 0 ? (
        <Card title="目录">
          <EmptyState title="没有可用的智能体" hint="点击「检测」读取本机已安装的智能体。" />
        </Card>
      ) : (
        <Card title="可安装的智能体">
          <ul className="rows">
            {entries.map((e) => (
              <li className="row" key={e.id}>
                <div className="row__main">
                  <span className="row__name">
                    {e.name}{' '}
                    <Badge tone={stateTone(e.state)}>{stateLabel(e)}</Badge>{' '}
                    {!e.verified && <Badge tone="attention">安装方式未验证</Badge>}
                  </span>
                  <span className="row__sub">{e.description}</span>
                  <span className="row__meta">
                    {e.publisher} · <span className="mono">{e.binary}</span> · {e.license}
                    {e.installedVersion ? ` · 已装 ${e.installedVersion}` : ''}
                    {e.latestVersion ? ` · 最新 ${e.latestVersion}` : ''}
                  </span>
                  {e.warning && <span className="hint hint--danger">{e.warning}</span>}
                </div>
                <div className="row__side">
                  {busyId === e.id ? (
                    <Badge tone="attention">{busy ? '处理中…' : '处理中…'}</Badge>
                  ) : (
                    <>
                  {e.state === 'outdated' && (
                    <Button variant="primary" disabled={busy} onClick={() => { void ask(e.id, e.name, 'update'); }}>更新</Button>
                  )}
                  {(e.state === 'installed' || e.state === 'outdated' || e.state === 'unreadable') ? (
                    <Button variant="danger" disabled={busy} onClick={() => { void ask(e.id, e.name, 'remove'); }}>
                      卸载
                    </Button>
                  ) : (
                    <Button
                      variant="primary"
                      disabled={busy || e.kind !== 'npm'}
                      onClick={() => { void ask(e.id, e.name, 'install'); }}
                    >
                      安装
                    </Button>
                  )}
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <Card title="说明">
        <ul className="rows">
          <li className="row">
            <div className="row__main">
              <span className="row__name">安装到哪里</span>
              <span className="row__meta">
                全局 npm 目录。装好后二进制会在 PATH 上，Looma Desk 只做检测和版本显示。
              </span>
            </div>
          </li>
          <li className="row">
            <div className="row__main">
              <span className="row__name">为什么有的显示「未验证」</span>
              <span className="row__meta">
                只有核对过官方文档的包才会自动安装。其余需要你确认，避免装错包。
              </span>
            </div>
          </li>
          <li className="row">
            <div className="row__main">
              <span className="row__name">许可证</span>
              <span className="row__meta">
                每个智能体有自己的许可证。商用前请自行确认，特别是标注 BSL 的。
              </span>
            </div>
          </li>
        </ul>
      </Card>
    </div>
  );
}

function stateTone(state: string): 'active' | 'attention' | 'muted' | 'danger' {
  switch (state) {
    case 'installed': return 'active';
    case 'outdated': return 'attention';
    case 'unreadable': return 'danger';
    default: return 'muted';
  }
}

function stateLabel(entry: CatalogEntry): string {
  switch (entry.state) {
    case 'installed': return '已安装';
    case 'outdated': return '可更新';
    case 'unreadable': return '版本不可读';
    case 'manual': return '需手动安装';
    default: return '未安装';
  }
}
