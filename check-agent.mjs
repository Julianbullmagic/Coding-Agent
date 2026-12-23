import { readFileSync } from 'fs';
const s = readFileSync('src/agent.ts', 'utf8');
console.log('interpretDeepSeekError:', s.includes('interpretDeepSeekError'));
console.log('requestJsonWithRetry:', s.includes('requestJsonWithRetry'));
console.log('raw requestJson<DeepSeekResponse call sites:');
const lines = s.split('\n');
lines.forEach((l, i) => {
    if (l.includes('requestJson<') || l.toLowerCase().includes('insufficient')) {
        console.log(`${i + 1}: ${l.trim().slice(0, 140)}`);
    }
});
