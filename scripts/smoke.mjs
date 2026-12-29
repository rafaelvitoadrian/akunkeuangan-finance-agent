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
let model;
for (let attempt = 1; attempt <= 3; attempt++) {
  const health = await get('/health');
  ({model} = await health.json());
  if (health.status === 200 && model?.ok) break;
  console.log(`Model check ${attempt}: ${model?.code || health.status}`);
  if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 65000));
}
assert(model?.ok, `The AI model does not answer (${model?.code}). Check AKUN_AI_CUSTOM_* in Cloudflare and the model router.`);
console.log('The AI model answers.');
