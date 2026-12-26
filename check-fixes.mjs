import { readFileSync } from 'fs';
const a = readFileSync('out/src/agent.js', 'utf8');
const r = readFileSync('out/src/repo-bootstrap.js', 'utf8');
console.log('agent retry fix:', a.includes('requestJsonWithRetry'));
console.log('agent interpretDeepSeekError:', a.includes('interpretDeepSeekError'));
console.log('repo-bootstrap ensureHeadForPush:', r.includes('ensureHeadForPush'));
