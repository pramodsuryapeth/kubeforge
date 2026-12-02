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
import mod_1 from './src/middleware/auth.ts';
dotenv.config();
const { connectDB } = mod_0;
const { requireAuth } = mod_1;

const app = express();

// Same-origin by design (nginx / the Vite proxy serve UI and API together), so cross-origin access is off unless CORS_ORIGIN is set.
app.use(cors({ origin: process.env.CORS_ORIGIN || false, credentials: true }));
app.set('trust proxy', 1);
app.use(express.json({ limit: '2mb' }));

app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', service: 'kubeforge-backend', time: new Date().toISOString() });
});

// public: sign in/up, and the endpoints the Kerberos DC script calls (token-protected)
app.use('/api/auth', authRouter);
app.use('/api/kerberos', kerberosPublicRouter);

// everything below needs a signed-in user and only ever sees that user's data
app.use('/api', requireAuth);
app.use('/api/projects', projectsRouter);
app.use('/api/projects', pipelineRouter);
app.use('/api', installRouter); // software installs + Kerberos (state lives on the VMs under /opt/kubeforge)
app.use('/api/vault/credentials', credentialsRouter);
app.use('/api/knowledge', knowledgeRouter); // approval-gated dynamic repair knowledge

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
    app.listen(PORT, () => {
      console.log(`KubeForge backend listening on http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('Failed to start: could not connect to MongoDB.');
    console.error(err.message);
    process.exit(1);
  });
