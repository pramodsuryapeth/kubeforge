/** In-memory stand-ins for the Mongoose models, just enough API for the route tests (no MongoDB needed). */
const crypto = require('crypto');
const { mock } = require('node:test');
const { pathToFileURL } = require('node:url');

const oid = () => crypto.randomBytes(12).toString('hex');
const stub = (rel, exports) => {
  const p = require.resolve(rel);
  const namedExports = Object.fromEntries(Object.entries(exports).filter(([key]) => key !== 'default'));
  // ESM `.ts` models cannot be replaced through require.cache.
  mock.module(pathToFileURL(p).href, { namedExports, defaultExport: exports.default ?? exports });
};
const match = (doc, q) => Object.entries(q || {}).every(([k, v]) => String(k === '_id' ? doc._id : doc[k]) === String(v));

function collection(make) {
  const docs = [];
  return {
    docs,
    async create(data) { const d = make({ ...data, _id: oid(), createdAt: new Date(), updatedAt: new Date() }); docs.push(d); return d; },
    async findOne(q) { return docs.find((d) => match(d, q)) || null; },
    async findById(id) { const d = docs.find((x) => x._id === id); if (!d && !/^[a-f0-9]{24}$/.test(String(id))) { const e = new Error('cast'); e.name = 'CastError'; throw e; } return d || null; },
    find(q) { const r = docs.filter((d) => match(d, q)); r.sort = () => r; return r; },
    async exists(q) { return docs.some((d) => match(d, q)); },
    async deleteOne(q) { const i = docs.findIndex((d) => match(d, q)); if (i >= 0) docs.splice(i, 1); },
  };
}

function install() {
  const users = collection((d) => ({ ...d, id: d._id }));
  const projects = collection((d) => ({ vms: [], issues: [], status: 'Draft', ...d, id: d._id, async save() {}, markModified() {} }));
  const creds = collection((d) => d);
  creds.findOneAndUpdate = async (q, data) => { const ex = creds.docs.find((d) => d.ref === q.ref); if (ex) Object.assign(ex, data); else await creds.create(data); };
  const sorted = creds.find; creds.find = (q) => sorted(q);

  stub('../src/models/User.ts', users);
  stub('../src/models/Project.ts', projects);
  stub('../src/models/Credential.ts', creds);
  return { users, projects, creds };
}

module.exports = { install, stub, oid };
