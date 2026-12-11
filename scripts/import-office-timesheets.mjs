// node scripts/import-office-timesheets.mjs <private snapshot.json> <target.db>
// One atomic insert. Existing periods cannot be overwritten.
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {importSheets} from '../src/staff-timesheet.mjs';
const [, , source, target] = process.argv;
if (!source || !target) throw Error('Укажите закрытый JSON со снимком табелей и путь к базе');
const snapshot=JSON.parse(fs.readFileSync(source,'utf8'));
process.umask(0o077);
const db=new DatabaseSync(target);
try { importSheets(db,snapshot); console.log('Импортированы периоды',Object.keys(snapshot.months)); }
finally { db.close(); }
