const test=require('node:test');
const assert=require('node:assert/strict');
const { requireRole, hasRole }=require('../src/middleware/auth.ts');
const { readOnlySafeWrites }=require('../src/middleware/audit.ts');

function invoke(mw,req){ const calls={status:null,body:null,next:0}; const res={status(c){calls.status=c;return{json(b){calls.body=b;}}},json(b){calls.body=b;}}; mw(req,res,()=>{calls.next+=1;}); return calls; }

test('role matrix fails closed', () => {
  assert.equal(hasRole({role:'viewer'},['viewer']),true);
  assert.equal(hasRole({role:'viewer'},['operator']),false);
  assert.equal(hasRole({role:'viewer'},['admin']),false);
  assert.equal(hasRole({role:'operator'},['operator']),true);
  assert.equal(hasRole({role:'operator'},['admin']),false);
  assert.equal(hasRole({role:'approver'},['operator']),true);
  assert.equal(hasRole({role:'approver'},['admin']),false);
  assert.equal(hasRole({role:'reviewer'},['approver']),true);
  assert.equal(hasRole({role:'reviewer'},['admin']),false);
  assert.equal(hasRole({role:'admin'},['admin']),true);
  assert.equal(hasRole({role:'__proto__'},['viewer']),false);
  assert.equal(hasRole({role:'administrator'},['admin']),false);
  assert.equal(hasRole({role:'unknown'},['viewer']),false);
  assert.equal(hasRole({role:''},['viewer']),true); // missing role defaults to viewer
});

test('unauthenticated + insufficient roles rejected', () => {
  const mw=requireRole(['operator','admin']);
  assert.equal(invoke(mw,{}).status,401);
  assert.equal(invoke(mw,{user:{role:'viewer'}}).status,403);
  assert.equal(invoke(mw,{user:{role:'reviewer'}}).status,403);
  assert.equal(invoke(mw,{user:{role:'operator'}}).next,1);
  assert.equal(invoke(mw,{user:{role:'admin'}}).next,1);
});

test('readOnlySafeWrites allows reads, blocks viewer writes, allows operator writes', () => {
  const mw=readOnlySafeWrites(['operator','admin'],requireRole);
  assert.equal(invoke(mw,{method:'GET',user:{role:'viewer'}}).next,1);
  assert.equal(invoke(mw,{method:'HEAD',user:{role:'viewer'}}).next,1);
  assert.equal(invoke(mw,{method:'POST',user:{role:'viewer'}}).status,403);
  assert.equal(invoke(mw,{method:'DELETE',user:{role:'viewer'}}).status,403);
  assert.equal(invoke(mw,{method:'PUT',user:{role:'reviewer'}}).status,403); // reviewer not included in this matrix
  assert.equal(invoke(mw,{method:'POST',user:{role:'operator'}}).next,1);
  assert.equal(invoke(mw,{method:'POST',user:{role:'admin'}}).next,1);
});

test('adversarial role strings cannot escalate', () => {
  for (const role of ['__proto__','constructor','prototype','admin ',' admin','ADMIN','administrator','role:admin']) {
    const res=invoke(requireRole(['admin']),{user:{role}});
    assert.equal(res.status,403,role);
    assert.equal(res.next,0,role);
  }
});
