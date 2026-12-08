import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { MediaRuntime, evaluateFileReport } from '../dist/index.js';
const cases = JSON.parse(await readFile(new URL('./fixtures/inspection-policy.json', import.meta.url), 'utf8'));
for (const fixture of cases) test(`inspection policy: ${fixture.name}`, async () => {
  const client = new MediaRuntime({ apiKey: 'fixture-key', maxRetries: 0,
    fetch: async () => Response.json(fixture.response) });
  if (fixture.invalid) {
    await assert.rejects(client.jobs.getSecurityReport('job_fixture'), /Invalid file inspection response/);
    return;
  }
  const result = await client.jobs.getSecurityReport('job_fixture');
  const decision = evaluateFileReport(result, fixture.policy);
  assert.equal(decision.accepted, fixture.accepted);
  if (fixture.reason) assert.ok(decision.reasons.includes(fixture.reason), decision.reasons.join(','));
  if (result.report?.archive) {
    assert.equal(result.report.archive.entriesAttempted, fixture.response.report.archive.entries_attempted);
    assert.equal(result.report.archive.entriesFullyInspected, fixture.response.report.archive.entries_fully_inspected);
  }
  for (const [i, finding] of (result.report?.findings ?? []).entries()) {
    for (const key of ['code','chunk','marker','message']) assert.equal(finding[key],fixture.response.report.findings[i][key]);
  }
});
test('authenticated evidence ZIP is bytes; API errors stay errors', async () => {
  const zip = new Uint8Array([80,75,3,4,0,255,128]);
  const api = new MediaRuntime({apiKey:'fixture-key', maxRetries:0, fetch:async (url, init) => {
    assert.ok(String(url).endsWith('/jobs/job_fixture/security-bundle'));
    assert.equal(init.headers.get('X-API-Key'), 'fixture-key');
    assert.equal(init.headers.get('Accept'), 'application/zip');
    assert.equal(init.redirect, 'error');
    return new Response(zip, {headers:{'Content-Type':'application/zip'}});
  }});
  assert.deepEqual(await api.jobs.getSecurityBundle('job_fixture'), zip);
  for (const status of [404,409,410,503]) {
    const failure = new MediaRuntime({apiKey:'fixture',maxRetries:0,fetch:async()=>Response.json({detail:'Unavailable'},{status})});
    await assert.rejects(failure.jobs.getSecurityBundle('job_fixture'), error=>error.status===status);
  }
});
test('invalid sanitization combinations fail before network access', async () => {
  let calls=0;
  const api=new MediaRuntime({apiKey:'fixture',fetch:async()=>{calls++;throw Error('unexpected request');}});
  for (const security of [
    {enabled:true,tier:'standard',deepValidation:true},
    {enabled:true,tier:'premium',sanitization:'jpeg'},
    {enabled:true,tier:'premium',deepValidation:true,sanitization:'jpeg',mode:'enforce'},
  ]) await assert.rejects(api.jobs.create({source:'./does-not-exist.jpg',outputs:[],security}), /Invalid/);
  assert.equal(calls,0);
});
