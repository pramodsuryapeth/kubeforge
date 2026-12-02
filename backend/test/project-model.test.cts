const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Project = require('../src/models/Project.ts').default;
const { rememberVerifiedFix } = require('../src/services/repairHarness.ts');

test('verified repair history survives a real Mongoose save and toJSON without command output', async () => {
  const doc = new Project({
    owner: new mongoose.Types.ObjectId(),
    type: 'software',
    name: 'Hosts',
    vms: [{ name: 'vm1', ip: '10.0.0.20', credentialRef: 'ssh-cred' }],
  });
  rememberVerifiedFix(doc, 'vm1', {
    issue: { description: 'WildFly download failed: curl (28) timed out' },
    investigation: { key: 'inst-download-failed', signatures: ['ERROR: WildFly download failed'] },
    diagnosis: { matched_id: 'inst-download-failed', root_cause: 'Transient download failure', confidence: 0.91 },
    entries: [{ command: 'retry-install.sh', exitCode: 0, success: true, stdout: 'SECRET STDOUT' }],
    stage: 'install',
  });

  assert.equal(doc.validateSync(), undefined);

  const originalInsertOne = Project.collection.insertOne;
  let inserted;
  Project.collection.insertOne = async (payload) => {
    inserted = payload;
    return { acknowledged: true, insertedId: payload._id };
  };
  try {
    await doc.save();
  } finally {
    Project.collection.insertOne = originalInsertOne;
  }

  assert.ok(inserted, 'save reached the collection');
  assert.equal(inserted.vms[0].repairHistory.length, 1);
  assert.equal(inserted.vms[0].repairHistory[0].matchedId, 'inst-download-failed');
  assert.deepEqual(inserted.vms[0].repairHistory[0].commands, [{ command: 'retry-install.sh', exitCode: 0 }]);

  const loaded = Project.hydrate(inserted);
  const json = loaded.toJSON();
  assert.equal(json.vms[0].repairHistory.length, 1, 'hydrated API shape still has the verified fix');
  assert.ok(!JSON.stringify(json).includes('SECRET STDOUT'), 'browser JSON never contains raw command output');

  // The real flow loads an existing project from Mongo, appends a verified fix
  // through the harness, then saves it again. Confirm the nested array is in
  // the update document Mongoose sends, not just on the in-memory object.
  rememberVerifiedFix(loaded, 'vm1', {
    issue: { description: 'second verified failure' },
    diagnosis: { matched_id: 'inst-apt-dpkg-lock', confidence: 0.8 },
    entries: [{ command: 'unlock-apt.sh', success: true, exitCode: 0 }],
  });
  const originalUpdateOne = Project.collection.updateOne;
  let update;
  Project.collection.updateOne = async (filter, payload) => {
    update = payload;
    return { acknowledged: true, modifiedCount: 1 };
  };
  try {
    await loaded.save();
  } finally {
    Project.collection.updateOne = originalUpdateOne;
  }
  assert.ok(update && JSON.stringify(update.$set).includes('repairHistory'), 'nested repairHistory is persisted on update');
});
