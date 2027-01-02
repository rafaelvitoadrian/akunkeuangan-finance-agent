import assert from 'node:assert/strict';
const origin = process.env.AGENT_PUBLIC_URL || 'https://akunkeuangan-finance-agent.bloksbgt.workers.dev';
const get = (path) => fetch(origin + '/__akun/agent' + path, {signal:AbortSignal.timeout(60000)});
const config = await get('/config');
assert.equal(config.status,200);
assert.equal((await config.json()).enabled,true);
const anonymous = await get('/threads');
assert.equal(anonymous.status,401);
console.log('Agent enabled; anonymous history access rejected.');
// The model is really asked. A failure is remembered for a minute, so wait it out.
let up = false;
for (let attempt = 1; !up; attempt++) {
  const health = await get('/health');
  up = health.status === 200 && (await health.json()).status === 'UP';
  if (up || attempt === 3) break;
  console.log(`Model check ${attempt}: ${health.status}`);
  await new Promise((resolve) => setTimeout(resolve, 65_000));
}
assert(up, `The AI model does not answer. Check the server log and AKUN_AI_CUSTOM_* on ${origin}.`);
console.log('The AI model answers.');
