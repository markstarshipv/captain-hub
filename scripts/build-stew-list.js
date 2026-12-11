// Builds private/stew-list.xlsx, the stewardess contact list Mark asked for
// on 2026-12-11. The file is served only through the manager-PIN gated route
// GET /cash/export/stew-list.xlsx (see modules/cash.js); it must never be
// placed under public/. Rerun with: node scripts/build-stew-list.js
'use strict';
const path = require('path');
const ExcelJS = require('exceljs');

const HEADERS = ['First Name', 'Last Name', 'Phone', 'Email', 'Instagram', 'Worked With Us Before', 'Notes'];
const ROWS = [
  ['Ilani', 'Obando', '+17862139747', 'Ilaniobando@gmail.com', '@ilani.nani', 'Yes',
    'Bilingual English/Spanish. FIU marketing degree. Two years as a hostess at Kiki on the River. Started aboard Starship V Dec 11, 2026; W-9 and NDA received Dec 11, 2026.'],
  ['Franchesca', '', '+1 (786) 961-1431', '', '', 'Yes',
    'Referred by Kori. Has worked aboard Starship V before. Not available for the Dec 12, 2026 outing.'],
  ['Daniela', '', '+1 (786) 523-2677', '', '', 'No',
    'Introduced by Shack on Dec 7, 2026. Available for the Dec 12, 2026 weekend. Has not worked aboard yet.'],
  ['Christina', 'Cespedes', '', '', '', 'No',
    'Restaurant background; recently left her job. Candidate, not yet worked aboard.'],
  ['E-liz', '', '+18027354560', '', '', 'No',
    'Candidate who asked whether the position was still open. Not yet worked aboard.'],
  ['Jamie', 'Sharpe', '+16033438668', '', '', 'No',
    'Replied to the hostess post Dec 9, 2026. Candidate, not yet worked aboard.'],
  ['Manda Panda', '', '+14157996747', '', 'Display name only; handle not captured', 'No',
    'Instagram contact; looking for a side gig. Candidate, not yet worked aboard.'],
  ['Andres', 'Sanchez', '+17547159032', '', '', 'No',
    'No yacht experience; told the job is mostly cleaning and serving; definitely interested. Not yet worked aboard.'],
  ['Jennifer', 'Sills', '+12489155957', '', '', 'No',
    'PA-C (physician assistant, certified). Candidate.'],
  ['Maleia Stew Rockstar', 'Mikesell', '', '', '', 'No', ''],
  ['Diana', 'Musalyamova', '+1 (786) 583-3883', 'luckymdiana@gmail.com', '', 'Yes',
    'Current stewardess aboard Starship V, started around Dec 1, 2026. W-9 received Dec 4, 2026. From Russia.'],
];

async function main() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Stewardesses');
  const header = ws.addRow(HEADERS);
  header.font = { bold: true };
  for (const r of ROWS) ws.addRow(r);
  ws.columns = [
    { width: 20 }, // First Name
    { width: 16 }, // Last Name
    { width: 19 }, // Phone
    { width: 26 }, // Email
    { width: 34 }, // Instagram
    { width: 14 }, // Worked With Us Before
    { width: 90 }, // Notes
  ];
  ws.getColumn(7).alignment = { wrapText: true, vertical: 'top' };
  const out = path.join(__dirname, '..', 'private', 'stew-list.xlsx');
  await wb.xlsx.writeFile(out);
  console.log('Wrote', out);
}

main().catch((e) => { console.error(e); process.exit(1); });
