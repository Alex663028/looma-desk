export interface LockPackage {
  name: string;
  version: string;
}

export interface SbomLicenseChoice {
  license: { name: string };
}

export interface SbomComponent {
  type: 'library';
  'bom-ref': string;
  name: string;
  version: string;
  purl: string;
  licenses: SbomLicenseChoice[];
}

export interface SbomDocument {
  $schema: string;
  bomFormat: 'CycloneDX';
  specVersion: '1.5';
  serialNumber: string;
  version: number;
  metadata: {
    tools: { vendor: string; name: string; version: string }[];
    component: {
      type: 'application';
      'bom-ref': string;
      name: string;
      version: string;
      licenses: SbomLicenseChoice[];
    };
  };
  components: SbomComponent[];
  dependencies: { ref: string; dependsOn: string[] }[];
}

export function parseLockfilePackages(lockfileText: string): LockPackage[];
export function buildSbom(root?: string): SbomDocument;
export function renderSbom(sbom: SbomDocument): string;
export function writeSbom(root: string, outPath: string): { path: string; components: number };
