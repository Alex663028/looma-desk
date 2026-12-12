// Side-effect entry guard. Imported *first* by serve.ts so it is evaluated before
// `app-host.ts` pulls in `node:sqlite`: an ESM import list is evaluated in source
// order, and a missing builtin would otherwise throw during module linking, before
// any line of the program could explain itself.
import { assertSqlite } from './runtime-guard.ts';

assertSqlite();
