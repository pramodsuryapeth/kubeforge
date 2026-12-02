import { Navigate, Route, Routes, useLocation } from 'react-router-dom';
import AppShell from './components/AppShell.jsx';
import Projects from './pages/Projects.jsx';
import NewProject from './pages/NewProject.jsx';
import ProjectPage from './pages/ProjectPage.jsx';
import Vault from './pages/Vault.jsx';
import Landing from './pages/Landing.jsx';
import Docs from './pages/Docs.jsx';
import { Login, Register } from './pages/AuthPages.jsx';
import { useAuth } from './auth/AuthContext.jsx';
import { Spinner } from './components/ui.jsx';

export default function App() {
  const { user } = useAuth();
  const location = useLocation();

  if (user === undefined) return <div className="flex min-h-screen items-center justify-center"><Spinner size={26} /></div>;

  // Documentation is a full-page destination: no app sidebar, no nested shell.
  if (location.pathname === '/docs') return <Docs publicView={!user} />;

  if (user === null) {
    return (
      <Routes>
        <Route path="/" element={<Landing />} />
        <Route path="/login" element={<Login />} />
        <Route path="/register" element={<Register />} />
        <Route path="*" element={<Navigate to="/login" replace state={{ from: location.pathname }} />} />
      </Routes>
    );
  }

  return (
    <AppShell>
      <Routes>
        <Route path="/" element={<Projects />} />
        <Route path="/projects/new" element={<NewProject />} />
        <Route path="/projects/:id" element={<ProjectPage />} />
        <Route path="/vault" element={<Vault />} />
        <Route path="/login" element={<Navigate to="/" replace />} />
        <Route path="/register" element={<Navigate to="/" replace />} />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </AppShell>
  );
}
