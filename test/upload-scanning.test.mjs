import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { MediaRuntime } from '../dist/index.js';
const response = data => new Response(JSON.stringify(data), {headers:{'Content-Type':'application/json'}});
test('pending scan returns only a cleared source', async () => {
 let count=0;
 const client=new MediaRuntime({apiKey:'test',fetch:async url=>{
  assert.equal(new URL(url).searchParams.get('source'),'gs://private/input');
  return response(++count===1 ? {status:'pending'} : {status:'clean',file_uri:'gs://approved/clean'});
 }});
 assert.equal(await client.uploads.waitForScan('gs://private/input',{pollIntervalMs:1}),'gs://approved/clean');
 assert.equal(count,2);
});
test('blocked and malformed results fail closed', async () => {
 for(const result of [{status:'blocked',reason:'threat_detected'},{status:'clean'},{status:'unknown'}]) {
  const client=new MediaRuntime({apiKey:'test',fetch:async()=>response(result)});
  await assert.rejects(client.uploads.waitForScan('gs://private/input'),e=>result.status==='blocked'?e.code==='upload_blocked':e.status===502);
 }
});
test('cancellation and deadline stop polling', async () => {
 const client=new MediaRuntime({apiKey:'test',fetch:async()=>response({status:'pending'})});
 await assert.rejects(client.uploads.waitForScan('gs://private/input',{timeoutMs:10,pollIntervalMs:100}),/remains private/);
 const controller=new AbortController();controller.abort(new Error('cancelled'));
 await assert.rejects(client.uploads.waitForScan('gs://private/input',{signal:controller.signal}),/cancelled/);
});
test('job submission uses approved URI after upload without storage credentials leaking', async () => {
 const dir=await mkdtemp(join(tmpdir(),'upload-client-'));const file=join(dir,'image.png');await writeFile(file,'fixture');let count=0;
 try {
  const client=new MediaRuntime({apiKey:'private-key',fetch:async(url,init={})=>{
   count++;
   if(String(url).endsWith('/upload-url'))return response({upload_url:'https://storage.test/upload',file_uri:'gs://private/input',upload_headers:{},scan_required:true,max_bytes:1024});
   if(String(url)==='https://storage.test/upload'){
    assert.equal(new Headers(init.headers).get('X-API-Key'),null);await new Response(init.body).arrayBuffer();return new Response('');
   }
   if(String(url).includes('/uploads/status?'))return response({status:'clean',file_uri:'gs://approved/clean'});
   assert.equal(JSON.parse(init.body).source,'gs://approved/clean');return response({job_id:'job_scanned',status:'queued',tier:'standard'});
  }});
  assert.equal((await client.jobs.create({source:file,outputs:[{type:'webp',preset:'webp_default'}]})).id,'job_scanned');assert.equal(count,4);
 }finally{await rm(dir,{recursive:true,force:true});}
});

function scanningGateway(record, { policy = { status: 200, body: { scan_required: true, max_bytes: 1024 } } } = {}) {
 const calls = [];
 const fetch = async (url, init = {}) => {
  const u = new URL(url); const body = init.body ? JSON.parse(init.body) : undefined;
  calls.push({ path: u.pathname.replace(/^\/v1/, ''), method: init.method ?? 'GET', body, source: u.searchParams.get('source') });
  if (u.pathname.endsWith('/uploads/policy')) return Response.json(policy.body, { status: policy.status });
  if (u.pathname.endsWith('/uploads/import')) return response({ file_uri: `gs://quarantine/incoming/acc_test/${'a'.repeat(32)}/input`, status: 'pending', scan_required: true });
  if (u.pathname.endsWith('/uploads/status')) return response({ status: 'clean', file_uri: `gs://approved/scanned/acc_test/cleared_${calls.filter(c => c.path === '/uploads/status').length}` });
  record.push(body); return response({ job_id: 'job_scanned', status: 'QUEUED', tier: 'standard' });
 };
 return { calls, fetch };
}

test('scan-required accounts import remote and legacy sources, then submit only cleared copies', async () => {
 const jobs = []; const gateway = scanningGateway(jobs);
 const client = new MediaRuntime({ apiKey: 'test', fetch: gateway.fetch });
 await client.jobs.create({ inputs: [{ source: 'https://cdn.example.test/a.mp4' }, { source: 'gs://input/db-accounts/acc_test/uploads/b.mp4' },
  { source: `gs://quarantine/incoming/acc_test/${'b'.repeat(32)}/c.mp4` }, { source: 'gs://approved/scanned/acc_test/already_1_d.mp4' }],
  outputs: [{ type: 'mp4', preset: 'mp4_720p_h264_aac' }] });
 assert.deepEqual(gateway.calls.filter(c => c.path === '/uploads/import').map(c => c.body.source),
  ['https://cdn.example.test/a.mp4', 'gs://input/db-accounts/acc_test/uploads/b.mp4']);
 assert.equal(gateway.calls.filter(c => c.path === '/uploads/policy').length, 1, 'policy is cached across sources');
 const sources = jobs[0].inputs.map(i => i.source);
 assert.ok(sources.slice(0, 3).every(s => s.startsWith('gs://approved/scanned/')), sources.join());
 assert.equal(sources[3], 'gs://approved/scanned/acc_test/already_1_d.mp4');
});

test('audiogram artwork and captions are cleared like the primary source', async () => {
 const jobs = []; const gateway = scanningGateway(jobs);
 const client = new MediaRuntime({ apiKey: 'test', fetch: gateway.fetch });
 await client.jobs.create({ source: 'gs://approved/scanned/acc_test/x_1_a.mp3', outputs: [{ type: 'mp4', preset: 'audiogram_v1',
  audiogram: { artworkSource: 'https://cdn.example.test/art.png', captionsSource: 'https://cdn.example.test/c.vtt' } }] });
 const audiogram = jobs[0].outputs[0].audiogram;
 assert.match(audiogram.artwork_source, /^gs:\/\/approved\/scanned\//);
 assert.match(audiogram.captions_source, /^gs:\/\/approved\/scanned\//);
});

test('accounts without scanning and older gateways keep existing sources unchanged', async () => {
 for (const policy of [{ status: 200, body: { scan_required: false } }, { status: 404, body: { detail: 'Not Found' } }]) {
  const jobs = []; const gateway = scanningGateway(jobs, { policy });
  const client = new MediaRuntime({ apiKey: 'test', fetch: gateway.fetch, maxRetries: 0 });
  await client.jobs.create({ source: 'https://cdn.example.test/a.mp4', outputs: ['video.web'] });
  assert.equal(jobs[0].source, 'https://cdn.example.test/a.mp4');
  assert.equal(gateway.calls.filter(c => c.path === '/uploads/import').length, 0);
 }
});

test('an import that does not return a private upload fails closed', async () => {
 const client = new MediaRuntime({ apiKey: 'test', fetch: async url => String(url).endsWith('/uploads/policy')
  ? response({ scan_required: true, max_bytes: 1 }) : response({ file_uri: 'https://cdn.example.test/a.mp4', status: 'pending' }) });
 await assert.rejects(client.uploads.admitSource('https://cdn.example.test/a.mp4'), e => e.status === 502);
});
