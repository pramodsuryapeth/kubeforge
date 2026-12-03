import { useRef } from 'react';
import { Link } from 'react-router-dom';
import {
  ArrowRight,
  Boxes,
  Check,
  CheckCircle2,
  LockKeyhole,
  Server,
  ShieldCheck,
  Wand2,
  Workflow,
} from 'lucide-react';
import { TYPE_META } from '../components/ui.jsx';

const TYPES = ['kubernetes', 'kerberos', 'software'];

function GridAccent({ className = '' }) {
  return (
    <div
      aria-hidden="true"
      className={`pointer-events-none text-platinum-300/70 ${className}`}
      style={{
        backgroundImage:
          'linear-gradient(to right, currentColor 1px, transparent 1px), linear-gradient(to bottom, currentColor 1px, transparent 1px)',
        backgroundSize: '40px 40px',
        maskImage: 'radial-gradient(ellipse at center, black, transparent 70%)',
        WebkitMaskImage: 'radial-gradient(ellipse at center, black, transparent 70%)',
      }}
    />
  );
}

function Logo({ light = false }) {
  return (
    <span className="flex items-center gap-2.5">
      <span className={`flex h-8 w-8 items-center justify-center rounded-lg ${light ? 'bg-platinum-200 text-mocha-700' : 'bg-mocha-600 text-white'}`}>
        <Boxes size={17} />
      </span>
      <span className={`text-base font-semibold tracking-tight ${light ? 'text-white' : 'text-mocha-900'}`}>KubeForge</span>
    </span>
  );
}

function MarketingNav() {
  return (
    <header className="sticky top-0 z-40 border-b border-platinum-200 bg-white/85 backdrop-blur-md">
      <div className="w-full px-4 sm:px-6 lg:px-8 xl:px-10">
        <div className="flex h-16 items-center justify-between gap-4">
          <Link to="/" aria-label="KubeForge home" className="shrink-0 rounded-md transition hover:opacity-80">
            <Logo light />
          </Link>

          <div className="flex items-center gap-2">
            <nav aria-label="Marketing" className="hidden items-center gap-1 md:flex">
              <a href="#features" className="rounded-md px-3 py-2 text-sm font-medium text-platinum-700 transition hover:bg-platinum-100 hover:text-mocha-800">Features</a>
              <a href="#how-it-works" className="rounded-md px-3 py-2 text-sm font-medium text-platinum-700 transition hover:bg-platinum-100 hover:text-mocha-800">How it works</a>
              <a href="#security" className="rounded-md px-3 py-2 text-sm font-medium text-platinum-700 transition hover:bg-platinum-100 hover:text-mocha-800">Security</a>
              <Link to="/docs" className="rounded-md px-3 py-2 text-sm font-medium text-platinum-700 transition hover:bg-platinum-100 hover:text-mocha-800">Docs</Link>
            </nav>

            <div className="flex shrink-0 items-center gap-2 border-l border-platinum-200 pl-2">
              <Link to="/login" className="kf-btn-ghost px-2.5 text-xs sm:px-3 sm:text-sm">Sign in</Link>
              <Link to="/register" className="kf-btn-primary px-3 text-xs sm:px-4 sm:text-sm">
                Get started <ArrowRight size={15} className="hidden sm:block" />
              </Link>
            </div>
          </div>
        </div>

        <nav aria-label="Marketing sections" className="flex items-center gap-1 overflow-x-auto border-t border-platinum-200 py-2 md:hidden">
          <a href="#features" className="shrink-0 rounded-md px-3 py-1.5 text-xs font-medium text-platinum-700 hover:bg-platinum-100">Features</a>
          <a href="#how-it-works" className="shrink-0 rounded-md px-3 py-1.5 text-xs font-medium text-platinum-700 hover:bg-platinum-100">How it works</a>
          <a href="#security" className="shrink-0 rounded-md px-3 py-1.5 text-xs font-medium text-platinum-700 hover:bg-platinum-100">Security</a>
          <Link to="/docs" className="shrink-0 rounded-md px-3 py-1.5 text-xs font-medium text-platinum-700 hover:bg-platinum-100">Docs</Link>
        </nav>
      </div>
    </header>
  );
}

