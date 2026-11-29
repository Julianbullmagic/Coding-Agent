import { classifySource } from '../out/src/self-heal.js';
console.log(classifySource(new Error('Insufficient Balance (request_id: 49e08a61)')));
console.log(classifySource(new Error('error: src refspec HEAD does not match any')));
console.log(classifySource(new Error('Model check request failed while reaching api.deepseek.com: could not resolve the host name (DNS lookup failed).')));
