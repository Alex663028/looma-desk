import { MIGRATIONS, SCHEMA_VERSION, type Migration } from './schema.ts';

export class MigrationPlanError extends Error {}

// Pure planner: determines which migrations are pending, without a DB driver.
export function planMigrations(appliedVersions: number[], available: Migration[] = MIGRATIONS): Migration[] {
  const applied = new Set(appliedVersions);
  const pending = available.filter((m) => !applied.has(m.version)).sort((a, b) => a.version - b.version);

  const versions = available.map((m) => m.version);
  if (new Set(versions).size !== versions.length) {
    throw new MigrationPlanError('Duplicate migration version detected');
  }
  for (const v of appliedVersions) {
    if (v > SCHEMA_VERSION) throw new MigrationPlanError(`Applied version ${v} exceeds schema version ${SCHEMA_VERSION}`);
    if (!versions.includes(v)) throw new MigrationPlanError(`Applied version ${v} has no matching migration`);
  }
  // Contiguity: never skip a version.
  const sortedAvailable = [...versions].sort((a, b) => a - b);
  for (let i = 0; i < sortedAvailable.length; i += 1) {
    const expected = i + 1;
    if (sortedAvailable[i] !== expected) {
      throw new MigrationPlanError(`Migration gap at version ${expected}`);
    }
  }
  return pending;
}

export function describePlan(pending: Migration[]): string {
  if (pending.length === 0) return 'schema is up to date';
  return pending.map((m) => `v${m.version} ${m.name} (${m.statements.length} statements)`).join(', ');
}
