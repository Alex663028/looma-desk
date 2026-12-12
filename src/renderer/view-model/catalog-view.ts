// The shape the store hands the agent store panel.
//
// It lives in a .ts file so the non-JSX projects (core, tests) can import it; a type
// declared inside a component file forces every importer to understand TSX.

export interface CatalogEntry {
  id: string;
  name: string;
  publisher: string;
  description: string;
  kind: string;
  binary: string;
  license: string;
  homepage: string | null;
  /** the package's declared Node.js floor, when it declares one */
  minimumNodeVersion?: string | null;
  /** false when the recipe has not been confirmed against the publisher's docs */
  verified: boolean;
  state: string;
  installedVersion: string | null;
  latestVersion: string | null;
  detail: string;
  warning: string | null;
}

export interface CatalogActionOutcome {
  id: string;
  ok: boolean;
  detail: string;
  /** the exact command that ran, so a failure can be reproduced by hand */
  command: string;
}

export interface CatalogPlan {
  install: string;
  uninstall: string;
  check: string;
  needsConfirmation: boolean;
}

export interface PreflightCheckView {
  id: string;
  outcome: string;
  title: string;
  detail: string;
}

export interface PreflightView {
  checks: PreflightCheckView[];
  canProceed: boolean;
  summary: string;
}
