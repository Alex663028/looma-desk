export class CronError extends Error {}
export interface ParsedCronField { values: Set<number>; restricted: boolean }
export function parseCron(expression: string): ParsedCronField[];
export function cronMatches(parsed: ParsedCronField[], date: Date): boolean;
