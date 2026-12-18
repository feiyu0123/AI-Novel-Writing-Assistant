const test = require('node:test');
const assert = require('node:assert/strict');
const {DatabaseSync} = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {hasDurableWork} = require('../../demo/src/sandboxes/activity.cjs');

test('busy checks respect manual recovery and enabled retrieval queues', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'platform-activity-')), 'activity.db');
  const db = new DatabaseSync(file);
  db.exec(fs.readFileSync(path.resolve(__dirname, '../.build/workspace.sql'), 'utf8'));
  // Isolate scheduling from tenant content. Only this fresh fixture has synthetic owner IDs.
  db.exec(`PRAGMA foreign_keys=OFF;
    INSERT INTO BookAnalysis(id,documentId,documentVersionId,title,status,updatedAt)
    VALUES ('analysis','doc','version','example','running',CURRENT_TIMESTAMP)`);
  const busy = (workspaceRag=false) => hasDurableWork(file,{workspaceRag});
  assert.equal(busy(),true);
  db.exec('UPDATE BookAnalysis SET pendingManualRecovery=1');
  assert.equal(busy(),false);
  db.exec(`INSERT INTO DirectorNextRunControl(runId,novelId,status,updatedAt) VALUES ('run','book','queued',CURRENT_TIMESTAMP)`);
  assert.equal(busy(),true);
  db.exec(`UPDATE DirectorNextRunControl SET status='completed';
    INSERT INTO RagIndexJob(id,jobType,ownerType,ownerId,updatedAt) VALUES ('job','upsert','novel','book',CURRENT_TIMESTAMP)`);
  assert.equal(busy(),false);
  assert.equal(busy(true),true);
  db.close();
  const reopened = new DatabaseSync(file,{readOnly:true});
  assert.equal(reopened.prepare('SELECT pendingManualRecovery FROM BookAnalysis').get().pendingManualRecovery,1);
  reopened.close();
});

test('platform fetch, SSE and chat keys carry the authenticated workspace, never a demo identity', async t=>{
  const {enterPlatform,platformKey}=await import('../../client/src/lib/platformSession.ts');
  const {demoVisitorId,scopedBrowserKey,demoScopedUrl}=await import('../../client/src/lib/demoSession.ts');
  assert.equal(scopedBrowserKey('chat-sessions'),'chat-sessions');
  let sent,reloads=0;
  global.location={href:'https://workspace.invalid/',origin:'https://workspace.invalid',reload:()=>{reloads++;}};
  global.window={location,addEventListener(){},async fetch(url,init){sent=init?.headers;return new Response(null,{status:401});}};
  t.after(()=>{delete global.window;delete global.location;});
  enterPlatform({id:'author-a'});
  assert.equal(demoVisitorId(),'');
  assert.equal(scopedBrowserKey('chat-sessions'),'platform:author-a:chat-sessions');
  assert.equal(platformKey('draft'),'platform:author-a:draft');
  assert.equal(new URL(demoScopedUrl('/api/events')).searchParams.get('platformUserId'),'author-a');
  await window.fetch('/api/chat');
  assert.equal(sent.get('X-Platform-User'),'author-a');
  assert.equal(reloads,1);
  await window.fetch('https://other.invalid/api/chat');
  assert.equal(sent,undefined);
});
