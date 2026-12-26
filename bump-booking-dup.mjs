import { readFileSync, writeFileSync } from 'fs';
const p = 'package.json';
const j = JSON.parse(readFileSync(p, 'utf8'));
j.version = '0.3.22';
writeFileSync(p, JSON.stringify(j, null, 2) + '\n');
console.log('bumped to', j.version);
