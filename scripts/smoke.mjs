import assert from 'node:assert/strict';
const origin = process.env.AGENT_PUBLIC_URL || 'https://akunkeuangan-finance-agent.bloksbgt.workers.dev';
const config = await fetch(origin + '/__akun/agent/config', {signal:AbortSignal.timeout(30000)});
assert.equal(config.status,200);
assert.equal((await config.json()).enabled,true);
const anonymous = await fetch(origin + '/__akun/agent/threads', {signal:AbortSignal.timeout(30000)});
assert.equal(anonymous.status,401);
console.log('Agent enabled; anonymous history access rejected.');
