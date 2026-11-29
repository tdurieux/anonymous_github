#!/usr/bin/env node
// Synthetic, isolated local VictoriaLogs. Never reads application .env or production data.
require('ts-node/register/transpile-only');
const { fetch } = globalThis;
const { setTimeout } = require('node:timers');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const { investigateLogs, logOptions, issueRecords } = require('../src/server/admin-log-investigation');
const { buildIssues } = require('../src/server/admin-error-issues');
const name = 'admin-logs-test-' + randomUUID().slice(0,8);
const image = fs.readFileSync('deploy/logging/compose.yml','utf8').match(/image: (victoriametrics\/victoria-logs:[^\s]+)/)[1];
const docker = (...args) => execFileSync('docker', args, {encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));
(async () => {
  docker('run','--rm','-d','--name',name,'--memory','256m','--cpus','0.5','-p','127.0.0.1::9428',image);
  try {
    process.env.ADMIN_LOG_URL = 'http://' + docker('port',name,'9428');
    delete process.env.ADMIN_LOG_VECTOR_URL;
    let ready = false;
    for (let n=0;n<30;n++) { try { if ((await fetch(process.env.ADMIN_LOG_URL+'/health')).ok) {ready=true;break;} } catch { /* Backend startup may take a moment. */ } await sleep(500); }
    assert(ready);
    const requestId=randomUUID(),jobId=randomUUID();
    const records=['api','streamer','worker'].map((service,i)=>({timestamp:new Date(Date.now()-10000+i).toISOString(),event:i===2?'job_failed':'request_completed',severity:'error',service,module:'queue',status:502,errorCode:'upstream_error',release:'abcdef1',requestId,...(i===2?{jobId}:{}),url:'private-owner/private-repository?token=secret',body:'<script>secret</script>'}));
    records.push({...records[0],requestId:randomUUID(),timestamp:new Date(Date.now()-5000).toISOString()});
    records.push({...records[0], release:'abcdef0', timestamp:new Date(Date.now()-2*60*60*1000).toISOString()});
    const ingest = await fetch(process.env.ADMIN_LOG_URL+'/insert/jsonline?_time_field=timestamp', {method:'POST',body:records.map(JSON.stringify).join('\n'),headers:{'Content-Type':'application/stream+json'}});
    assert(ingest.ok); await sleep(2000);
    const errors=await investigateLogs(logOptions({service:'api',release:'abcdef1'}));
    assert.equal(errors.state,'stale'); assert.equal(errors.groups.length,1); assert.equal(errors.groups[0].count,2); assert.equal(errors.groups[0].affectedRequests,2); assert.equal(errors.groups[0].regression,'known'); assert.equal(errors.baseline.partial,false);
    assert(!JSON.stringify(errors).includes('private-owner')); assert(!JSON.stringify(errors).includes('secret'));
    const timeline=await investigateLogs(logOptions({kind:'jobId',id:jobId},true),true);
    assert.equal(timeline.state,'ready'); assert.deepEqual([...new Set(timeline.events.map(row=>row.service))].sort(),['api','streamer','worker']);
    console.log('PASS real filtered grouping, privacy projection and job→request cross-service correlation');
    // Issue list queries: identity filter, failed external calls and the slow/interrupted counts are valid LogsQL.
    const issueId=randomUUID(), now=Date.now();
    const issueRows=[{timestamp:new Date(now-3000).toISOString(),severity:'error',service:'api',event:'application_log',module:'route',errorCode:'upstream_error',status:502,release:'fedcba9',requestId:issueId,repoId:'issue-repo',route:'/api/repo/:repoId/file/:path'},
      {timestamp:new Date(now-3100).toISOString(),severity:'info',service:'api',event:'external_request',module:'external-request',requestId:issueId,upstreamHost:'api.github.com',upstreamStatus:502,ms:600,release:'fedcba9'},
      {timestamp:new Date(now-3200).toISOString(),severity:'warn',service:'api',event:'request_slow',module:'requests',status:200,requestId:randomUUID(),repoId:'issue-repo',release:'fedcba9'},
      {timestamp:new Date(now-3300).toISOString(),severity:'info',service:'api',event:'application_log',module:'route',errorCode:'file_not_found',status:404,repoId:'issue-repo',release:'fedcba9'}];
    assert((await fetch(process.env.ADMIN_LOG_URL+'/insert/jsonline?_time_field=timestamp',{method:'POST',body:issueRows.map(JSON.stringify).join('\n'),headers:{'Content-Type':'application/stream+json'}})).ok); await sleep(2000);
    const issueSource=await issueRecords({window:'1h',start:new Date(now-3600000).toISOString(),end:new Date().toISOString(),service:'',repoId:'issue-repo',userId:''});
    assert.equal(issueSource.state,'ready'); assert.deepEqual(issueSource.noise,{slow:1,interrupted:0}); assert.equal(issueSource.external.length,1);
    const issueList=buildIssues(issueSource.records,{start:issueSource.start,end:issueSource.end,external:issueSource.external});
    assert.equal(issueList.issues.length,1); assert.equal(issueList.issues[0].cause.source,'github'); assert.equal(issueList.expected.count,1);
    console.log('PASS issue list: repoId filter, external calls, expected responses and noise counts');
    // Run the deployed collector program in its pinned Vector image, then ingest
    // its real output alongside historical absent/explicit-unknown releases.
    const vectorImage = fs.readFileSync('deploy/logging/compose.yml','utf8').match(/image: (timberio\/vector:[^\s]+)/)[1];
    const app = {timestamp:new Date().toISOString(),severity:'error',service:'api',event:'application_log',module:'queue',errorCode:'upstream_error'};
    const edgeIds = [200,429,502,504].map(()=>randomUUID());
    const source = [undefined,'unknown','abcdef1'].map(release=>({file:'/host/docker/fixture/log.json',message:JSON.stringify({attrs:{tag:'api'},log:JSON.stringify({...app,release})})}));
    source.push(...[200,429,502,504].map((status,i)=>({file:'/host/nginx/anonymous.access.json',message:JSON.stringify({time:new Date().toISOString(),status,app_request_id:edgeIds[i],request_time:0.1,upstream_header_time:0.01})})));
    const collected = execFileSync('docker',['run','--rm','-i','--network','none','--memory','256m',vectorImage,'vrl','-i','/dev/stdin',fs.readFileSync('deploy/logging/sanitize.vrl','utf8')+'\nencode_json(.)'],{encoding:'utf8',input:source.map(JSON.stringify).join('\n')+'\n'}).trim().split('\n').map(line=>JSON.parse(JSON.parse(line)));
    assert.equal(collected.length,7);
    assert(!Object.hasOwn(collected[0],'release')); assert(!Object.hasOwn(collected[1],'release'));
    assert.equal(collected[2].release,'abcdef1');
    assert(collected.slice(3).every(row=>row.severity==='info' && row.event==='edge_request'));
    const fixtures=[...collected,{...app},{...app,release:'unknown'}];
    const insert=await fetch(process.env.ADMIN_LOG_URL+'/insert/jsonline?_time_field=timestamp',{method:'POST',body:fixtures.map(JSON.stringify).join('\n'),headers:{'Content-Type':'application/stream+json'}});
    assert(insert.ok); await sleep(2000);
    const unknown=await investigateLogs(logOptions({service:'api',release:'unknown'}));
    assert.equal(unknown.captured,4); assert(unknown.groups.every(group=>group.sample.release==='unknown'));
    assert.equal((await investigateLogs(logOptions({service:'api',release:'abcdef1'}))).captured,3);
    const edge=await investigateLogs(logOptions({service:'nginx',release:'unknown'}));
    assert.equal(edge.captured,2); assert.deepEqual(edge.groups.map(group=>group.sample.status).sort(),[502,504]);
    assert(edge.groups.every(group=>group.sample.severity==='info'));
    const all=await investigateLogs(logOptions({}));
    assert.equal(all.groups.filter(group=>group.sample.service==='nginx').reduce((n,group)=>n+group.count,0),2);
    // Successful and rate-limited edge records remain searchable in timelines,
    // but are not added to the server-failure investigation results.
    for(let i=0;i<4;i++) {
      const trace=await investigateLogs(logOptions({kind:'requestId',id:edgeIds[i]},true),true);
      assert.equal(trace.events.length,1); assert.equal(trace.events[0].status,[200,429,502,504][i]);
    }
    console.log('PASS actual collector output: missing/unknown release compatibility, edge-only 502/504, excluded 200/429 with retained timelines');
    const {logRecord}=require('../src/core/log-record');
    const {serializeError}=require('../src/core/logger');
    const {safeRedisLog}=require('../src/server/admin-log-investigation');
    const {logContext}=require('../src/core/log-context');
    const {requestRoute}=require('../src/core/request-monitoring');
    const diagnosticId=randomUUID(), secret='SECRET_private_owner_token';
    let error;
    try { requestRoute(null,'api'); } catch (failure) { error=failure; } // real synthetic TypeError in application code
    assert(error instanceof TypeError);
    error.message='https://user:'+secret+'@example.test/private?token='+secret;
    error.stack+='\n    at async '+require('node:path').resolve('src/server/routes/repository-public.ts')+':224:23';
    error.cause=new RangeError(secret);error.cause.stack='RangeError: '+secret+'\n    at '+require('node:path').resolve('src/core/model/owner-alert-lifecycle.schema.ts')+':12:3';
    const diagnostic=logContext.run({requestId:diagnosticId,requestPath:'/api/repo/demo-123/file/docs/reproduce%20issue.md',route:'/api/repo/:repoId/file/:path',method:'GET'},()=>logRecord('error','route',['', {...serializeError(error),httpStatus:500}]));
    const rawSource={file:'/host/docker/fixture/log.json',message:JSON.stringify({attrs:{tag:'api'},log:JSON.stringify({...diagnostic,url:secret,stack:secret,errorStack:diagnostic.errorStack+'\n    at '+secret+' (/private/'+secret+':1:2)'})})};
    const projected=execFileSync('docker',['run','--rm','-i','--network','none','--memory','256m',vectorImage,'vrl','-i','/dev/stdin',fs.readFileSync('deploy/logging/sanitize.vrl','utf8')+'\nencode_json(.)'],{encoding:'utf8',input:JSON.stringify(rawSource)+'\n'}).trim().split('\n').map(line=>JSON.parse(JSON.parse(line)))[0];
    assert.equal(projected.requestPath,diagnostic.requestPath);assert.equal(projected.repoId,'demo-123');assert.equal(projected.errorType,'TypeError');assert.equal(projected.causeType,'RangeError');
    assert.equal(projected.causeStack,'at <anonymous> (src/core/model/owner-alert-lifecycle.schema.ts:12:3)');
    assert(projected.errorStack.includes('at <anonymous> (src/server/routes/repository-public.ts:224:23)'));
    assert.match(projected.errorStack,/at requestRoute \(src\/core\/request-monitoring.ts:\d+:\d+\)/);
    assert(!JSON.stringify(projected).includes(secret));
    const invalidPaths=[...['refresh','extend','coauthors'].flatMap(action=>['','/'].map(tail=>'/api/repo/private-owner/'+action+tail)),...['readme','branches','tree','file'].flatMap(action=>['','/'].map(tail=>'/api/repo/private-owner/files/'+action+tail)),'/api/repo/demo-123/file/a?token='+secret,'/api/repo/demo-123/file/%0a'+secret,'/api/repo/demo-123/file/../'+secret,'/api/repo/demo-123/file/%252e%252e/'+secret,'https://user:'+secret+'@example.test/file'];
    const invalidSources=invalidPaths.flatMap(requestPath=>[200,403,500].map(status=>({...rawSource,message:JSON.stringify({attrs:{tag:'api'},log:JSON.stringify({...diagnostic,status,httpStatus:status,severity:status===200?'info':'error',requestPath,errorStack:'at <anonymous> (src/core/model/private.schema.ts:1:2)'})})})));
    const rejected=execFileSync('docker',['run','--rm','-i','--network','none','--memory','256m',vectorImage,'vrl','-i','/dev/stdin',fs.readFileSync('deploy/logging/sanitize.vrl','utf8')+'\nencode_json(.)'],{encoding:'utf8',input:invalidSources.map(JSON.stringify).join('\n')+'\n'}).trim().split('\n').map(line=>JSON.parse(JSON.parse(line)));
    assert(rejected.every(row=>!row.requestPath && !row.repoId && !row.errorStack));
    assert(!JSON.stringify(rejected).includes(secret));
    const ingested=await fetch(process.env.ADMIN_LOG_URL+'/insert/jsonline?_time_field=timestamp',{method:'POST',body:JSON.stringify(projected),headers:{'Content-Type':'application/stream+json'}});assert(ingested.ok);await sleep(2000);
    const traced=await investigateLogs(logOptions({kind:'requestId',id:diagnosticId},true),true);
    const redis=safeRedisLog({ts:diagnostic.timestamp,level:'error',module:'route',raw:[diagnostic]});
    for(const row of [traced.events[0],redis.raw[0]]) {assert.equal(row.requestPath,diagnostic.requestPath);assert.equal(row.repoId,'demo-123');assert.equal(row.route,diagnostic.route);assert.equal(row.method,'GET');assert.equal(row.errorStack,projected.errorStack);assert.equal(row.causeType,'RangeError');assert(!JSON.stringify(row).includes(secret));}
    const paths=['/api/repo/demo-123/refresh','/api/repo/demo-123/extend','/api/repo/demo-123/coauthors','/api/repo/demo-123','/api/repo/demo-123/zip','/api/repo/demo-123/files','/api/repo/demo-123/files/counts','/api/repo/demo-123/options','/api/repo/demo-123/file/README.md'];
    const pathRecords=paths.map((requestPath,i)=>logContext.run({requestId:randomUUID(),requestPath,method:/\/(refresh|extend|coauthors)$/.test(requestPath)?'POST':'GET'},()=>logRecord(i%2?'warn':'info','requests',['request',{status:200,outcome:i%2?'interrupted':'completed',bytes:7,expectedBytes:100,cancellationOrigin:'unknown',cancellationEvidence:'response_close',hopId:randomUUID(),endpointKind:'public',measuredMs:50,unattributedMs:20,overlapMs:10,stages:{database:10,transfer:40},stageCounts:{database:2},stageOpen:{database:0}}])));
    const pathSources=pathRecords.map(record=>({...rawSource,message:JSON.stringify({attrs:{tag:'api'},log:JSON.stringify(record)})}));
    const pathOutput=execFileSync('docker',['run','--rm','-i','--network','none','--memory','256m',vectorImage,'vrl','-i','/dev/stdin',fs.readFileSync('deploy/logging/sanitize.vrl','utf8')+'\nencode_json(.)'],{encoding:'utf8',input:pathSources.map(JSON.stringify).join('\n')+'\n'}).trim().split('\n').map(line=>JSON.parse(JSON.parse(line)));
    assert.deepEqual(pathOutput.map(x=>x.requestPath),paths);
    const pathInsert=await fetch(process.env.ADMIN_LOG_URL+'/insert/jsonline?_time_field=timestamp',{method:'POST',body:pathOutput.map(JSON.stringify).join('\n'),headers:{'Content-Type':'application/stream+json'}});
    assert(pathInsert.ok);await sleep(2000);
    for(let i=0;i<paths.length;i++){
      const result=await investigateLogs(logOptions({kind:'requestId',id:pathRecords[i].requestId},true),true);
      assert.equal(result.events[0].requestPath,paths[i]);
      assert.equal(result.events[0].repoId,'demo-123');
      assert.equal(result.events[0].bytes,7);assert.equal(result.events[0].expectedBytes,100);
      assert.equal(result.events[0].cancellationOrigin,'unknown');assert.equal(result.events[0].cancellationEvidence,'response_close');
      assert.equal(result.events[0].hopId,pathRecords[i].hopId);assert.equal(result.events[0].endpointKind,'public');
      assert.equal(result.events[0].stage_database_ms,10);assert.equal(result.events[0].stage_database_count,2);
      assert.equal(result.events[0].measuredMs,50);assert.equal(result.events[0].unattributedMs,20);assert.equal(result.events[0].overlapMs,10);
    }
    console.log('PASS successful and interrupted anonymous endpoint paths through collector and central API');
    console.log('PASS synthetic exception logger → pinned collector → VictoriaLogs/Redis safe API with normalized route and bounded frames');
    const deploymentId=randomUUID();
    const deployment={timestamp:new Date().toISOString(),event:'deployment',severity:'error',release:'abcdef3',deploymentId,
      deploymentPhase:'finish',deploymentOperation:'rollback',deploymentOutcome:'failed',restartMs:3000,ms:5000,exitCode:1,message:secret,url:secret};
    const deployOutput=execFileSync('docker',['run','--rm','-i','--network','none','--memory','256m',vectorImage,'vrl','-i','/dev/stdin',fs.readFileSync('deploy/logging/sanitize.vrl','utf8')+'\nencode_json(.)'],{encoding:'utf8',input:JSON.stringify({file:'/host/nginx/anonymous.deploy.json',message:JSON.stringify(deployment)})+'\n'}).trim().split('\n').map(line=>JSON.parse(JSON.parse(line)))[0];
    assert.equal(deployOutput.event,'deployment');assert.equal(deployOutput.deploymentId,deploymentId);assert(!JSON.stringify(deployOutput).includes(secret));
    assert((await fetch(process.env.ADMIN_LOG_URL+'/insert/jsonline?_time_field=timestamp',{method:'POST',body:JSON.stringify(deployOutput),headers:{'Content-Type':'application/stream+json'}})).ok);await sleep(2000);
    const deployView=await investigateLogs(logOptions({release:'abcdef3'}));
    assert.equal(deployView.groups[0].sample.deploymentId,deploymentId);assert.equal(deployView.groups[0].sample.deploymentOutcome,'failed');assert.equal(deployView.groups[0].sample.restartMs,3000);
    console.log('PASS deployment evidence, request timings/bytes and release baseline through pinned collector and central API');
    const quotaId = randomUUID();
    const quotaFields = {quotaUsedRepositories:1,quotaRepositoryLimit:5,quotaUsedBytes:120000000,
      quotaRequestedBytes:6000000000,quotaProjectedBytes:6000000000,quotaStorageLimit:5368709120};
    const quotaRecord = logRecord('warn','billing',['quota admission denied',{
      code:'quota_storage_limit',httpStatus:402,requestId:quotaId,...quotaFields,owner:secret,source:secret}]);
    const quotaOutput = execFileSync('docker',['run','--rm','-i','--network','none','--memory','256m',vectorImage,'vrl','-i','/dev/stdin',fs.readFileSync('deploy/logging/sanitize.vrl','utf8')+'\nencode_json(.)'],{encoding:'utf8',input:JSON.stringify({file:'/host/docker/fixture/log.json',message:JSON.stringify({attrs:{tag:'api'},log:JSON.stringify(quotaRecord)})})+'\n'}).trim().split('\n').map(line=>JSON.parse(JSON.parse(line)))[0];
    assert.equal(quotaOutput.event,'quota_denied');assert.equal(quotaOutput.errorCode,'quota_storage_limit');
    assert(!JSON.stringify(quotaOutput).includes(secret));
    assert((await fetch(process.env.ADMIN_LOG_URL+'/insert/jsonline?_time_field=timestamp',{method:'POST',body:JSON.stringify(quotaOutput),headers:{'Content-Type':'application/stream+json'}})).ok);await sleep(2000);
    const quotaView=await investigateLogs(logOptions({kind:'requestId',id:quotaId},true),true);
    const redisQuota=safeRedisLog({ts:quotaRecord.timestamp,level:'warn',module:'billing',raw:[quotaRecord]});
    for(const [key,value] of Object.entries(quotaFields)) {assert.equal(quotaView.events[0][key],value);assert.equal(redisQuota.raw[0][key],value);}
    assert.equal(quotaView.events[0].errorCode,'quota_storage_limit');
    console.log('PASS quota denial reason and exact numeric admission snapshot through collector and both safe admin APIs');
    const workerEvidenceId = randomUUID();
    const workerEvidenceRecords = ["anonymization_deadline_exceeded","anonymization_queue_timeout","zip_unsafe_entry_path"].map(code =>
      logRecord('error','zip-stream',[new Error(code),{requestId:workerEvidenceId,memoryUsedBytes:750,memoryFileCacheBytes:450,memoryWorkingSetBytes:350,memoryWorkingSetRatio:350/768}]));
    const workerEvidenceOutput = execFileSync('docker',['run','--rm','-i','--network','none','--memory','256m',vectorImage,'vrl','-i','/dev/stdin',fs.readFileSync('deploy/logging/sanitize.vrl','utf8')+'\nencode_json(.)'],{encoding:'utf8',input:workerEvidenceRecords.map(record=>JSON.stringify({file:'/host/docker/fixture/log.json',message:JSON.stringify({attrs:{tag:'api'},log:JSON.stringify(record)})})).join('\n')+'\n'}).trim().split('\n').map(line=>JSON.parse(JSON.parse(line)));
    assert.deepEqual(workerEvidenceOutput.map(row=>row.errorCode),workerEvidenceRecords.map(row=>row.errorCode));
    assert((await fetch(process.env.ADMIN_LOG_URL+'/insert/jsonline?_time_field=timestamp',{method:'POST',body:workerEvidenceOutput.map(JSON.stringify).join('\n'),headers:{'Content-Type':'application/stream+json'}})).ok);await sleep(2000);
    const workerEvidenceView=await investigateLogs(logOptions({kind:'requestId',id:workerEvidenceId},true),true);
    assert.equal(workerEvidenceView.events.length,3);
    for(const row of workerEvidenceView.events) {assert.equal(row.memoryUsedBytes,750);assert.equal(row.memoryWorkingSetBytes,350);}
    for(const row of workerEvidenceRecords) assert.equal(safeRedisLog({ts:row.timestamp,level:'error',module:'zip-stream',raw:[row]}).raw[0].memoryWorkingSetBytes,350);
    console.log('PASS worker/ZIP failure codes and memory breakdown through collector and both admin APIs');
    docker('stop',name);
    const unavailable=await investigateLogs(logOptions({})); assert.equal(unavailable.state,'unreachable');
    delete process.env.ADMIN_LOG_URL;
    const disabled=await investigateLogs(logOptions({})); assert.equal(disabled.state,'disabled');
    console.log('PASS optional backend stopped/disabled: bounded responses, no app dependency');
  } finally { try { docker('rm','-f',name); } catch { /* --rm already removed a stopped container. */ } }
})().catch(error=>{console.error(error);process.exitCode=1;});
