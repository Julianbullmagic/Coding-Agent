import { readFileSync } from 'fs';
const checks = [
    ['out/src/agent.js', 'requestJsonWithRetry'],
    ['out/src/agent.js', 'interpretDeepSeekError'],
    ['out/src/model-check.js', 'describeNetworkError'],
    ['out/src/repo-bootstrap.js', 'ensureHeadForPush'],
];
let ok = true;
for (const [file, marker] of checks) {
    const has = readFileSync(file, 'utf8').includes(marker);
    console.log(`${has ? 'OK  ' : 'MISS'} ${file} :: ${marker}`);
    if (!has) ok = false;
}
process.exit(ok ? 0 : 1);
