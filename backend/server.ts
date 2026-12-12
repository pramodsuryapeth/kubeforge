import dotenv from 'dotenv';
import express from 'express';
import cors from 'cors';
import mod_0 from './src/db.ts';
import projectsRouter from './src/routes/projects.ts';
import pipelineRouter from './src/routes/pipeline.ts';
import credentialsRouter from './src/routes/credentials.ts';
import installRouter from './src/routes/install.ts';
import authRouter from './src/routes/auth.ts';
import kerberosPublicRouter from './src/routes/kerberosPublic.ts';
import knowledgeRouter from './src/routes/knowledge.ts';
import jobsRouter from './src/routes/jobs.ts';
import { recoverDurableJobs } from './src/services/jobQueue.ts';
import auditRouter from './src/routes/audit.ts';
import keysRouter from './src/routes/keys.ts';
import settingsRouter from './src/routes/settings.ts';
import teamRouter from './src/routes/team.ts';
import mod_1 from './src/middleware/auth.ts';
import { auditMiddleware, readOnlySafeWrites } from './src/middleware/audit.ts';
import { rateLimit, securityHeaders } from './src/middleware/security.ts';
import { startHealthMonitor } from './src/services/healthMonitor.ts';
dotenv.config();
const { connectDB } = mod_0;
const { requireAuth, requireRole } = mod_1;

const app = express();

// Same-origin by design (nginx / the Vite proxy serve UI and API together), so cross-origin access is off unless CORS_ORIGIN is set.
app.disable('x-powered-by');
app.use(securityHeaders);
app.use(cors({ origin: process.env.CORS_ORIGIN || false, credentials: true }));
app.set('trust proxy', 1);
// Hard cap on JSON bodies; install forms are the largest legitimate payload.
app.use(express.json({ limit: '2mb' }));

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'kubeforge-backend', time: new Date().toISOString() });
});

// public: sign in/up, and the endpoints the Kerberos DC script calls (token-protected)
app.use('/api/auth', rateLimit({ windowMs: 60_000, max: 60, message: 'Too many authentication attempts. Please retry shortly.' }), authRouter);
app.use('/api/kerberos', kerberosPublicRouter);

// everything below needs a signed-in user and only ever sees that user's data
app.use('/api', requireAuth, auditMiddleware);
// Full RBAC: known role + viewer cannot write; operator/approver/reviewer/admin can write;
// tenant-admin routes add requireRole(['admin']); Platform Owner routes use requirePlatformOwner.
app.use('/api', requireRole(['viewer', 'operator', 'approver', 'reviewer', 'admin']));
// Resource guard: bound expensive mutations per caller. Reads (including SSE) are unaffected.
app.use('/api', rateLimit({ windowMs: 60_000, max: 120, methods: ['POST', 'PUT', 'PATCH', 'DELETE'], message: 'Too many write requests. Please retry shortly.' }));
app.use('/api', readOnlySafeWrites(['operator', 'approver', 'reviewer', 'admin'], requireRole));
app.use('/api/projects', projectsRouter);
app.use('/api/projects', pipelineRouter);
app.use('/api', installRouter); // software installs + Kerberos (state lives on the VMs under /opt/kubeforge)
app.use('/api/vault/credentials', credentialsRouter);
app.use('/api/knowledge', knowledgeRouter); // approval-gated dynamic repair knowledge
app.use('/api/jobs', jobsRouter); // durable jobs + read-only SSE
app.use('/api/audit', auditRouter); // append-only audit; admin read
app.use('/api/keys', keysRouter); // key ring metadata + dry-run/apply rotation; admin only
app.use('/api/settings', settingsRouter); // platform-level AI settings; admin only

// Team & invitation management
app.use('/api/team', teamRouter);

app.use('/api', (req, res) => {
  res.status(404).json({ error: `No route for ${req.method} ${req.originalUrl}` });
});

app.use((err: any, req: any, res: any, next: any) => { // eslint-disable-line no-unused-vars
  console.error(err);
  res.status(err.status || 500).json({ error: err.message || 'Internal server error', details: err.details });
});

const PORT = process.env.PORT || 5000;

connectDB()
  .then(() => {
    // Do not mark in-flight work done after restart; mark resumable + release locks.
    void recoverDurableJobs().catch((err) => console.error('Could not recover durable jobs', err));
    startHealthMonitor();
    app.listen(PORT, () => {
      console.log(`KubeForge backend listening on http://localhost:${PORT}`);
    }).on('listening', function onListening(this: any) {
      // Bound slow/malformed clients without cutting long SSE responses.
      this.requestTimeout = 120_000;
      this.headersTimeout = 65_000;
    });
  })
  .catch((err) => {
    console.error('Failed to start: could not connect to MongoDB.');
    console.error(err.message);
    process.exit(1);
  });
