// Configuration and snapshot shapes for AppHost. Kept separate from the class so
// the composition root stays focused on wiring and these types are easy to read.
import type {
  Agent,
  Group,
  Message,
  Skill,
  MemoryRecord,
  AuditRecord,
  UsageEntry,
  Identifier,
} from '../contracts/domain.ts';
import type { AgentAdapter } from '../core/adapters/agent-adapter.ts';
import type { AgentInstaller, CommandRunner } from '../core/agents/agent-installer.ts';
import type { RoundEndedSummary } from '../core/conversation/group-engine.ts';
import type { RemoteAccess } from '../core/remote/remote-access.ts';
import type { MemoryService } from '../core/recall/memory-service.ts';
import type { SecretsCodec } from '../core/models/credentials.ts';
import type { CredentialStore } from '../core/models/types.ts';
import type { UpdateService } from './update-service.ts';
import type { DesktopWindowAction } from '../contracts/ipc.ts';

/** Files, directories and persisted settings the host reads or writes. */
export interface HostStorageConfig {
  dbPath?: string;
  /**
   * Absolute path of the credential file. When absent, secrets live in memory only
   * and a restart requires re-entering the key. When present, they persist there.
   */
  credentialsPath?: string;
  /**
   * Seals each secret before it reaches disk: the desktop shell supplies the OS
   * keystore here, so the file on disk holds ciphertext rather than a key.
   *
   * Without it a configured `credentialsPath` stores plaintext, which is only right
   * for a headless development run the person asked for explicitly.
   */
  secretsCodec?: SecretsCodec;
  /** directory that owns the private runtime */
  runtimeDir?: string;
  /** extra catalog entries, as JSON text; malformed input is reported, not fatal */
  catalogDocument?: string;
  /** path to a catalog file to read at startup */
  catalogPath?: string;
  /**
   * Extra directories to search for node/npm before PATH.
   *
   * A portable Node install (for example extracted straight to D:\) is not on
   * PATH, and the app would otherwise report "npm missing" forever. The person
   * can point us at it once; it is remembered beside the database.
   */
  toolchainDirs?: string[];
  /** root for per-agent worktrees; defaults to a directory beside the database */
  worktreeRoot?: string;
}

/** Dependencies and side-effect hooks injected by the shell or by tests. */
export interface HostServiceConfig {
  adapter?: AgentAdapter;
  clock?: () => number;
  pairingCodeFactory?: () => string;
  credentials?: CredentialStore;
  fetchImpl?: typeof fetch;
  /**
   * Fetch for update traffic only. The desktop shell supplies Chromium's
   * network stack here (system proxy + OS certificates); headless runs fall
   * back to `fetchImpl`. Kept separate so model traffic keeps Node's stack.
   */
  updateFetchImpl?: typeof fetch;
  /** injected in tests so no real process is spawned */
  agentInstaller?: AgentInstaller;
  /** injectable process runner for git, so tests never spawn one */
  worktreeRunner?: CommandRunner;
  /** in-client update service; tests inject one with a fake fetch/spawn */
  updateService?: UpdateService;
}

/** Identity and advisory presentation hooks. None of these affect round logic. */
export interface HostPresentationConfig {
  appName?: string;
  appVersion?: string;
  /** optional diagnostic sink; the desktop shell wires this to the startup log */
  log?: (step: string, detail?: string) => void;
  /**
   * Presentation hook for a finished round. The desktop shell plugs the native
   * notification in here; headless runs simply leave it out. It is advisory and
   * must never affect the round itself.
   */
  notify?: (summary: RoundEndedSummary) => void;
}

export interface HostConfig extends HostStorageConfig, HostServiceConfig, HostPresentationConfig {}

export interface HostSnapshot {
  agents: Agent[];
  groups: Group[];
  messages: Record<Identifier, Message[]>;
  skills: Skill[];
  memories: MemoryRecord[];
  injections: ReturnType<MemoryService['export']>['injections'];
  audits: AuditRecord[];
  devices: ReturnType<RemoteAccess['trustedDevices']>;
  usage: Record<string, UsageEntry>;
  ledgerHardStops: string[];
}

/**
 * Optional hook owned by whoever can bring up TLS (serve.ts or the Electron main
 * process). Keeping it behind an interface means the host stays transport-agnostic
 * while the UI still has one dispatch path for every action.
 */
export interface RemoteController {
  start(): Promise<{ url: string; fingerprint: string; certFingerprint: string }>;
  pairingQr(): Promise<{ svg: string | null; code: string | null; url?: string; fingerprint?: string }>;
  stop(): Promise<void>;
}

/**
 * Optional hook owned by whoever owns the desktop window, which is the Electron
 * main process and nothing else. Like `RemoteController`, it keeps the host free
 * of Electron while the app menu still has one dispatch path; a headless run
 * leaves it out and the channel answers `ok: false`.
 */
export interface DesktopController {
  /** Performs one window action; throws when the shell cannot perform it. */
  perform(action: DesktopWindowAction): void;
}