function ProductPreview() {
  const sceneRef = useRef<HTMLDivElement | null>(null);

  function handlePointerMove(event: any) {
    const scene = sceneRef.current;
    if (!scene) return;
    const rect = scene.getBoundingClientRect();
    const x = (event.clientX - rect.left) / rect.width - 0.5;
    const y = (event.clientY - rect.top) / rect.height - 0.5;
    scene.style.setProperty('--ry', `${(x * 16).toFixed(2)}deg`);
    scene.style.setProperty('--rx', `${(-y * 12).toFixed(2)}deg`);
    scene.style.setProperty('--mx', `${((x + 0.5) * 100).toFixed(1)}%`);
    scene.style.setProperty('--my', `${((y + 0.5) * 100).toFixed(1)}%`);
  }

  function resetPointer() {
    const scene = sceneRef.current;
    if (!scene) return;
    scene.style.setProperty('--ry', '0deg');
    scene.style.setProperty('--rx', '0deg');
    scene.style.setProperty('--mx', '50%');
    scene.style.setProperty('--my', '50%');
  }

  return (
    <div
      ref={sceneRef}
      onPointerMove={handlePointerMove}
      onPointerLeave={resetPointer}
      className="kf-scene kf-tilt-scene relative mx-auto w-full max-w-xl lg:max-w-none"
    >
      <div aria-hidden="true" className="absolute -inset-8 -z-10 rounded-[3rem] bg-gradient-to-br from-lavender-200/70 via-white to-mocha-100/80 blur-2xl" />

      <div aria-hidden="true" className="kf-orbit kf-orbit-one hidden lg:block">
        <span className="kf-orbit-dot bg-mocha-500" />
      </div>
      <div aria-hidden="true" className="kf-orbit kf-orbit-two hidden lg:block">
        <span className="kf-orbit-dot bg-lavender-500" />
      </div>

      <div className="kf-float-chip absolute -left-5 top-12 z-20 hidden items-center gap-2 rounded-xl border border-lavender-300 bg-white px-3 py-2 shadow-lg lg:flex">
        <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-lavender-200 text-mocha-700"><Wand2 size={14} /></span>
        <span>
          <span className="block text-[11px] font-semibold text-mocha-900">AI repair ready</span>
          <span className="block text-[10px] text-platinum-500">Safe fixes · verified</span>
        </span>
      </div>

      <div className="kf-float-chip kf-float-chip-delayed absolute -right-5 bottom-20 z-20 hidden items-center gap-2 rounded-xl border border-green-200 bg-white px-3 py-2 shadow-lg lg:flex">
        <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-green-100 text-green-700"><CheckCircle2 size={14} /></span>
        <span>
          <span className="block text-[11px] font-semibold text-mocha-900">38 checks passed</span>
          <span className="block text-[10px] text-platinum-500">Cluster verified</span>
        </span>
      </div>

      <div className="kf-float-chip kf-float-chip-third absolute -right-2 top-8 z-20 hidden items-center gap-2 rounded-xl border border-platinum-200 bg-white px-3 py-2 shadow-lg lg:flex">
        <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-mocha-50 text-mocha-700"><Server size={14} /></span>
        <span>
          <span className="block text-[11px] font-semibold text-mocha-900">12 hosts ready</span>
          <span className="block text-[10px] text-platinum-500">SSH verified</span>
        </span>
      </div>

      <div className="kf-tilt-card relative">
        <div className="kf-card kf-hero-3d overflow-hidden rounded-2xl shadow-xl">
          <div className="kf-depth flex items-center justify-between border-b border-platinum-200 bg-white px-5 py-4">
            <div className="flex items-center gap-3">
              <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-mocha-600 text-white"><Boxes size={17} /></span>
              <div>
                <p className="text-sm font-semibold text-mocha-900">Production cluster</p>
                <p className="text-xs text-platinum-500">Last run 2 minutes ago</p>
              </div>
            </div>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-green-50 px-2.5 py-1 text-xs font-medium text-green-700 ring-1 ring-inset ring-green-200">
              <span className="h-1.5 w-1.5 rounded-full bg-green-500" /> Healthy
            </span>
          </div>

          <div className="kf-depth grid grid-cols-3 gap-3 bg-platinum-50 px-5 py-4">
            {[
              ['Hosts', '12'],
              ['Services', '4'],
              ['Checks', '38/38'],
            ].map(([label, value]) => (
              <div key={label} className="rounded-lg border border-platinum-200 bg-white px-3 py-2.5">
                <p className="text-[11px] font-medium uppercase tracking-wide text-platinum-500">{label}</p>
                <p className="mt-0.5 text-lg font-semibold tabular-nums text-mocha-900">{value}</p>
              </div>
            ))}
          </div>

          <div className="space-y-2 px-5 py-4">
            <p className="mb-2 text-xs font-semibold uppercase tracking-wide text-platinum-500">Workflow runs</p>
            {TYPES.map((type, index) => {
              const meta = (TYPE_META as Record<string, typeof TYPE_META.kubernetes>)[type] ?? TYPE_META.kubernetes;
              const Icon = meta.icon;
              const status = ['Ready', 'Running', 'Queued'][index];
              const statusClass = [
                'bg-green-50 text-green-700 ring-green-200',
                'bg-lavender-100 text-lavender-700 ring-lavender-300',
                'bg-platinum-100 text-platinum-700 ring-platinum-300',
              ][index];
              return (
                <div key={type} className="flex items-center gap-3 rounded-lg border border-platinum-200 bg-white px-3 py-2.5 transition hover:border-mocha-300">
                  <span className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${meta.tile}`}><Icon size={15} /></span>
                  <span className="min-w-0 flex-1 truncate text-sm font-medium text-platinum-800">{meta.label}</span>
                  <span className={`rounded-full px-2 py-0.5 text-[11px] font-medium ring-1 ring-inset ${statusClass}`}>{status}</span>
                </div>
              );
            })}
          </div>

          <div className="kf-depth border-t border-platinum-200 bg-platinum-50 px-5 py-4">
            <div className="mb-2 flex items-center gap-2 text-xs font-medium text-platinum-600">
              <CheckCircle2 size={13} /> Verification summary
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {['12 hosts connected', 'Control plane ready', '38 checks passed', 'Secrets kept in Vault'].map((item) => (
                <div key={item} className="flex items-center gap-2 rounded-lg border border-platinum-200 bg-white px-3 py-2 text-[11px] font-medium text-platinum-700">
                  <Check size={12} className="shrink-0 text-mocha-600" /> {item}
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function Hero() {
  return (
    <section className="relative overflow-hidden">
      <GridAccent className="kf-grid-drift absolute inset-x-0 top-0 h-[520px]" />
      <div className="relative grid w-full items-center gap-14 px-4 py-16 sm:px-6 sm:py-20 lg:grid-cols-[1.05fr_0.95fr] lg:gap-16 lg:px-8 lg:py-24 xl:px-10">
        <div>
          <span className="inline-flex items-center gap-2 rounded-full border border-lavender-300 bg-lavender-100 px-3 py-1 text-xs font-medium text-lavender-800">
            <span className="h-1.5 w-1.5 rounded-full bg-lavender-500" />
            Infrastructure automation, without the busywork
          </span>

          <h1 className="mt-6 text-4xl font-semibold leading-[1.1] tracking-tight text-mocha-900 sm:text-5xl lg:text-[3.4rem]">
            From bare hosts to <span className="bg-gradient-to-r from-mocha-600 to-lavender-700 bg-clip-text text-transparent">working infrastructure.</span>
          </h1>

          <p className="mt-6 max-w-xl text-base leading-7 text-platinum-700 sm:text-lg">
            KubeForge turns your host list into Kubernetes clusters, Kerberos domains and installed software. AI handles the repair work, then verifies every step.
          </p>

          <div className="mt-8 flex flex-wrap items-center gap-3">
            <Link to="/register" className="kf-btn-primary px-5 py-2.5 text-sm">
              Start building free <ArrowRight size={16} />
            </Link>
            <a href="#how-it-works" className="kf-btn-ghost px-5 py-2.5 text-sm">See how it works</a>
          </div>

          <div className="mt-7 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs text-platinum-600">
            <span className="inline-flex items-center gap-1.5"><CheckCircle2 size={14} className="text-mocha-600" /> Runs on your hosts</span>
            <span className="inline-flex items-center gap-1.5"><CheckCircle2 size={14} className="text-mocha-600" /> Setup in minutes</span>
          </div>
        </div>

        <ProductPreview />
      </div>
    </section>
  );
}

function Features() {
  return (
    <section id="features" className="scroll-mt-24 border-t border-platinum-200 bg-white/70 py-20 sm:py-24">
      <div className="w-full px-4 sm:px-6 lg:px-8 xl:px-10">
        <div className="max-w-2xl">
          <p className="text-xs font-semibold uppercase tracking-[0.18em] text-mocha-600">Capabilities</p>
          <h2 className="mt-3 text-3xl font-semibold tracking-tight text-mocha-900 sm:text-4xl">One workflow for the jobs that slow you down.</h2>
          <p className="mt-4 text-base leading-7 text-platinum-700">Pick a project type, add your hosts and let KubeForge carry the configuration through to a verified result.</p>
        </div>

        <div className="mt-10 grid gap-5 md:grid-cols-3">
          {TYPES.map((type) => {
            const meta = (TYPE_META as Record<string, typeof TYPE_META.kubernetes>)[type] ?? TYPE_META.kubernetes;
            const Icon = meta.icon;
            return (
              <article key={type} className="kf-card group flex flex-col p-6 transition duration-200 hover:-translate-y-0.5 hover:border-mocha-300 hover:shadow-lg">
                <div className={`mb-5 h-1 w-12 rounded-full ${meta.stripe}`} />
                <span className={`mb-5 flex h-11 w-11 items-center justify-center rounded-xl ${meta.tile}`}><Icon size={20} /></span>
                <h3 className="text-base font-semibold text-mocha-900">{meta.label}</h3>
                <p className="mt-2 flex-1 text-sm leading-6 text-platinum-700">{meta.blurb}</p>
                <Link to="/register" className="mt-5 inline-flex items-center gap-1.5 text-sm font-medium text-mocha-700 transition group-hover:gap-2.5">
                  Start a project <ArrowRight size={14} />
                </Link>
              </article>
            );
          })}
        </div>
      </div>
    </section>
  );
}

const STEPS = [
  {
    icon: Server,
    title: 'Connect your hosts',
    body: 'Add IP addresses and credentials to a project. Hosts stay isolated to the project you create them in.',
  },
  {
    icon: Workflow,
    title: 'Choose a workflow',
    body: 'Select Kubernetes, Kerberos or software installation. KubeForge builds the plan from your host roles.',
  },
  {
    icon: Wand2,
    title: 'Let KubeForge AI repair and verify',
    body: 'When a step fails, the AI diagnoses it, applies a safe fix and runs verification checks before you sign off.',
  },
];

function HowItWorks() {
  return (
    <section id="how-it-works" className="scroll-mt-24 border-y border-platinum-200 bg-gradient-to-b from-platinum-50 to-lavender-50 py-20 sm:py-24">
      <div className="w-full px-4 sm:px-6 lg:px-8 xl:px-10">
        <div className="max-w-2xl">
          <p className="text-xs font-semibold uppercase tracking-[0.18em] text-mocha-600">How it works</p>
          <h2 className="mt-3 text-3xl font-semibold tracking-tight text-mocha-900 sm:text-4xl">Three steps from host list to verified result.</h2>
        </div>

        <div className="relative mt-12 grid gap-8 md:grid-cols-3 md:gap-6">
          <div aria-hidden="true" className="absolute left-0 right-0 top-7 hidden h-px bg-gradient-to-r from-transparent via-platinum-300 to-transparent md:block" />
          {STEPS.map((step, index) => {
            const Icon = step.icon;
            return (
              <div key={step.title} className="relative">
                <div className="mb-5 flex items-center gap-3">
                  <span className="flex h-14 w-14 items-center justify-center rounded-2xl border border-platinum-200 bg-white text-mocha-700 shadow-soft"><Icon size={22} /></span>
                  <span className="flex h-7 w-7 items-center justify-center rounded-full bg-mocha-600 text-xs font-semibold text-white ring-4 ring-lavender-50">{index + 1}</span>
                </div>
                <h3 className="text-base font-semibold text-mocha-900">{step.title}</h3>
                <p className="mt-2 max-w-sm text-sm leading-6 text-platinum-700">{step.body}</p>
              </div>
            );
          })}
        </div>
      </div>
    </section>
  );
}

function SecurityStrip() {
  return (
    <section id="security" className="scroll-mt-24 bg-white py-14 sm:py-16">
      <div className="w-full px-4 sm:px-6 lg:px-8 xl:px-10">
        <div className="kf-card flex flex-col gap-6 border-mocha-700 bg-gradient-to-r from-mocha-900 to-mocha-700 p-7 text-white sm:flex-row sm:items-center sm:justify-between sm:p-9">
          <div className="flex items-start gap-4">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-lavender-200 text-mocha-800"><LockKeyhole size={20} /></span>
            <div>
              <h2 className="text-lg font-semibold sm:text-xl">Your credentials stay yours.</h2>
              <p className="mt-2 max-w-2xl text-sm leading-6 text-platinum-200">
                Vault credentials are encrypted at rest and used only while a workflow runs. Host data is project-scoped, so environments never share state — and secrets stay out of logs.
              </p>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2 sm:flex-col sm:items-end">
            <span className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1.5 text-xs font-medium text-white ring-1 ring-inset ring-white/15"><ShieldCheck size={13} /> Encrypted vault</span>
            <span className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1.5 text-xs font-medium text-white ring-1 ring-inset ring-white/15"><Check size={13} /> Project-scoped host data</span>
          </div>
        </div>
      </div>
    </section>
  );
}

function FinalCta() {
  return (
    <section className="bg-white pb-20 sm:pb-24">
      <div className="w-full px-4 sm:px-6 lg:px-8 xl:px-10">
        <div className="relative overflow-hidden rounded-2xl border border-lavender-300 bg-gradient-to-br from-lavender-100 via-white to-mocha-50 px-6 py-14 text-center sm:px-12 sm:py-16">
          <GridAccent className="absolute inset-0 opacity-60" />
          <div className="relative">
            <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-mocha-600 text-white shadow-soft"><Boxes size={22} /></span>
            <h2 className="mt-5 text-3xl font-semibold tracking-tight text-mocha-900 sm:text-4xl">Your next cluster starts with a host list.</h2>
            <p className="mx-auto mt-4 max-w-xl text-base leading-7 text-platinum-700">Create a free account, add a project and watch KubeForge take it from configuration to verification.</p>
            <div className="mt-8 flex flex-wrap items-center justify-center gap-3">
              <Link to="/register" className="kf-btn-primary px-5 py-2.5 text-sm">Start building free <ArrowRight size={16} /></Link>
              <a href="#how-it-works" className="kf-btn-ghost px-5 py-2.5 text-sm">Review the steps</a>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

function Footer() {
  return (
    <footer className="border-t border-platinum-200 bg-platinum-50">
      <div className="flex w-full flex-col gap-6 px-4 py-8 sm:flex-row sm:items-center sm:justify-between sm:px-6 lg:px-8 xl:px-10">
        <div>
          <Logo />
          <p className="mt-2 text-xs text-platinum-500">Infrastructure setup, handled.</p>
        </div>
        <nav aria-label="Footer" className="flex flex-wrap items-center gap-x-6 gap-y-2 text-sm text-platinum-600">
          <a href="#features" className="transition hover:text-mocha-700">Features</a>
          <a href="#how-it-works" className="transition hover:text-mocha-700">How it works</a>
          <a href="#security" className="transition hover:text-mocha-700">Security</a>
          <Link to="/docs" className="transition hover:text-mocha-700">Docs</Link>
          <Link to="/login" className="transition hover:text-mocha-700">Sign in</Link>
        </nav>
        <p className="text-xs text-platinum-500">© {new Date().getFullYear()} KubeForge</p>
      </div>
    </footer>
  );
}

export default function Landing() {
  return (
    <div className="min-h-screen bg-gradient-to-b from-white via-platinum-50 to-lavender-50 font-sans text-platinum-900">
      <MarketingNav />
      <main>
        <Hero />
        <Features />
        <HowItWorks />
        <SecurityStrip />
        <FinalCta />
      </main>
      <Footer />
    </div>
  );
}
