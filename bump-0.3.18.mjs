import { readFileSync, writeFileSync } from 'fs';
for (const f of ['package.json', 'package-lock.json']) {
    const p = JSON.parse(readFileSync(f, 'utf8'));
    p.version = '0.3.18';
    if (p.packages && p.packages['']) p.packages[''].version = '0.3.18';
    writeFileSync(f, JSON.stringify(p, null, 2) + '\n');
}
console.log('version bumped to 0.3.18');
