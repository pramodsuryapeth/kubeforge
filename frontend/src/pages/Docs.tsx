import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle, ArrowRight, ArrowUp, BookOpen, Building2, Check, CheckCircle2, ChevronLeft, ChevronRight,
  CircleHelp, Clock, Copy, Download, ExternalLink, FileText, Home, KeyRound,
  Layers, ListChecks, LockKeyhole, LogIn, Monitor, Printer, RefreshCw, Search, Server,
  Settings as SettingsIcon, ShieldCheck, Sparkles, Terminal, Trash2, Users, Wrench, X,
} from 'lucide-react';

/** Screenshots are copied byte-for-byte from the root "doc refrence images" folder. */
const SHOT = (name: any) => `/docs/reference/${name}`;

const SECTIONS = [
  { id: 'overview', label: 'Welcome', icon: BookOpen, keywords: 'introduction what is kubeforge product screenshots saas guide' },
  { id: 'before-you-begin', label: 'Before you begin', icon: ListChecks, keywords: 'checklist prerequisites ssh winrm sudo admin ports firewall vault credentials' },
  { id: 'concepts', label: 'Core concepts', icon: Layers, keywords: 'workspace project host credential connection snapshot discovery setup ai repair activity log' },
  { id: 'quick-start', label: 'Quick start', icon: Sparkles, keywords: 'first project account sign up setup verify' },
  { id: 'tour', label: 'Product tour', icon: Monitor, keywords: 'real screenshots workspace vault project pages' },
  { id: 'workspace', label: 'Workspace tour', icon: ListChecks, keywords: 'sidebar header help button navigation menu full screen organization team ai settings' },
  { id: 'account', label: 'Account and sign-in', icon: LogIn, keywords: 'register login sign in google account password session logout personal company invitation workspace' },
  { id: 'organization', label: 'Organizations', icon: Building2, keywords: 'tenant organization company switch workspace membership admin rename slug isolation' },
  { id: 'team', label: 'Team and roles', icon: Users, keywords: 'invite invitation email link role viewer operator approver reviewer admin deactivate reactivate revoke resend last admin permissions' },
  { id: 'vault', label: 'Vault credentials', icon: KeyRound, keywords: 'secret password ssh key windows domain edit delete rotate' },
  { id: 'hosts', label: 'Hosts and roles', icon: Server, keywords: 'ssh winrm ip address port credential role control plane worker dc host menu edit delete' },
  { id: 'connection', label: 'Check Connection', icon: CheckCircle2, keywords: 'selected hosts all hosts single host snapshot connected failed install data unavailable' },
  { id: 'kubernetes', label: 'Kubernetes projects', icon: Layers, keywords: 'rke2 kubeadm kubespray calico control plane worker discover rollback' },
  { id: 'kerberos', label: 'Kerberos projects', icon: Server, keywords: 'domain controller dc linux worker dsrm netbios config package reboot' },
  { id: 'software', label: 'Software projects', icon: Wrench, keywords: 'tomcat wildfly postgres mysql docker nginx harbor iis prepare install' },
  { id: 'uninstall', label: 'Uninstall software', icon: Trash2, keywords: 'uninstall remove software delete data host drawer completed install matching uninstaller' },
  { id: 'ai-healing', label: 'AI repair', icon: RefreshCw, keywords: 'kubeforge ai heal vm repair diagnosis low medium risk high approval agent commands solution' },
  { id: 'ai-harness', label: 'AI harness', icon: Sparkles, keywords: 'local ollama model evidence retrieve feedback verified cases safety gate confidence destructive command' },
  { id: 'ai-settings', label: 'AI settings', icon: SettingsIcon, keywords: 'tenant override platform default mandatory restriction inherit env local model dynamic investigation apply kb reasoning cases admin' },
  { id: 'status', label: 'Status meanings', icon: CheckCircle2, keywords: 'draft connected discovered setting up awaiting approval awaiting reboot ready failed gated buttons' },
  { id: 'operations', label: 'Menus and operations', icon: Wrench, keywords: 'three dot project menu host menu edit delete host rotate credential resume setup' },
  { id: 'recipes', label: 'Common recipes', icon: Sparkles, keywords: 'first kubernetes cluster first kerberos domain install tomcat move host credential' },
  { id: 'architecture', label: 'Security and data', icon: ShieldCheck, keywords: 'browser api vault project snapshots isolation secrets encryption project scope' },
  { id: 'remote-access', label: 'Remote callbacks', icon: Server, keywords: 'dev tunnel public base url callback kerberos vm backend reachability https' },
  { id: 'settings', label: 'Install settings', icon: Terminal, keywords: 'tomcat postgres nginx harbor docker iis examples' },
  { id: 'process', label: 'The full process', icon: ListChecks, keywords: 'workflow steps connection discovery setup repair verification images' },
  { id: 'screenshots', label: 'Screenshot index', icon: Monitor, keywords: 'all images reference gallery real ui' },
  { id: 'whats-new', label: "What's new", icon: Sparkles, keywords: 'recent improvements v2.2 local ai safety docker uninstall tunnel kubernetes matrix' },
  { id: 'troubleshooting', label: 'Troubleshooting', icon: AlertTriangle, keywords: 'unreachable permission port conflict approval errors' },
  { id: 'faq', label: 'FAQ', icon: CircleHelp, keywords: 'questions security shared hosts activity log full screen docs' },
  { id: 'glossary', label: 'Glossary', icon: BookOpen, keywords: 'dc worker control plane cni cidr dsrm netbios snapshot approval rollback definitions' },
];

const TOUR = [
  { label: 'Workspace', src: SHOT('workspace.png'), caption: 'The dashboard shows project totals, readiness and quick actions across the full-width workspace.' },
  { label: 'Vault', src: SHOT('vault.png'), caption: 'The Vault lists credential references and usernames; credential secrets are never shown after saving.' },
  { label: 'Add credential', src: SHOT('vault-add-credential.png'), caption: 'The Add credential dialog encrypts the secret before it is stored.' },
  { label: 'Project types', src: SHOT('project-types.png'), caption: 'Kubernetes, Kerberos and Software are selected from one project-type page.' },
  { label: 'Choose type', src: SHOT('choose-project-type.png'), caption: 'The same chooser is available whenever a new project is started.' },
  { label: 'Kubernetes form', src: SHOT('new-project.png'), caption: 'The Kubernetes form includes version, network settings and the AI model drop-down.' },
  { label: 'Kubernetes hosts', src: SHOT('kubernetes-hosts.png'), caption: 'Hosts are added with a Vault credential, role, OS and port.' },
  { label: 'Kerberos setup', src: SHOT('kerberos-setup.png'), caption: 'Kerberos captures the domain, NetBIOS name, DSRM password and backend URL at creation.' },
  { label: 'Software form', src: SHOT('software-project-form.png'), caption: 'Software projects collect hosts before an installer is chosen.' },
  { label: 'Kubernetes project', src: SHOT('project-kubernetes.png'), caption: 'A Kubernetes project shows Check Connection, Discover and Start Kubernetes Setup.' },
  { label: 'Kerberos project', src: SHOT('project-kerberos.png'), caption: 'A Kerberos project uses the same three-step flow with DC and Worker roles.' },
  { label: 'Software project', src: SHOT('project-software.png'), caption: 'A software project groups selected hosts before installation.' },
];

function AnchorButton({ id }: any) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(`${window.location.origin}/docs#${id}`);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch { window.location.hash = id; }
  }
  return (
    <button onClick={copy} title={copied ? 'Link copied' : 'Copy link to this section'} aria-label={copied ? 'Link copied' : 'Copy link to this section'} className="rounded-lg p-1.5 text-platinum-400 transition hover:bg-platinum-100 hover:text-mocha-700">
      {copied ? <Check size={15} className="text-green-600" /> : <Copy size={15} />}
    </button>
  );
}

function CodeBlock({ label, code }: any) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch { /* clipboard unavailable */ }
  }
  return (
    <div className="overflow-hidden rounded-xl border border-platinum-200 bg-platinum-900">
      <div className="flex items-center justify-between gap-3 border-b border-white/10 px-4 py-2">
        <p className="flex items-center gap-2 text-xs font-medium text-platinum-300"><Terminal size={13} /> {label}</p>
        <button onClick={copy} className="inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] text-platinum-300 transition hover:bg-white/10 hover:text-white">
          {copied ? <><Check size={12} /> Copied</> : <><Copy size={12} /> Copy</>}
        </button>
      </div>
      <pre className="overflow-x-auto px-4 py-3 font-mono-log text-[12px] leading-6 text-platinum-100">{code}</pre>
    </div>
  );
}

function Section({ id, eyebrow, title, children }: any) {
  return (
    <section id={id} className="scroll-mt-28 border-t border-platinum-200 pt-10 first:border-0 first:pt-0">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-[0.18em] text-lavender-700">{eyebrow}</p>
          <h2 className="mt-2 text-2xl font-semibold tracking-tight text-mocha-900 sm:text-3xl">{title}</h2>
        </div>
        <AnchorButton id={id} />
      </div>
      <div className="mt-5 space-y-5 text-sm leading-7 text-platinum-700">{children}</div>
    </section>
  );
}

function Step({ number, title, children }: any) {
  return (
    <li className="flex gap-4">
      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-mocha-600 text-xs font-semibold text-white ring-4 ring-mocha-50">{number}</span>
      <div className="min-w-0 pt-0.5">
        <p className="font-semibold text-mocha-900">{title}</p>
        <div className="mt-1 text-sm leading-7 text-platinum-700">{children}</div>
      </div>
    </li>
  );
}

function Note({ tone = 'info', title, children }: { tone?: 'info' | 'warn' | 'safe'; title?: ReactNode; children?: ReactNode }) {
  const tones = {
    info: 'border-lavender-300 bg-lavender-50 text-lavender-900',
    warn: 'border-amber-300 bg-amber-50 text-amber-900',
    safe: 'border-green-300 bg-green-50 text-green-900',
  };
  return (
    <div className={`rounded-xl border p-4 text-sm leading-7 ${tones[tone]}`}>
      <p className="flex items-center gap-2 font-semibold"><ShieldCheck size={15} /> {title}</p>
      <div className="mt-1">{children}</div>
    </div>
  );
}

function ScreenshotImage({ src, alt, className = '' }: any) {
  const [failed, setFailed] = useState(false);
  if (failed) {
    return (
      <div className={`flex min-h-40 items-center justify-center bg-platinum-100 px-4 text-center text-xs text-platinum-500 ${className}`}>
        Screenshot pending: {alt}
      </div>
    );
  }
  return <img src={src} alt={alt} className={className} loading="lazy" onError={() => setFailed(true)} />;
}

function ImagePanel({ src, alt, caption }: any) {
  return (
    <figure className="kf-card overflow-hidden">
      <div className="relative bg-white">
        <ScreenshotImage src={src} alt={alt} className="block max-h-[30rem] w-full bg-white object-contain" />
      </div>
      <figcaption className="flex items-start justify-between gap-3 border-t border-platinum-100 bg-white px-4 py-2.5 text-xs text-platinum-500">
        <span>{caption}</span>
        <a href={src} target="_blank" rel="noreferrer" className="inline-flex shrink-0 items-center gap-1 font-medium text-mocha-700 hover:underline">Full size <ExternalLink size={11} /></a>
      </figcaption>
    </figure>
  );
}

function DataTable({ headers, rows }: any) {
  return (
    <div className="kf-card overflow-hidden">
      <table className="w-full text-left text-sm">
        <thead className="bg-platinum-50 text-xs uppercase tracking-wide text-platinum-500">
          <tr>{headers.map((header: any) => <th key={header} className="px-4 py-3 font-medium">{header}</th>)}</tr>
        </thead>
        <tbody className="divide-y divide-platinum-100">
          {rows.map((row: any) => (
            <tr key={row[0]}>
              {row.map((cell: any, i: any) => (
                <td key={i} className={`px-4 py-3 ${i === 0 ? 'font-medium text-mocha-900' : 'text-platinum-600'}`}>{cell}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Disclosure({ title, children }: any) {
  return (
    <details className="kf-card group p-4">
      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 text-sm font-semibold text-mocha-900">
        {title}
        <span className="text-platinum-400 transition group-open:rotate-90"><ArrowRight size={15} /></span>
      </summary>
      <div className="mt-3 space-y-3 text-sm leading-7 text-platinum-700">{children}</div>
    </details>
  );
}

function ScreenshotGrid({ items }: any) {
  return (
    <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-3">
      {items.map(([src, alt, caption]: any) => (
        <ImagePanel key={src} real src={SHOT(src)} alt={alt} caption={caption} />
      ))}
    </div>
  );
}

function Code({ children }: any) {
  return <code className="rounded bg-platinum-100 px-1.5 py-0.5 font-mono-log text-[12px] text-mocha-800">{children}</code>;
}

function QuickLink({ icon: Icon, title, body, href }: any) {
  return (
    <a href={href} className="kf-card group flex items-start gap-3 p-4 transition hover:-translate-y-0.5 hover:border-mocha-300 hover:shadow-md">
      <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-mocha-50 text-mocha-700"><Icon size={17} /></span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold text-mocha-900">{title}</span>
        <span className="mt-0.5 block text-xs leading-6 text-platinum-600">{body}</span>
      </span>
      <ArrowRight size={14} className="mt-1 text-platinum-400 transition group-hover:translate-x-0.5 group-hover:text-mocha-600" />
    </a>
  );
}

function FlowStrip({ title, subtitle, steps, href }: any) {
  return (
    <div className="kf-card p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <p className="text-sm font-semibold text-mocha-900">{title}</p>
          <p className="mt-0.5 text-xs leading-6 text-platinum-600">{subtitle}</p>
        </div>
        <a href={href} className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-mocha-700 hover:underline">Read flow <ArrowRight size={11} /></a>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {steps.map((step: any, i: any) => (
          <span key={step} className="contents">
            <span className="rounded-lg bg-platinum-100 px-2.5 py-1 text-[11px] font-medium text-mocha-800">{step}</span>
            {i < steps.length - 1 && <ChevronRight size={12} className="text-platinum-400" />}
          </span>
        ))}
      </div>
    </div>
  );
}

function SectionPager({ active }: any) {
  const index = Math.max(0, SECTIONS.findIndex((section) => section.id === active));
  const previous = SECTIONS[index - 1];
  const next = SECTIONS[index + 1];
  return (
    <div className="grid gap-3 border-t border-platinum-200 pt-6 sm:grid-cols-2">
      {previous ? (
        <a href={`#${previous.id}`} className="kf-card flex items-start gap-3 p-4 transition hover:border-mocha-300">
          <ChevronLeft size={16} className="mt-0.5 shrink-0 text-platinum-400" />
          <span><span className="block text-[11px] uppercase tracking-wide text-platinum-500">Previous</span><span className="mt-0.5 block text-sm font-semibold text-mocha-900">{previous.label}</span></span>
        </a>
      ) : <span />}
      {next && (
        <a href={`#${next.id}`} className="kf-card flex items-start justify-end gap-3 p-4 text-right transition hover:border-mocha-300">
          <span><span className="block text-[11px] uppercase tracking-wide text-platinum-500">Next</span><span className="mt-0.5 block text-sm font-semibold text-mocha-900">{next.label}</span></span>
          <ChevronRight size={16} className="mt-0.5 shrink-0 text-platinum-400" />
        </a>
      )}
    </div>
  );
}

function BackToTop() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    function onScroll() { setVisible(window.scrollY > 600); }
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  if (!visible) return null;
  return (
    <button onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })} className="fixed bottom-5 right-5 z-40 inline-flex items-center gap-1.5 rounded-full bg-mocha-700 px-3.5 py-2.5 text-xs font-medium text-white shadow-lg transition hover:bg-mocha-800" aria-label="Back to top">
      <ArrowUp size={14} /> <span className="hidden sm:inline">Back to top</span>
    </button>
  );
}

function FooterGroup({ title, icon: Icon, links }: any) {
  return (
    <div className="kf-card p-4">
      <p className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-[0.16em] text-platinum-500"><Icon size={14} className="text-lavender-700" /> {title}</p>
      <div className="mt-3 space-y-1">
        {links.map(([label, href]: any) => (
          <a key={label} href={href} className="group flex items-center justify-between gap-2 rounded-md px-1 py-1.5 text-sm text-platinum-600 transition hover:bg-platinum-50 hover:text-mocha-800">
            <span>{label}</span>
            <ArrowRight size={12} className="shrink-0 text-platinum-300 opacity-0 transition group-hover:translate-x-0.5 group-hover:opacity-100 group-hover:text-mocha-600" />
          </a>
        ))}
      </div>
    </div>
  );
}

function DocsFooter({ workspace, newProject, publicView }: any) {
  return (
    <footer className="border-t border-platinum-200 bg-platinum-50">
      <div className="w-full px-4 py-10 sm:px-6 lg:px-8 xl:px-10">
        <div className="flex flex-col gap-5 rounded-2xl border border-lavender-300 bg-gradient-to-br from-lavender-100 via-white to-mocha-50 p-6 sm:flex-row sm:items-center sm:justify-between">
          <div className="max-w-2xl">
            <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-lavender-700">Ready when you are</p>
            <h2 className="mt-2 text-xl font-semibold tracking-tight text-mocha-900 sm:text-2xl">Start with a credential. Finish with a verified host.</h2>
            <p className="mt-2 text-sm leading-7 text-platinum-700">Follow the real screens, check every host before setup, and keep uninstall available when you need it.</p>
          </div>
          <div className="flex shrink-0 flex-wrap gap-2">
            <Link to={newProject} className="kf-btn-primary">Create a project <ArrowRight size={14} /></Link>
            <a href="#before-you-begin" className="kf-btn-ghost">Read checklist</a>
          </div>
        </div>

        <div className="mt-8 grid gap-4 md:grid-cols-2 lg:grid-cols-[minmax(0,1.4fr)_repeat(5,minmax(0,1fr))]">
          <div className="kf-card p-5">
            <div className="flex items-center gap-2.5">
              <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-mocha-600 text-white"><BookOpen size={18} /></span>
              <div>
                <p className="text-sm font-semibold text-mocha-900">KubeForge Docs</p>
                <p className="text-[11px] text-platinum-500">Full product manual · Version 2.2</p>
              </div>
            </div>
            <p className="mt-4 max-w-sm text-sm leading-7 text-platinum-600">Provisioning, repair, verification and software lifecycle in one workspace. This guide is scoped to the documentation page only.</p>
            <div className="mt-4 flex flex-wrap gap-2">
              {[
                [String(SECTIONS.length), 'chapters'],
                ['12', 'real screenshots'],
                ['0', 'generated images'],
                ['2.2', 'current version'],
              ].map(([value, label]) => (
                <span key={label} className="rounded-full border border-lavender-200 bg-lavender-50 px-2.5 py-1 text-[11px] text-platinum-600"><b className="text-mocha-800">{value}</b> {label}</span>
              ))}
            </div>
          </div>
          <FooterGroup icon={KeyRound} title="Start here" links={[
            ['Add a credential', '#vault'],
            ['Create your first project', '#quick-start'],
            ['Account and sign-in', '#account'],
            ['Organizations', '#organization'],
            ['Check Connection', '#connection'],
            ['Uninstall software', '#uninstall'],
          ]} />
          <FooterGroup icon={Users} title="Access control" links={[
            ['Team and roles', '#team'],
            ['Invite a teammate', '#team'],
            ['AI settings', '#ai-settings'],
            ['Status meanings', '#status'],
          ]} />
          <FooterGroup icon={Server} title="Project flows" links={[
            ['Kubernetes projects', '#kubernetes'],
            ['Kerberos projects', '#kerberos'],
            ['Software projects', '#software'],
            ['AI repair and approvals', '#ai-healing'],
            ['Local AI harness', '#ai-harness'],
            ['The complete process', '#process'],
          ]} />
          <FooterGroup icon={Wrench} title="Workflows" links={[
            ['Menus and operations', '#operations'],
            ['Common recipes', '#recipes'],
            ['Install settings', '#settings'],
            ['Remote callbacks', '#remote-access'],
            ["What's new", '#whats-new'],
            ['Screenshot index', '#screenshots'],
          ]} />
          <FooterGroup icon={CircleHelp} title="Help" links={[
            ['Before you begin', '#before-you-begin'],
            ['Security and data', '#architecture'],
            ['Troubleshooting', '#troubleshooting'],
            ['FAQ', '#faq'],
            ['Glossary', '#glossary'],
          ]} />
        </div>

        <div className="mt-4 grid gap-3 md:grid-cols-3">
          <div className="kf-card p-4">
            <p className="flex items-center gap-2 text-xs font-semibold text-mocha-900"><Search size={14} className="text-lavender-700" /> Faster search</p>
            <p className="mt-1 text-xs leading-6 text-platinum-600">Press <Code>/</Code> or <Code>⌘K</Code> to jump to any topic.</p>
          </div>
          <div className="kf-card p-4">
            <p className="flex items-center gap-2 text-xs font-semibold text-mocha-900"><Monitor size={14} className="text-lavender-700" /> Real screenshots</p>
            <p className="mt-1 text-xs leading-6 text-platinum-600">Use arrow keys in the tour and open any image full size.</p>
          </div>
          <div className="kf-card p-4">
            <p className="flex items-center gap-2 text-xs font-semibold text-mocha-900"><Copy size={14} className="text-lavender-700" /> Share a section</p>
            <p className="mt-1 text-xs leading-6 text-platinum-600">Use the copy icon beside a heading to get a direct link.</p>
          </div>
        </div>

        <div className="kf-card mt-4 flex flex-wrap items-center justify-between gap-3 px-4 py-4 text-xs text-platinum-500">
          <p>Every screenshot is from the real KubeForge interface, copied without modification. No fake or generated images.</p>
          <div className="flex flex-wrap items-center gap-2">
            <a href="/docs/USER_GUIDE.md" download className="kf-btn-ghost"><Download size={13} /> Download guide</a>
            <button onClick={() => window.print()} className="kf-btn-ghost"><Printer size={13} /> Print guide</button>
            <Link to={workspace} className="kf-btn-ghost"><Home size={13} /> {publicView ? 'Back to site' : 'Open workspace'}</Link>
          </div>
        </div>
      </div>
    </footer>
  );
}

function ScreenshotTour() {
  const [index, setIndex] = useState(0);
  const shot = TOUR[index];
  useEffect(() => {
    function onKey(e: any) {
      const tag = e.target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea') return;
      if (e.key === 'ArrowLeft') { e.preventDefault(); setIndex((i) => (i - 1 + TOUR.length) % TOUR.length); }
      if (e.key === 'ArrowRight') { e.preventDefault(); setIndex((i) => (i + 1) % TOUR.length); }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  if (!shot) return null;
  return (
    <div className="kf-card overflow-hidden">
      <div className="flex flex-wrap items-center gap-1 border-b border-platinum-200 bg-platinum-50 px-3 py-2">
        {TOUR.map((item, i) => (
          <button key={item.label} onClick={() => setIndex(i)} className={`rounded-lg px-3 py-1.5 text-xs font-medium transition ${i === index ? 'bg-white text-mocha-800 shadow-soft' : 'text-platinum-600 hover:bg-white'}`}>
            {item.label}
          </button>
        ))}
      </div>
      <div className="bg-white">
        <ScreenshotImage src={shot.src} alt={`KubeForge ${shot.label} screen`} className="block max-h-[34rem] w-full bg-white object-contain" />
      </div>
      <div className="flex items-center justify-between gap-4 border-t border-platinum-100 bg-white px-4 py-3">
        <p className="text-xs leading-6 text-platinum-600">{shot.caption}</p>
        <div className="flex shrink-0 items-center gap-2">
          <button onClick={() => setIndex((i) => (i - 1 + TOUR.length) % TOUR.length)} aria-label="Previous screenshot" className="rounded-lg border border-platinum-200 p-1.5 text-platinum-500 transition hover:bg-platinum-50 hover:text-mocha-700"><ChevronLeft size={14} /></button>
          <span className="text-[11px] font-medium text-mocha-700">{index + 1} / {TOUR.length}</span>
          <button onClick={() => setIndex((i) => (i + 1) % TOUR.length)} aria-label="Next screenshot" className="rounded-lg border border-platinum-200 p-1.5 text-platinum-500 transition hover:bg-platinum-50 hover:text-mocha-700"><ChevronRight size={14} /></button>
          <a href={shot.src} target="_blank" rel="noreferrer" aria-label="Open full-size screenshot" className="rounded-lg border border-platinum-200 p-1.5 text-platinum-500 transition hover:bg-platinum-50 hover:text-mocha-700"><ExternalLink size={14} /></a>
        </div>
      </div>
      <p className="border-t border-platinum-100 bg-platinum-50 px-4 py-2 text-[11px] text-platinum-500">Tip: use the left and right arrow keys to move through the screenshots.</p>
    </div>
  );
}

function Feedback() {
  const [vote, setVote] = useState<'yes' | 'no' | null>(null);
  return (
    <div className="rounded-2xl border border-platinum-200 bg-white p-5">
      <p className="text-sm font-semibold text-mocha-900">Was this guide helpful?</p>
      {vote === null ? (
        <div className="mt-3 flex flex-wrap gap-2">
          <button onClick={() => setVote('yes')} className="kf-btn-soft"><Check size={14} /> Yes, it helped</button>
          <button onClick={() => setVote('no')} className="kf-btn-ghost">Not quite</button>
        </div>
      ) : (
        <p className="mt-2 flex items-center gap-2 text-sm text-platinum-600"><CheckCircle2 size={15} className="text-green-600" /> Thanks — your feedback helps us improve the docs.</p>
      )}
    </div>
  );
}

export default function Docs({ publicView = false }) {
  const [active, setActive] = useState('overview');
  const [query, setQuery] = useState('');
  const [progress, setProgress] = useState(0);
  const searchRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    function onScroll() {
      const height = document.documentElement.scrollHeight - window.innerHeight;
      setProgress(height > 0 ? Math.min(100, (window.scrollY / height) * 100) : 0);
    }
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);

  useEffect(() => {
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.filter((e) => e.isIntersecting).sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
        if (visible) setActive(visible.target.id);
      },
      { rootMargin: '-96px 0px -65% 0px', threshold: [0.1, 0.4] },
    );
    SECTIONS.forEach(({ id }) => {
      const el = document.getElementById(id);
      if (el) observer.observe(el);
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    function onKey(e: any) {
      const tag = e.target?.tagName?.toLowerCase();
      if (e.key === '/' && tag !== 'input' && tag !== 'textarea') { e.preventDefault(); searchRef.current?.focus(); }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); searchRef.current?.focus(); }
      if (e.key === 'Escape' && document.activeElement === searchRef.current) searchRef.current?.blur();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const filtered = SECTIONS.filter((s) => `${s.label} ${s.keywords}`.toLowerCase().includes(query.trim().toLowerCase()));
  const activeLabel = SECTIONS.find((section) => section.id === active)?.label || 'Welcome';
  const workspace = '/';
  const newProject = publicView ? '/register' : '/projects/new';
  const vault = publicView ? '/register' : '/vault';

  return (
    <div className="min-h-screen bg-platinum-50">
      <header className="sticky top-0 z-30 border-b border-platinum-200 bg-white/90 backdrop-blur-xl">
        <div className="flex h-16 w-full items-center justify-between gap-4 px-4 sm:px-6 lg:px-8 xl:px-10">
          <div className="flex min-w-0 items-center gap-3">
            <Link to="/" className="flex shrink-0 items-center gap-2.5">
              <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-mocha-600 text-white"><BookOpen size={18} /></span>
              <span className="text-base font-semibold tracking-tight text-mocha-900">KubeForge Docs</span>
            </Link>
            <span className="hidden items-center gap-1 text-xs text-platinum-400 md:flex"><ChevronRight size={13} /> User guide</span>
          </div>
          <div className="flex items-center gap-2">
            <a href="/docs/USER_GUIDE.md" download className="kf-btn-ghost hidden lg:inline-flex"><FileText size={14} /> Guide</a>
            <button onClick={() => window.print()} className="kf-btn-ghost hidden lg:inline-flex"><Printer size={14} /> Print</button>
            <Link to="/docs" target="_blank" rel="noreferrer" className="kf-btn-ghost hidden sm:inline-flex"><ExternalLink size={14} /> New tab</Link>
            <Link to={workspace} className="kf-btn-ghost hidden sm:inline-flex"><Home size={14} /> {publicView ? 'Back to site' : 'Workspace'}</Link>
            <Link to={publicView ? '/login' : '/'} className="kf-btn-primary">{publicView ? 'Open console' : 'Open workspace'} <ArrowRight size={14} /></Link>
          </div>
        </div>
        <div className="absolute inset-x-0 bottom-0 h-0.5 bg-transparent">
          <div className="h-full bg-gradient-to-r from-mocha-600 to-lavender-500 transition-[width] duration-150" style={{ width: `${progress}%` }} />
        </div>
      </header>

      <div className="w-full">
        <section className="kf-hero relative overflow-hidden bg-gradient-to-br from-mocha-800 via-mocha-700 to-lavender-800 px-4 py-10 text-white sm:px-6 lg:px-8 lg:py-14 xl:px-10">
          <div className="kf-grid-overlay absolute inset-0 opacity-25" aria-hidden />
          <div className="relative grid gap-8 lg:grid-cols-[minmax(0,1fr)_22rem] lg:items-center">
            <div className="max-w-4xl">
              <span className="inline-flex items-center gap-1.5 rounded-full bg-white/10 px-3 py-1 text-[11px] font-medium ring-1 ring-inset ring-white/20"><BookOpen size={12} /> Product documentation · v2.2</span>
              <h1 className="mt-4 text-3xl font-semibold tracking-tight sm:text-4xl lg:text-5xl">Set up infrastructure with confidence.</h1>
              <p className="mt-3 text-sm leading-7 text-platinum-200 sm:text-base">
                A complete guide to credentials, hosts, Kubernetes, Kerberos, software installs and AI-assisted repair. Every screenshot below is captured from the real KubeForge interface.
              </p>
              <div className="mt-5 flex flex-wrap gap-2.5">
                <Link to={newProject} className="inline-flex items-center gap-1.5 rounded-lg bg-white px-4 py-2.5 text-sm font-semibold text-mocha-800 transition hover:bg-lavender-100">Create a project <ArrowRight size={14} /></Link>
                <Link to={workspace} className="inline-flex items-center gap-1.5 rounded-lg bg-white/10 px-4 py-2.5 text-sm font-medium text-white ring-1 ring-inset ring-white/20 transition hover:bg-white/15">Go to workspace</Link>
                <a href="/docs/USER_GUIDE.md" download className="inline-flex items-center gap-1.5 rounded-lg bg-white/10 px-4 py-2.5 text-sm font-medium text-white ring-1 ring-inset ring-white/20 transition hover:bg-white/15"><Download size={14} /> Download guide</a>
                <a href="https://pramodsuryapeth.github.io/kubeforge/" target="_blank" rel="noreferrer" className="inline-flex items-center gap-1.5 rounded-lg bg-white/10 px-4 py-2.5 text-sm font-medium text-white ring-1 ring-inset ring-white/20 transition hover:bg-white/15"><ExternalLink size={14} /> Live docs</a>
              </div>
              <p className="mt-4 flex items-center gap-1.5 text-xs text-platinum-300"><Clock size={13} /> Updated for KubeForge 2.2 · approximately 25 minutes to read</p>
            </div>
            <div className="hidden rounded-2xl border border-white/15 bg-white/10 p-5 ring-1 ring-inset ring-white/10 backdrop-blur-sm lg:block">
              <p className="text-xs font-semibold uppercase tracking-[0.16em] text-lavender-200">At a glance</p>
              <div className="mt-4 space-y-3">
                {[
                  ['3', 'project types with dedicated step flows'],
                  [String(SECTIONS.length), 'guided chapters from first login to uninstall'],
                  ['1', 'encrypted Vault per workspace'],
                  ['5', 'roles from viewer to tenant admin'],
                  ['0', 'automatic host checks on page open'],
                ].map(([value, label]) => (
                  <div key={label} className="flex items-start gap-3">
                    <span className="text-2xl font-semibold text-white">{value}</span>
                    <span className="pt-1 text-xs leading-5 text-platinum-300">{label}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </section>

        <div className="w-full px-4 py-8 sm:px-6 lg:px-8 lg:py-10 xl:px-10">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
            <QuickLink icon={KeyRound} title="Add a credential" body="Register an encrypted SSH or WinRM login in Vault." href="#vault" />
            <QuickLink icon={Server} title="Connect a host" body="Add name, IP, OS, port and credential, then check it." href="#hosts" />
            <QuickLink icon={Users} title="Invite your team" body="Send a secure invitation and assign the right role." href="#team" />
            <QuickLink icon={Building2} title="Organizations and access" body="Understand tenants, membership and switching workspaces." href="#organization" />
            <QuickLink icon={RefreshCw} title="Understand AI repair" body="See diagnosis, visible commands, auto-apply and approvals." href="#ai-healing" />
            <QuickLink icon={SettingsIcon} title="Tune AI settings" body="Tenant overrides, platform defaults and mandatory limits." href="#ai-settings" />
            <QuickLink icon={Trash2} title="Uninstall software" body="Remove a completed install from the host drawer." href="#uninstall" />
            <QuickLink icon={AlertTriangle} title="Fix a problem" body="Unreachable hosts, permissions and port conflicts." href="#troubleshooting" />
          </div>

          <div className="mt-8 grid gap-8 xl:grid-cols-[17rem_minmax(0,1fr)_18rem]">
            <aside className="xl:sticky xl:top-24 xl:self-start">
              <div className="relative mb-3">
                <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-platinum-400" />
                <input ref={searchRef} value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search docs  /  ⌘K" aria-label="Search documentation topics" className="kf-input py-2 pl-9 pr-8 text-xs" />
                {query && <button onClick={() => { setQuery(''); searchRef.current?.focus(); }} aria-label="Clear search" className="absolute right-2 top-1/2 -translate-y-1/2 rounded p-1 text-platinum-400 hover:bg-platinum-100"><X size={12} /></button>}
              </div>
              <p className="mb-3 px-3 text-[11px] font-semibold uppercase tracking-[0.16em] text-platinum-500">On this page {query && `· ${filtered.length}`}</p>
              <nav className="flex gap-1 overflow-x-auto pb-2 xl:block xl:overflow-visible xl:pb-0" aria-label="Documentation sections">
                {filtered.length === 0 && (
                  <div className="px-3 py-2">
                    <p className="text-xs text-platinum-500">No topics match “{query}”.</p>
                    <button onClick={() => { setQuery(''); searchRef.current?.focus(); }} className="mt-2 text-xs font-medium text-mocha-700 hover:underline">Clear search</button>
                  </div>
                )}
                {filtered.map(({ id, label, icon: Icon }) => (
                  <a key={id} href={`#${id}`} onClick={() => setActive(id)} aria-current={active === id ? 'location' : undefined} className={`flex shrink-0 items-center gap-2.5 rounded-lg px-3 py-2 text-sm font-medium transition xl:shrink ${active === id ? 'bg-white text-mocha-800 shadow-soft' : 'text-platinum-600 hover:bg-white hover:text-mocha-800'}`}>
                    <Icon size={15} className={active === id ? 'text-mocha-600' : 'text-platinum-400'} />
                    {label}
                  </a>
                ))}
              </nav>
              <div className="mt-5 hidden rounded-xl border border-platinum-200 bg-white p-4 xl:block">
                <p className="flex items-center gap-2 text-xs font-semibold text-mocha-900"><ShieldCheck size={14} className="text-lavender-700" /> Safe by design</p>
                <p className="mt-2 text-xs leading-6 text-platinum-600">Host data is project-scoped. Vault secrets stay encrypted; install account passwords can be revealed only by an explicit request.</p>
                <Link to="/docs" target="_blank" rel="noreferrer" className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-mocha-700 hover:underline">Open docs in new tab <ExternalLink size={11} /></Link>
              </div>
            </aside>

            <main className="min-w-0 space-y-14 pb-16">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-platinum-200 bg-white px-4 py-3">
                <p className="flex items-center gap-2 text-xs text-platinum-500"><BookOpen size={14} /> KubeForge Docs <ChevronRight size={12} /> <span className="font-medium text-mocha-800">{activeLabel}</span></p>
                <p className="text-xs text-platinum-500">Chapter {SECTIONS.findIndex((section) => section.id === active) + 1} of {SECTIONS.length}</p>
              </div>
              <Section id="overview" eyebrow="Welcome" title="What KubeForge does">
                <p>
                  KubeForge takes a list of Linux or Windows hosts and carries it through a complete setup workflow: connection checks, configuration, installation, AI-assisted repair and verification. You keep control of the hosts — KubeForge connects to them with the credential you store in the Vault.
                </p>
                <div className="grid gap-3 sm:grid-cols-3">
                  {[
                    ['Kubernetes', 'Provision a cluster with RKE2, kubeadm or Kubespray, then verify it.'],
                    ['Kerberos', 'Promote a Windows domain controller and prepare Linux workers.'],
                    ['Software', 'Install Tomcat, WildFly, PostgreSQL, MySQL, Docker, NGINX, Harbor or IIS.'],
                  ].map(([title, body]) => (
                    <div key={title} className="kf-card p-4">
                      <p className="text-sm font-semibold text-mocha-900">{title}</p>
                      <p className="mt-1 text-xs leading-6 text-platinum-600">{body}</p>
                    </div>
                  ))}
                </div>
                <DataTable
                  headers={['Goal', 'Roles', 'Buttons you will use', 'Result']}
                  rows={[
                    ['Provision a cluster', 'Control Plane, Worker', 'Check Connection → Discover → Start Kubernetes Setup', 'Validated Kubernetes cluster'],
                    ['Create a domain', 'DC, Worker', 'Check Connection → Discover → Start Kerberos Setup', 'Windows DC plus prepared Linux workers'],
                    ['Install or remove software', 'Host', 'Check Connection → Install on N host(s) → Uninstall', 'Installed or uninstalled software records'],
                  ]}
                />
                <div className="space-y-3">
                  <FlowStrip title="Kubernetes flow" subtitle="Linux nodes, read-only discovery, then verified cluster provisioning." steps={['Vault credential', 'Hosts + roles', 'Check Connection', 'Discover', 'Start Setup', 'Verify']} href="#kubernetes" />
                  <FlowStrip title="Kerberos flow" subtitle="One Windows DC and Linux workers, with creation-time domain details." steps={['Vault credentials', 'DC + Workers', 'Check Connection', 'Discover', 'Start Setup', 'Worker ready']} href="#kerberos" />
                  <FlowStrip title="Software flow" subtitle="Linux or Windows hosts, catalog-driven install, and supported uninstall." steps={['Vault credential', 'Hosts', 'Check Connection', 'Choose software', 'Install', 'Uninstall']} href="#software" />
                </div>
                <Note tone="info" title="Screenshots in this guide">
                  Every image here is an exact screenshot supplied for this project. They are copied without resizing, recolouring or regeneration, so the colours and layout match the real application.
                </Note>
                <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
                  {[
                    ['1', 'Vault first', 'Store a credential before adding hosts.'],
                    ['2', 'Project type', 'Pick Kubernetes, Kerberos or Software.'],
                    ['3', 'Check Connection', 'Save the only live snapshot for that project.'],
                    ['4', 'Discover or install', 'Inspect the hosts, or choose software and hosts.'],
                    ['5', 'Verify', 'Read the activity output and host state before moving on.'],
                  ].map(([num, title, body]) => (
                    <div key={num} className="kf-card p-4">
                      <span className="text-xs font-semibold text-lavender-700">{num}</span>
                      <p className="mt-1 text-sm font-semibold text-mocha-900">{title}</p>
                      <p className="mt-1 text-xs leading-6 text-platinum-600">{body}</p>
                    </div>
                  ))}
                </div>
              </Section>

              <Section id="before-you-begin" eyebrow="Getting ready" title="Before you begin">
                <p>Use this checklist for every new environment. It prevents most connection and permission failures before they happen.</p>
                <div className="grid gap-3 sm:grid-cols-2">
                  {[
                    'You can sign in to the KubeForge workspace.',
                    'You know which organization is active. Projects, credentials and records belong to that organization.',
                    'For a team workspace, you are a Tenant Admin or have accepted an invitation with the role you need.',
                    'Every target host has a reachable IP address or DNS name.',
                    'Linux hosts allow SSH on port 22, or your custom port, and the user can run sudo.',
                    'Windows hosts allow WinRM HTTPS on port 5986 and the account has local admin rights.',
                    'You have a Vault credential for each OS and account type you plan to use.',
                    'Firewall rules allow the workspace to reach the host ports.',
                    'For Kerberos, you know the domain FQDN, NetBIOS name, DSRM password and backend URL.',
                    'For software installs, you know the target ports so you can avoid conflicts.',
                  ].map((item) => (
                    <div key={item} className="flex gap-3 rounded-xl border border-platinum-200 bg-white p-4">
                      <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-mocha-600" />
                      <span className="text-sm leading-7 text-platinum-700">{item}</span>
                    </div>
                  ))}
                </div>
                <Note tone="info" title="Host limit">
                  A project supports up to <b>100 hosts</b>. If you need more machines, split them into separate projects by environment or workload.
                </Note>
              </Section>

              <Section id="concepts" eyebrow="Orientation" title="Core concepts">
                <p>These terms are used throughout the product and this guide. Understanding them makes every project screen easier to read.</p>
                <DataTable
                  headers={['Term', 'Meaning']}
                  rows={[
                    ['Organization (tenant)', 'The top-level workspace. It owns team membership, invitations, tenant AI overrides and an isolation boundary between customers.'],
                    ['Workspace', 'The active organization you are working in. Your projects and credentials are owned by your account inside that organization. Switch organizations from the Organization page.'],
                    ['Role', 'Your per-organization permission level: viewer, operator, approver, reviewer or admin.'],
                    ['Invitation', 'A single-use, seven-day link that adds a person to an organization with a chosen role.'],
                    ['Platform Owner', 'A deployment-level role for platform AI defaults and mandatory restrictions, separate from a Tenant Admin. The platform audit log and key rotation are also Platform Owner-only.'],
                    ['Project', 'One workflow container inside an organization: Kubernetes, Kerberos or Software.'],
                    ['Host / VM', 'A machine inside a project with a name, IP, OS, port, role and Vault credential reference.'],
                    ['Vault credential', 'An encrypted SSH or WinRM login. The browser only sees the reference name and username.'],
                    ['Connection snapshot', 'The last Check Connection result saved on the project.'],
                    ['Discovery', 'A read-only inspection used by Kubernetes and Kerberos before setup.'],
                    ['Setup', 'The action that changes machines: cluster provisioning, DC promotion or software installation.'],
                    ['AI repair', 'Evidence-based diagnosis with a safety gate: low and medium-risk fixes run; high-risk fixes show the command and wait for approval.'],
                    ['Activity log', 'Live command output shown in the project page while a workflow runs.'],
                  ]}
                />
                <Note tone="safe" title="Five rules of KubeForge">
                  Credentials live in Vault. Connection is a saved snapshot. Discover is read-only. Setup is explicit. High-risk and destructive fixes wait for you.
                </Note>
              </Section>

              <Section id="tour" eyebrow="Product tour" title="See the real interface">
                <p>Use the tabs to move through the actual screens you will work in. The same screens are linked from the sections later in this guide.</p>
                <ScreenshotTour />
              </Section>

              <Section id="workspace" eyebrow="Navigation" title="Find everything in the workspace">
                <ImagePanel real src="/docs/reference/workspace.png" alt="KubeForge dashboard with project totals and recent projects" caption="The dashboard uses the full browser width and shows project counts, readiness and quick actions." />
                <div className="kf-card overflow-hidden">
                  <table className="w-full text-left text-sm">
                    <thead className="bg-platinum-50 text-xs uppercase tracking-wide text-platinum-500">
                      <tr><th className="px-4 py-3 font-medium">Area</th><th className="px-4 py-3 font-medium">What it does</th></tr>
                    </thead>
                    <tbody className="divide-y divide-platinum-100">
                      {[
                        ['Sidebar', 'Switch between Overview, Organization, Team, New project, Vault and AI settings. Use the arrow at the top to collapse or expand it.'],
                        ['Help & docs button', 'Opens this full-screen guide in a new browser tab. The app sidebar and top bar are hidden on the docs page.'],
                        ['Project cards', 'Open a project to run Check Connection, Discover, setup and software installation from the step flow.'],
                        ['Vault page', 'List, add, edit and delete credentials. Credential secrets are never displayed after saving.'],
                        ['Organization and Team', 'See your organization, switch workspaces, invite teammates and manage their roles (Tenant Admin only).'],
                        ['AI settings', 'Read the effective AI configuration; operators can edit tenant overrides and platform owners can set global defaults.'],
                      ].map(([area, purpose]) => (
                        <tr key={area}>
                          <td className="px-4 py-3 font-medium text-mocha-900">{area}</td>
                          <td className="px-4 py-3 text-platinum-600">{purpose}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <Note tone="info" title="Documentation stays out of your way">
                  The <Code>Help &amp; docs</Code> button opens this guide in a new tab, so you can keep a project open while you follow the steps. There is no Documentation tab in the workspace sidebar; the account menu also has a Documentation item.
                </Note>
              </Section>

              <Section id="account" eyebrow="Getting started" title="Create an account and sign in">
                <p>
                  KubeForge has two ways to start. A <b>personal account</b> is the fastest route to a private workspace. A <b>company workspace</b> creates an organization, makes you its first Tenant Admin, and lets you invite the rest of your team. You can also sign in with Google when the deployment has it configured.
                </p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="kf-card p-5">
                    <p className="flex items-center gap-2 text-sm font-semibold text-mocha-900"><LogIn size={15} className="text-lavender-700" /> Personal account</p>
                    <p className="mt-2 text-sm leading-7 text-platinum-700">Use <Code>Create an account</Code> on the sign-in page. Your projects and Vault credentials stay private to your account. Choose this when you are evaluating KubeForge or working alone.</p>
                  </div>
                  <div className="kf-card p-5">
                    <p className="flex items-center gap-2 text-sm font-semibold text-mocha-900"><Building2 size={15} className="text-lavender-700" /> Company workspace</p>
                    <p className="mt-2 text-sm leading-7 text-platinum-700">Use <Code>Create a company workspace</Code>. You become the first <b>Tenant Admin</b> of a new organization — not a platform owner. Invite teammates from the Team page afterwards.</p>
                  </div>
                </div>
                <ol className="space-y-5">
                  <Step number="1" title="Register or sign in">Open the app and choose <Code>Create an account</Code>, <Code>Create a company workspace</Code>, or sign in with an existing email and password.</Step>
                  <Step number="2" title="Set a password">Passwords must be 8–128 characters. They are stored as scrypt hashes, never in plain text.</Step>
                  <Step number="3" title="Use Google if offered">When Google sign-in is enabled, the <Code>Sign in with Google</Code> button appears below the form. If your email already has a password account, KubeForge asks for that password once to link Google safely. When Google is not configured, the button appears disabled with a short explanation.</Step>
                  <Step number="4" title="Sign out when finished">Open the account menu in the top-right corner and choose <Code>Sign out</Code>. The Documentation item lives in the same menu.</Step>
                </ol>
                <DataTable
                  headers={['Situation', 'What happens']}
                  rows={[
                    ['Registration is closed', 'The deployment has disabled self-registration. Ask an administrator for an invitation.'],
                    ['Wrong password', 'The message is deliberately generic. After more than eight failed attempts for the same IP and email within ten minutes, sign-in is throttled.'],
                    ['Deactivated account', 'Sign-in is refused. A Tenant Admin can reactivate your membership from the Team page.'],
                    ['Role changed or deactivated', 'Outstanding sessions are revoked, so the next request asks you to sign in again.'],
                    ['Invitation link', 'Open the emailed link to join an organization. New users create a name and password; existing accounts link with their current password.'],
                  ]}
                />
                <Note tone="info" title="Sessions">
                  Sessions use an HttpOnly, SameSite=Strict cookie and last 12 hours by default. Every request re-checks the user and tenant membership in MongoDB, so deactivation and role changes take effect immediately rather than at the next login.
                </Note>
              </Section>

              <Section id="organization" eyebrow="Workspace" title="Organizations and switching">
                <p>
                  An organization — also called a <b>tenant</b> — is the top-level workspace. It defines its members and their roles, the tenant AI configuration, and an isolation boundary between customers. Within an organization, each person’s projects and Vault credentials remain owned by that person; membership does not make another member’s projects visible. Data from one organization is never visible from another.
                </p>
                <DataTable
                  headers={['Area', 'What it shows', 'Who can change it']}
                  rows={[
                    ['Organization details', 'Name, slug, status and your role. The member count appears for Tenant Admins.', 'Everyone can view.'],
                    ['Organization name', 'The display name used in invitations and the workspace.', 'Tenant Admin only.'],
                    ['Switch organization', 'Every organization where your membership is active, with your role and status.', 'Everyone can switch to any listed organization.'],
                    ['Team and invitations', 'Members, pending invitations and role controls.', 'Tenant Admin only.'],
                    ['AI settings', 'Effective AI configuration for this organization.', 'Readable by everyone; editable by operator, approver, reviewer or admin.'],
                  ]}
                />
                <ol className="space-y-5">
                  <Step number="1" title="Open Organization">Choose <Code>Organization</Code> in the sidebar. The page shows the active organization and your role; Tenant Admins also see the member count.</Step>
                  <Step number="2" title="Rename it if you are an admin">Tenant Admins see an <Code>Organization settings</Code> form. Change the name and select <Code>Save</Code>. The form changes the display name only; the slug and status are not editable here.</Step>
                  <Step number="3" title="Switch workspaces">If you belong to more than one organization, the <Code>Switch organization</Code> card lists them. Select <Code>Switch</Code>; the app reloads into the chosen organization.</Step>
                  <Step number="4" title="Confirm you are in the right place">Check the organization name and your role before creating a project or adding a credential.</Step>
                </ol>
                <Note tone="info" title="Personal accounts have no organization">
                  If you registered a personal account, the Organization and Team pages show that no organization was found. Create a company workspace to get an organization, or accept an invitation from an existing one. Your personal projects keep working in the meantime.
                </Note>
                <Note tone="safe" title="Organizations are isolated">
                  Projects carry the organization they were created in, and tenant AI overrides and audit events are tenant-scoped. Vault credentials are owned by the user who created them. You can reuse a host across several of your own projects; switching organizations changes which of your projects and tenant settings you see, and never moves data between tenants.
                </Note>
                <Disclosure title="What belongs to an organization?">
                  Team memberships and invitations, tenant AI overrides and tenant audit events belong to the organization. Projects (Kubernetes, Kerberos and Software) are created inside an organization and remain owned by the member who created them, together with their hosts, connection snapshots and install records. Vault credentials are owned per user. Platform-level settings and the platform audit log belong to the deployment, not to one organization.
                </Disclosure>
              </Section>

              <Section id="team" eyebrow="Access control" title="Team, invitations and roles">
                <p>
                  The <b>Team</b> page is where a Tenant Admin invites colleagues, assigns roles and deactivates access. Invitations are single-use, expire after seven days, and are stored only as a hash. If email delivery is not configured, KubeForge shows a secure link that the admin can copy and share through a trusted channel.
                </p>
                <ol className="space-y-5">
                  <Step number="1" title="Invite a teammate">Enter their email, choose a role and select <Code>Send invitation</Code>. The invite is created for the active organization only.</Step>
                  <Step number="2" title="Share the secure link if email is unavailable">If the email cannot be sent, copy the one-time link from the <Code>Secure invitation link</Code> panel. Only the hash is stored server-side; share the raw link only with the intended recipient.</Step>
                  <Step number="3" title="Track pending invitations">Pending invitations show the role and expiry date. <Code>Resend</Code> issues a new link and invalidates the old one. <Code>Revoke</Code> cancels the invitation.</Step>
                  <Step number="4" title="Accept the invitation">The recipient opens the link. A new user creates a name and password; an existing account links the membership with its current password. The invitation is consumed once.</Step>
                  <Step number="5" title="Manage members">Tenant Admins can change a member’s role, <Code>Deactivate</Code> access, or <Code>Reactivate</Code> a deactivated member. Deactivation and role changes revoke outstanding sessions immediately.</Step>
                </ol>
                <DataTable
                  headers={['Team action', 'Who can do it', 'Result']}
                  rows={[
                    ['Invite, resend or revoke', 'Tenant Admin', 'Creates or cancels a single-use invitation for this organization.'],
                    ['Change a member role', 'Tenant Admin', 'Applies immediately and revokes that member’s sessions.'],
                    ['Deactivate / reactivate', 'Tenant Admin', 'Blocks or restores access. Pending invitations for a deactivated member are revoked.'],
                    ['View the member list', 'Tenant Admin', 'Shows name, email, role, status and join date for this organization.'],
                    ['Manage platform settings', 'Platform Owner', 'Platform-wide AI defaults and mandatory restrictions in this UI. The platform audit log and key rotation are also Platform Owner-only.'],
                  ]}
                />
                <p className="font-semibold text-mocha-900">Roles and permissions</p>
                <DataTable
                  headers={['Capability', 'Viewer', 'Operator', 'Approver', 'Reviewer', 'Admin']}
                  rows={[
                    ['View projects, hosts, status and AI settings', 'Yes', 'Yes', 'Yes', 'Yes', 'Yes'],
                    ['Create, edit or delete projects, hosts and credentials', '—', 'Yes', 'Yes', 'Yes', 'Yes'],
                    ['Check Connection, Discover, install, uninstall and run setup', '—', 'Yes', 'Yes', 'Yes', 'Yes'],
                    ['Reveal generated install passwords', '—', 'Yes', 'Yes', 'Yes', 'Yes'],
                    ['Approve high-risk fixes', '—', 'Yes', 'Yes', 'Yes', 'Yes'],
                    ['Edit tenant AI overrides', '—', 'Yes', 'Yes', 'Yes', 'Yes'],
                    ['Manage team, invitations and organization name', '—', '—', '—', '—', 'Yes'],
                    ['Platform defaults, mandatory restrictions and platform-only endpoints', '—', '—', '—', '—', 'Platform Owner'],
                  ]}
                />
                <Note tone="warn" title="Role hierarchy and protected accounts">
                  An <b>Admin</b> can do everything in the organization. An <b>Approver</b> includes Operator capabilities, and a <b>Reviewer</b> includes Approver capabilities and is intended for learned-knowledge review; the deployment must configure which reviewers are allowed. A <b>Viewer</b> is read-only. KubeForge refuses to demote or deactivate the last active Tenant Admin, and a Platform Owner membership cannot be changed from tenant administration.
                </Note>
                <Disclosure title="Why an invitation email may not arrive">
                  If SMTP is not configured, the invitation is still created and the Team page shows a secure link. Share that link through a channel you trust. Resending rotates the token; the previous link stops working immediately. If email is configured but delivery fails, the message shows the provider reason and the link remains available.
                </Disclosure>
              </Section>

              <Section id="quick-start" eyebrow="Getting started" title="Your first project in eight steps">
                <ol className="space-y-5">
                  <Step number="1" title="Create your account">Choose a personal account or a company workspace, then sign in. A company workspace makes you its first Tenant Admin so you can invite teammates from <Link to="/team" className="font-medium text-mocha-700 underline decoration-lavender-400 underline-offset-2">Team</Link>. Your projects are created inside the active organization and stay owned by your account.</Step>
                  <Step number="2" title="Add a Vault credential">
                    Open <Link to={vault} className="font-medium text-mocha-700 underline decoration-lavender-400 underline-offset-2">Vault</Link> and select <Code>Add credential</Code>. Use a reference name such as <Code>prod-ssh-key</Code>, the SSH username (<Code>ubuntu</Code>), and either a password or a private key. For Windows, choose <Code>Windows / WinRM</Code> and add an optional domain.
                  </Step>
                  <Step number="3" title="Create a project">
                    Choose Kubernetes, Kerberos or Software. Give it a clear name such as <Code>production-k8s</Code> or <Code>prod-web-tier</Code>, then add hosts with name, IP, operating system, port and the Vault credential you just created.
                  </Step>
                  <Step number="4" title="Check Connection">
                    Open the project and run <Code>Check Connection</Code>. This is the only action that opens SSH or WinRM sessions just to show host data. The result is saved to the project, so opening the page later does not contact your machines.
                  </Step>
                  <Step number="5" title="Run Check Connection from the right place">
                    Kubernetes uses its step button. Software and Kerberos check ticked hosts, or all hosts when none are ticked. Any host row’s three-dot menu can check one host.
                  </Step>
                  <Step number="6" title="Discover or choose software">
                    Kubernetes and Kerberos require a successful Discover before setup is enabled. Software skips discovery: tick hosts, open the Software step and choose a product.
                  </Step>
                  <Step number="7" title="Start the action and watch the output">
                    Select Start Kubernetes Setup, Start Kerberos Setup or Install on N host(s). Kubernetes shows an inline Activity Log, Software shows connection and install panels, and Kerberos shows the step status in the project workflow.
                  </Step>
                  <Step number="8" title="Verify and approve if needed">
                    Check the host rows and activity output. If KubeForge AI classifies a fix as risky, review the plan and select Apply & Continue Setup or Apply fix & re-run.
                  </Step>
                </ol>
                <ScreenshotGrid
                  items={[
                    ['vault.png', 'Vault credential list', 'Create the credential before you add hosts.'],
                    ['vault-add-credential.png', 'Add credential dialog', 'Add the SSH or WinRM credential that hosts will reference.'],
                    ['project-types.png', 'Project type chooser', 'Choose Kubernetes, Kerberos or Software.'],
                    ['choose-project-type.png', 'Project chooser after Vault setup', 'The same chooser appears when you start another project.'],
                    ['new-project.png', 'New project form', 'The project form includes the AI model drop-down.'],
                    ['kubernetes-hosts.png', 'Kubernetes hosts', 'Add roles, OS, ports and credential references.'],
                    ['project-kubernetes.png', 'Kubernetes project workspace', 'Use the full-width step flow to check, discover and set up.'],
                    ['project-software.png', 'Software project workspace', 'Tick hosts, choose a product and install.'],
                    ['project-kerberos.png', 'Kerberos project workspace', 'Use DC and Worker roles with the three-step flow.'],
                  ]}
                />
                <Note tone="info" title="Saved connection states">
                  A reachable host with no installs shows <Code>Connected · nothing installed</Code>. If the machine is reachable but install records cannot be read, it shows <Code>Connected · install data unavailable</Code>.
                </Note>
              </Section>

              <Section id="kubernetes" eyebrow="Project type 1" title="Kubernetes projects">
                <ImagePanel real src="/docs/reference/project-kubernetes.png" alt="Kubernetes project with roles and workflow steps" caption="A Kubernetes project shows node roles, version details and the Discover / Setup step flow." />
                <div className="grid gap-4 lg:grid-cols-2">
                  <ImagePanel real src={SHOT('new-project.png')} alt="Kubernetes project information form" caption="Version, network settings and the AI Model drop-down are set before hosts are added." />
                  <ImagePanel real src={SHOT('kubernetes-hosts.png')} alt="Kubernetes host table with roles" caption="Each host stores its Vault credential, role, OS and SSH or WinRM port." />
                </div>
                <p>
                  Choose <Code>Kubernetes</Code> on the New Project page. The form asks for a project name, description, environment, tags, Kubernetes version, provisioning method, CNI, pod CIDR and service CIDR. The backend validates that the CIDRs are different and that at least one host has the <Code>Control Plane</Code> role.
                </p>
                <div className="kf-card overflow-hidden">
                  <table className="w-full text-left text-sm">
                    <thead className="bg-platinum-50 text-xs uppercase tracking-wide text-platinum-500">
                      <tr><th className="px-4 py-3 font-medium">Setting</th><th className="px-4 py-3 font-medium">Example</th><th className="px-4 py-3 font-medium">Why it matters</th></tr>
                    </thead>
                    <tbody className="divide-y divide-platinum-100">
                      {[
                        ['Kubernetes version', 'v1.34.1', 'Target version for the cluster packages.'],
                        ['Provisioning method', 'RKE2', 'Choose RKE2, kubeadm or Kubespray.'],
                        ['CNI', 'Calico', 'Pod network plugin: Calico, Cilium, Flannel, Weave or Canal.'],
                        ['Pod CIDR', '10.244.0.0/16', 'Address range for pods.'],
                        ['Service CIDR', '10.96.0.0/12', 'Address range for Kubernetes services.'],
                      ].map(([setting, example, why]) => (
                        <tr key={setting}>
                          <td className="px-4 py-3 font-medium text-mocha-900">{setting}</td>
                          <td className="px-4 py-3"><Code>{example}</Code></td>
                          <td className="px-4 py-3 text-platinum-600">{why}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <ol className="space-y-5">
                  <Step number="1" title="Assign roles">Mark one or more Linux hosts as <Code>Control Plane</Code> and the rest as <Code>Worker</Code>. KubeForge refuses a project with no control plane.</Step>
                  <Step number="2" title="Check Connection">Save a project-scoped snapshot of reachable hosts. Opening the project later reads the snapshot, not the machines.</Step>
                  <Step number="3" title="Discover">Collect OS, architecture, installed packages, ports and prerequisites from each host. Discovery is required before setup is enabled.</Step>
                  <Step number="4" title="Start Kubernetes Setup">Provision the cluster using the chosen method. Commands stream into the project page and each result is verified.</Step>
                  <Step number="5" title="Repair, verify or roll back">Low and medium-risk failures are repaired automatically. High-risk and destructive fixes pause for approval. Rollback uninstalls the provisioned cluster and reverses remediation entries that recorded a rollback command.</Step>
                </ol>
                <Note tone="safe" title="Kubernetes projects do not show software install lists">
                  Install state differs by project type. A host shared with a software project will not show that project’s Tomcat, PostgreSQL or NGINX installs inside the Kubernetes project.
                </Note>
                <Disclosure title="What Discover checks">
                  Discovery is read-only SSH inspection. It checks OS and kernel, CPU, RAM and swap, disk, kernel modules and sysctls, container runtime, DNS, Kubernetes leftovers and NTP. It never changes firewall rules. A Control Plane needs at least 2 vCPU and 2 GB RAM; other nodes need at least 1 vCPU and 2 GB RAM. Swap must be disabled, br_netfilter and overlay loaded, bridge iptables and IP forwarding enabled, DNS working and NTP synchronised.
                </Disclosure>
                <Disclosure title="What final validation checks">
                  After provisioning, KubeForge verifies that the control plane is reachable, nodes are Ready, CoreDNS is healthy, all pods are healthy and service networking works. Each check is reported with a pass or fail detail in the project page.
                </Disclosure>
                <Disclosure title="Provisioning method and CNI matrix">
                  All 15 method/CNI combinations are validated before a run and logged as the first line of provisioning. KubeForge never silently swaps a plugin.
                  <DataTable
                    headers={['Method', 'Calico', 'Cilium', 'Flannel', 'Weave', 'Canal']}
                    rows={[
                      ['RKE2', 'Built-in', 'Built-in', 'cni: none + manifest', 'cni: none + community manifest', 'Built-in'],
                      ['kubeadm', 'Tigera operator', 'Cilium CLI', 'Manifest', 'Community manifest (legacy)', 'Tigera operator, VXLAN'],
                      ['Kubespray', 'Built-in', 'Built-in', 'Built-in', 'No plugin + community manifest', 'Built-in'],
                    ]}
                  />
                  kubeadm generates the join command with <Code>kubeadm token create --print-join-command</Code> and writes kubeconfig for the SSH user as well as root. Kubespray generates inventory and <Code>group_vars/k8s_cluster/k8s-cluster.yml</Code>, then runs <Code>-b -v</Code>. Final checks verify the CNI pods in the correct namespace for each plugin.
                </Disclosure>
              </Section>

              <Section id="kerberos" eyebrow="Project type 2" title="Kerberos projects">
                <ImagePanel real src="/docs/reference/project-kerberos.png" alt="Kerberos project with a Windows domain controller and Linux workers" caption="Kerberos projects use a Windows DC and Linux workers with explicit roles." />
                <ImagePanel real src={SHOT('kerberos-setup.png')} alt="Kerberos setup fields on the new project form" caption="Domain FQDN, NetBIOS name, DSRM password and backend URL are captured once at project creation." />
                <p>
                  A Kerberos project prepares an Active Directory–style domain controller and gets Linux machines ready as workers. The shipped worker script performs prechecks and reports readiness before the backend-driven join, so it is not a general software installer. Roles are strict: the domain controller must be a Windows host, and workers must be Linux hosts. The project page uses the full width and shows the same Check Connection, Discover and Start Setup buttons as Kubernetes.
                </p>
                <div className="kf-card p-5">
                  <p className="text-sm font-semibold text-mocha-900">Creation-time fields</p>
                  <ul className="mt-3 space-y-2">
                    {[
                      ['Domain FQDN', 'corp.example.com — the full DNS name of the new domain.'],
                      ['NetBIOS name', 'CORP — short name, at most 15 characters.'],
                      ['DSRM password', 'The Directory Services Restore Mode password; encrypted with the project id and never returned to the browser.'],
                      ['Backend URL', 'https://<your-tunnel>.inc1.devtunnels.ms — a public address the DC can reach for configuration callbacks.'],
                    ].map(([label, body]) => (
                      <li key={label} className="flex gap-2"><CheckCircle2 size={15} className="mt-1 shrink-0 text-mocha-600" /><span><b className="text-platinum-800">{label}:</b> {body}</span></li>
                    ))}
                  </ul>
                </div>
                <ol className="space-y-5">
                  <Step number="1" title="Add exactly one Windows DC">Choose <Code>DC</Code> and <Code>Windows / WinRM</Code>. Kerberos setup requires exactly one DC and at least one Worker, all successfully discovered. Store the domain in the Vault credential’s domain field, not in the username.</Step>
                  <Step number="2" title="Add Linux workers">Choose <Code>Worker</Code> and <Code>Linux / SSH</Code>. Each worker needs sudo access so KubeForge can read state and run the readiness precheck.</Step>
                  <Step number="3" title="Check Connection">Validate WinRM and SSH reachability and save the result to this project only.</Step>
                  <Step number="4" title="Discover">Run the OS-aware, read-only inspection. Start Kerberos Setup stays disabled until every DC and Worker host is inspected successfully.</Step>
                  <Step number="5" title="Start Kerberos Setup">Promote the Windows machine to a domain controller, then publish the encrypted configuration package from the backend URL.</Step>
                  <Step number="6" title="Worker ready">The domain controller copies the encrypted config to each Linux worker. The worker script checks disk, tools and paths, then reports <Code>READY_FOR_BACKEND_EXECUTION</Code>. The backend polls worker readiness for up to five minutes before continuing.</Step>
                </ol>
                <Note tone="warn" title="Kerberos setup fields are creation-time only">
                  The domain FQDN, NetBIOS name, DSRM password and backend URL are reused by Start Kerberos Setup. The visible Edit project dialog changes only name, description and AI assistant. Kerberos projects also reserve the software catalog for the worker flow; use a Software project for Tomcat, PostgreSQL and NGINX.
                </Note>
              </Section>

              <Section id="software" eyebrow="Project type 3" title="Software projects">
                <ImagePanel real src="/docs/reference/project-software.png" alt="Software project with hosts ready for installation" caption="Software projects host the catalog-driven installation workflow." />
                <ImagePanel real src={SHOT('software-project-form.png')} alt="Software project creation form" caption="Hosts are added first with a Vault credential, OS and port; the installer is chosen after the project is created." />
                <p>
                  A Software project groups hosts that receive one or more installers. Hosts are plain <Code>Host</Code> roles — there are no control-plane or domain-controller roles here. You can add Linux and Windows machines to the same project and choose a script that matches each OS.
                </p>
                <ol className="space-y-5">
                  <Step number="1" title="Create the project and hosts">Use names such as <Code>web-01</Code> and IPs such as <Code>10.0.2.11</Code>. Select a Vault credential for every host.</Step>
                  <Step number="2" title="Check Connection">Confirm reachability. On Linux, sudo is needed to read KubeForge install state; on Windows, local admin rights are needed for WinRM reads.</Step>
                  <Step number="3" title="Open the Software step">Tick the target hosts, then choose one of the catalog products. Forms use realistic placeholders such as <Code>10.1.34</Code>, <Code>appdb</Code> and <Code>/var/www/site1</Code>.</Step>
                  <Step number="4" title="Install on N host(s)">One action validates the values, encrypts secrets into the configuration, prepares each host and runs the installer. Progress streams into the project page.</Step>
                  <Step number="5" title="Check the result">The final state is written to that host inside this project. Open the host drawer’s Overview or Terminal tab to see ports, accounts and the KubeForge AI solution when a repair was needed.</Step>
                  <Step number="6" title="Uninstall when available">Uninstall is shown only when the exact software has a completed installation record and a matching uninstaller exists for that OS. A failed uninstall keeps the card so you can use <Code>Retry uninstall</Code>.</Step>
                </ol>
                <Note tone="warn" title="One operating system per install batch">
                  If your selection mixes Linux and Windows hosts, KubeForge warns you and hides the catalog. Use the All Linux or All Windows filters, then install each group separately.
                </Note>
                <CodeBlock label="Software form examples" code={"Tomcat    10.1.34 · Java 17 · port 8081\nPostgreSQL appdb / appuser · port 5433\nNGINX      site1 · port 8085 · /var/www/site1\nHarbor     registry.example.com · /data/harbor"} />
                <Disclosure title="Catalog availability and prerequisites">
                  Tomcat, PostgreSQL, NGINX and Docker support Linux and Windows. WildFly, MySQL and Harbor are Linux-only; IIS is Windows-only. Harbor needs 2 CPU, 4 GB RAM and 40 GB free disk. Installs use the elevated rights of the selected Vault credential. When a chosen port is already in use, KubeForge presents the decision to you instead of acting automatically. Manual-review diagnoses are handled by fixed backend playbooks, and changes outside the host are confirmed then re-verified. The browser never asks you to copy or run a shell command. The Kerberos worker entry is special and only appears in Kerberos projects.
                </Disclosure>
              </Section>

              <Section id="uninstall" eyebrow="Software lifecycle" title="Uninstall installed software">
                <p>Every completed install can be removed from the host when KubeForge has a matching uninstaller for that software and operating system. Uninstall runs the recorded script over SSH or WinRM and updates the install state to <Code>uninstalled</Code>. If the script fails, the software is still treated as installed and the action becomes <Code>Retry uninstall</Code>. A successful uninstall removes only that software’s scripts, config, history and runner state — never the shared KubeForge root or another install.</p>
                <ol className="space-y-5">
                  <Step number="1" title="Open the Software project">Only Software projects show the install catalog and install records. Open the project that installed the software.</Step>
                  <Step number="2" title="Open the host drawer">Click the host row. Use the <Code>Overview</Code> tab to see install cards, or <Code>Terminal</Code> to see the active install and its output.</Step>
                  <Step number="3" title="Find the install card">Each card shows the software, version, instances, status and completed time. Expand <Code>Details</Code> if you need the stored path, script audit, history or configuration.</Step>
                  <Step number="4" title="Select Uninstall">The <Code>Uninstall</Code> action appears only for a completed install with a matching uninstaller. After a failed attempt the button reads <Code>Retry uninstall</Code>. Confirm the action when prompted.</Step>
                  <Step number="5" title="Watch the result">The Terminal tab streams uninstall output in the LogViewer. When it finishes, the card shows <Code>uninstalled</Code> and its port pills no longer report a listening service.</Step>
                  <Step number="6" title="Verify on the host">Check the service or process on the machine if your change window requires independent confirmation.</Step>
                </ol>
                <DataTable
                  headers={['Action', 'When available', 'What it does']}
                  rows={[
                    ['Uninstall / Retry uninstall', 'Completed install with a matching uninstaller for that OS, including a failed uninstall that left the software installed.', 'Runs the recorded uninstaller, then removes only that software’s KubeForge files after success.'],
                    ['Uninstall and delete data', 'Inside Details on an eligible install card.', 'Runs the uninstaller and removes the software’s stored data directory. This is irreversible.'],
                    ['Remove host from project', 'Any host row menu.', 'Removes the host record from KubeForge only. Nothing is uninstalled on the machine.'],
                    ['Delete project', 'Project actions menu.', 'Deletes saved KubeForge results only. Nothing is uninstalled on any host.'],
                  ]}
                />
                <ImagePanel real src={SHOT('project-software.png')} alt="Software project with installed hosts" caption="Open a host row to find its install cards, then use Uninstall from the card or Details." />
                <Note tone="warn" title="Uninstall is deliberately restricted">
                  KubeForge does not guess how to remove software. If an install is still running, awaiting approval, prepared or failed, or if no uninstaller exists for that OS, the action is hidden. You can still remove the host or project from KubeForge, but that never changes the machine.
                </Note>
                <Disclosure title="Why is Uninstall missing?">
                  Check four things: the install must be completed, the exact software must have an uninstaller for that operating system, the install must not be marked non-uninstallable, and you must be looking at the Software project that owns the record. Kerberos worker installs are reserved for the Kerberos flow and do not show the general software catalog.
                </Disclosure>
              </Section>

              <Section id="ai-healing" eyebrow="AI repair" title="How KubeForge AI heals a VM">
                <p>
                  The diagnosis engine is <Code>KubeForge AI</Code>. It is the single model wired into the backend today; the project creation form and API both normalise the choice to this name. It is not a general-purpose chatbot and it does not run inside your VM. No healing agent is installed on your hosts — KubeForge connects over SSH or WinRM only when a workflow needs to act.
                </p>
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="kf-card p-5">
                    <p className="text-sm font-semibold text-mocha-900">What it can repair</p>
                    <p className="mt-2 text-sm leading-7 text-platinum-700">Failed prerequisites: missing packages, stopped services, wrong file permissions, port conflicts, missing directories, clock drift and configuration drift detected by verification checks. Fixes are scripted commands run by the workflow with the host credential you supplied.</p>
                  </div>
                  <div className="kf-card p-5">
                    <p className="text-sm font-semibold text-mocha-900">What it cannot do</p>
                    <p className="mt-2 text-sm leading-7 text-platinum-700">It cannot invent credentials, reach hosts you did not add, bypass the approval gate for risky changes, or silently change machines outside the current project. It does not browse the internet or install a permanent agent.</p>
                  </div>
                </div>
                <Note tone="safe" title="When a fix runs automatically">
                  An auto-fix must have an executable command, a known matched pattern, confidence of at least 0.62 and low or medium risk. High-risk fixes show the exact command and wait for approval. <Code>delete_data</Code>, <Code>wipe_etcd</Code>, <Code>reboot_host</Code>, destructive command patterns, <Code>destructive: true</Code>, unsafe dynamic commands and credential-like material always wait for approval; the optional <Code>Fully automatic</Code> project setting only bypasses non-destructive high-risk prompts. Fixes without an executable command become manual actions.
                </Note>
                <ol className="space-y-5">
                  <Step number="1" title="A step fails">Setup, discovery or install reports a failed verification on a host.</Step>
                  <Step number="2" title="Evidence is collected">KubeForge collects fresh command output from that VM — service state, package state, ports, permissions and relevant log lines — and sends the evidence to the diagnosis engine.</Step>
                  <Step number="3" title="The fix is classified">Low and medium-risk fixes are applied automatically with the command shown in the log. High-risk fixes show the exact command and wait for your approval.</Step>
                  <Step number="4" title="The fix is applied over SSH / WinRM">The workflow runs the command with the Vault credential. Successful fixes that provide a rollback command are recorded internally so Rollback can reverse them.</Step>
                  <Step number="5" title="Verification runs again">KubeForge reruns the checks that failed. If they pass, the workflow continues; if they fail again, a clearer manual-action message is shown.</Step>
                  <Step number="6" title="Approval or rollback stays available">Use <Code>Apply &amp; Continue Setup</Code> or <Code>Apply fix &amp; re-run</Code> to apply a high-risk fix after reviewing its command. Rollback uninstalls a provisioned cluster and reverses recorded remediation commands where an inverse exists.</Step>
                </ol>
                <ImagePanel real src={SHOT('project-kubernetes.png')} alt="Kubernetes project page with inline Activity Log" caption="Live command output is shown in the project page. KubeForge AI runs over SSH or WinRM during a workflow; it leaves no agent on the VM." />
                <Note tone="warn" title="No separate activity tab">
                  There is no Activity tab or audit terminal. The Kubernetes project page does show an inline Activity Log with live command output. The internal execution record is used by Rollback, not as a separate user activity stream.
                </Note>
              </Section>

              <Section id="ai-harness" eyebrow="AI internals" title="Local engine and repair harness">
                <p>
                  KubeForge AI runs entirely in your deployment. It uses strict knowledge-base retrieval, verified local cases and real outcome statistics. Bounded high-level reasoning compares the top hypotheses, records evidence gaps and plan checks, and requests one extra read-only probe when the leading patterns are too close to call. It is advisory only: it cannot write, select or authorise a command, and a confidence drop can only keep or raise the safety level. An optional Ollama-compatible planner (<Code>qwen2.5:3b-instruct</Code> by default) recombines steps that retrieval already returned. When <Code>DYNAMIC_APPLY_ENABLED=true</Code> it may also write an evidence-adaptive command from the live port, PID, service or path; every command is validated and re-checked by the safety gate before it runs. If Ollama is unavailable, slow or returns an unsafe plan, the deterministic result is used instead.
                </p>
                <DataTable
                  headers={['Stage', 'What happens']}
                  rows={[
                    ['Normalise', 'The failure text, OS and command are converted to a canonical problem shape.'],
                    ['Investigate', 'OS-specific signatures select probes. With DYNAMIC_INVESTIGATION_ENABLED, the local model may propose extra read-only probes; unsafe ones are discarded. Probe collection or refined retrieval failure keeps the initial diagnosis.'],
                    ['Collect evidence', 'Fresh read-only commands run over the same SSH or WinRM channel; evidence is bounded and redacted.'],
                    ['Retrieve', '227 loaded knowledge entries, verified cases and outcome history are ranked for this exact context.'],
                    ['Reason', 'Advisory layer compares retrieved hypotheses, exposes gaps and checks, and recommends one extra probe for close matches. It never generates a command.'],
                    ['Plan dynamically', 'The local SLM may write the exact command. Only single reversible commands can auto-apply; unknown or destructive ones wait for approval.'],
                    ['Safety gate', 'A known match, confidence ≥ 0.62 and an executable command are required before anything runs.'],
                    ['Apply and verify', 'Commands run with the Vault credential; the failed check is re-run before success is recorded.'],
                    ['Feedback', 'Only verified outcomes update future ranking. Up to 3 attempts; an identical repeated failure stops early. A command counts only when it exits 0; success flags cannot override a nonzero exit code.'],
                  ]}
                />
                <Note tone="safe" title="Safety gate in plain language">
                  Low and medium-risk fixes apply automatically and the exact command is shown first. High-risk fixes show the exact command and wait for <Code>Apply fix &amp; re-run</Code> or <Code>Apply &amp; Continue Setup</Code>. The optional project setting <Code>Fully automatic</Code> can auto-apply non-destructive high-risk fixes; <Code>delete_data</Code>, <Code>wipe_etcd</Code>, <Code>reboot_host</Code>, destructive command patterns, <Code>destructive: true</Code>, unsafe dynamic commands and credential-like material always require approval. Manual-only notes are resolved by fixed backend playbooks, not by trusting an AI-written command; destructive ones wait for one explicit approval, and the combined final plan is rechecked. External-only changes show a no-command confirmation card that re-runs verification.
                </Note>
                <CodeBlock label="AI service endpoints" code={"GET  /health     loaded entries, local model and case status\nGET  /stats      real outcome track record\nGET  /knowledge  machine-readable known patterns\nGET  /cases      bounded verified cases\nPOST /diagnose   evidence-based diagnosis\nPOST /probe      validated read-only probe proposals\nPOST /feedback   verified outcome for a matched entry\nPOST /cases      promote a verified fix (signature + context + commands)"} />
                <Disclosure title="What the AI never receives">
                  Verified cases contain a signature, bounded context and commands only. No stdout, credentials, secrets or full command output is sent to the AI service. Credential-like material in verified commands is filtered, commands are bounded, and up to four successful commands are retained. The AI cannot install an agent, browse the internet, reach hosts outside the project, or change its own source code.
                </Disclosure>
                <ImagePanel real src={SHOT('project-kubernetes.png')} alt="Kubernetes project with inline AI repair output" caption="The diagnosis, matched pattern, confidence, applied commands and retry result are visible in the project and host drawer, not only in MongoDB." />
              </Section>

              <Section id="ai-settings" eyebrow="AI configuration" title="Control AI settings per tenant and platform">
                <p>
                  The <Code>AI settings</Code> page shows the <b>effective</b> AI configuration for the organization you are currently in, plus the source of every value. Operators and above can override settings for their own organization. A Platform Owner can also set global defaults and mandatory restrictions that no organization can override.
                </p>
                <DataTable
                  headers={['Tab', 'Who sees it', 'What it controls']}
                  rows={[
                    ['This tenant', 'Everyone can read. Operator, approver, reviewer or admin can edit.', 'Overrides that apply only to the active organization.'],
                    ['Platform defaults', 'Platform Owner only.', 'Defaults inherited by every organization that has no override.'],
                    ['Mandatory restrictions', 'Platform Owner only, inside the Platform tab.', 'Hard limits applied last. No organization can override them.'],
                  ]}
                />
                <ol className="space-y-5">
                  <Step number="1" title="Open AI settings">Choose <Code>AI settings</Code> in the sidebar. The header shows the tenant id and the current configuration version.</Step>
                  <Step number="2" title="Read the effective value and source">Each row shows the effective value and a badge: <Code>mandatory</Code>, <Code>tenant override</Code>, <Code>platform default</Code>, <Code>env default</Code> or <Code>built-in default</Code>.</Step>
                  <Step number="3" title="Change tenant behaviour">In <Code>This tenant</Code>, leave a field on <Code>Inherit</Code> to follow the platform, or choose <Code>On</Code> / <Code>Off</Code> to override it. An explicit <Code>Off</Code> or <Code>0</Code> is respected. Select <Code>Save tenant overrides</Code>.</Step>
                  <Step number="4" title="Reset when unsure">Select <Code>Reset to inherited</Code> to remove every tenant override and fall back to platform, env or built-in values.</Step>
                  <Step number="5" title="Set platform policy as a Platform Owner">Open <Code>Platform defaults</Code> to change global defaults, or <Code>Mandatory restrictions</Code> to force a value on or off for every organization. Save with <Code>Save platform settings</Code>.</Step>
                </ol>
                <DataTable
                  headers={['Control', 'What it changes']}
                  rows={[
                    ['AI assistant enabled', 'Preference used by extra-probe gating. It is not yet a complete kill-switch for every diagnosis call.'],
                    ['Dynamic investigation', 'Permits model-written read-only probes. Safe built-in probes can still run when this is off.'],
                    ['Dynamic apply', 'Allows reversible allow-listed fixes written by the local model. The safety gate and approval rules still apply.'],
                    ['Dynamic knowledge base', 'Approval-gated learned fixes from verified outcomes.'],
                    ['High-level reasoning', 'Ranks competing hypotheses and can request one extra read-only probe.'],
                    ['Model review', 'Lets the model pick another retrieved hypothesis or lower confidence. It can never write a command or raise confidence.'],
                    ['Local model', 'The Ollama-compatible model name. Only the name is configurable here — never a URL or secret.'],
                    ['Local embeddings', 'Semantic reranking of retrieved knowledge.'],
                    ['Verified cases', 'Sanitised local case learning from confirmed outcomes.'],
                    ['Allow dynamic probes', 'Permits model-suggested read-only probes; the read-only allow-list still applies.'],
                    ['Model review may only lower confidence', 'Safety invariant. Keep this on so model review cannot elevate a risky fix.'],
                    ['Max verified cases / max dynamic KB entries', 'Caps the per-tenant learning stores.'],
                  ]}
                />
                <Note tone="safe" title="Precedence is always the same">
                  Mandatory restriction → tenant override → platform default → <Code>.env</Code> → built-in default. A mandatory restriction is applied last and cannot be overridden by a tenant. The page always shows the winning source beside the effective value.
                </Note>
                <Note tone="info" title="Secrets are never editable here">
                  Infrastructure secrets such as <Code>JWT_SECRET</Code>, vault keys, <Code>AI_ADMIN_TOKEN</Code> and service URLs stay in <Code>.env</Code> or the hosting provider. The page lists non-secret environment keys read-only and cannot send secrets to the AI service.
                </Note>
                <Disclosure title="Who can change what">
                  A Viewer sees the page read-only. Operator, Approver, Reviewer and Admin can edit tenant overrides. Only a Platform Owner can edit platform defaults and mandatory restrictions. Platform-level audit events and key rotation are also Platform Owner only.
                </Disclosure>
                <Disclosure title="When a change takes effect">
                  Saved tenant overrides apply immediately to every member of that organization. Saved platform defaults apply immediately to organizations without an override. Mandatory restrictions apply immediately to everyone, including organizations that already have an override.
                </Disclosure>
              </Section>

              <Section id="status" eyebrow="Reference" title="Status meanings">
                <p>Project and host statuses tell you what happened and what you can do next. Use this table when a button is disabled or a workflow pauses.</p>
                <DataTable
                  headers={['Status', 'Meaning', 'Next action']}
                  rows={[
                    ['Draft', 'The project exists but no successful workflow state is saved.', 'Run Check Connection.'],
                    ['Connected', 'At least one connection result is saved.', 'Run Discover or install.'],
                    ['Discovered', 'Kubernetes or Kerberos inspection completed.', 'Start the relevant setup.'],
                    ['Setting Up', 'A workflow is running.', 'Watch the activity panel.'],
                    ['Awaiting Approval', 'A risky fix is waiting for review.', 'Read the plan, then approve.'],
                    ['Awaiting Reboot', 'Kerberos DC promotion requires a reboot.', 'Wait for the DC, then rerun Start Kerberos Setup.'],
                    ['Ready', 'The workflow completed and verified.', 'Review hosts, ports and install records.'],
                    ['Failed', 'A step failed.', 'Read the log, fix the cause and rerun the step.'],
                  ]}
                />
                <Note tone="info" title="Disabled buttons are deliberate">
                  Discover is disabled until the required hosts are Connected. Start Setup stays disabled until discovery succeeds. These gates stop a workflow from changing machines you have not verified.
                </Note>
              </Section>

              <Section id="operations" eyebrow="Everyday use" title="Menus and everyday operations">
                <div className="grid gap-4 lg:grid-cols-2">
                  <div className="kf-card p-5">
                    <p className="text-sm font-semibold text-mocha-900">Project actions menu</p>
                    <ul className="mt-3 space-y-2">
                      {[
                        'Edit project — change the name, description or AI assistant.',
                        'Delete project — remove this project and its saved results.',
                      ].map((item) => (
                        <li key={item} className="flex gap-2"><CheckCircle2 size={15} className="mt-1 shrink-0 text-mocha-600" /> {item}</li>
                      ))}
                    </ul>
                    <p className="mt-3 text-xs leading-6 text-platinum-600">Check Connection is a page step button, not a menu item. Its scope depends on the project type and host selection.</p>
                  </div>
                  <div className="kf-card p-5">
                    <p className="text-sm font-semibold text-mocha-900">Host three-dot menu</p>
                    <ul className="mt-3 space-y-2">
                      {[
                        'Software and Kerberos: check connection for one host.',
                        'Update host name, IP, credential, role, OS or port.',
                        'Delete the host from this project.',
                      ].map((item) => (
                        <li key={item} className="flex gap-2"><CheckCircle2 size={15} className="mt-1 shrink-0 text-mocha-600" /> {item}</li>
                      ))}
                    </ul>
                  </div>
                </div>
                <DataTable
                  headers={['Task', 'How']}
                  rows={[
                    ['Rotate a credential', 'Add or edit the Vault credential. Leave the secret blank to keep it, or enter a new secret to rotate it. Then re-check affected hosts.'],
                    ['Invite a teammate', 'Open Team as a Tenant Admin, enter the email and role, and select Send invitation. Copy the secure link if email is unavailable.'],
                    ['Change a member role', 'Open Team and choose a new role from the member’s role menu. The change applies immediately and revokes that member’s sessions.'],
                    ['Switch organization', 'Open Organization and use Switch on another membership. The app reloads into that workspace.'],
                    ['Change AI behaviour', 'Open AI settings. Operators can edit This tenant; a Platform Owner can edit Platform defaults and Mandatory restrictions.'],
                    ['Fix one unreachable host', 'In a Software or Kerberos project, open the host row menu and choose Check connection. Read the reason in the host table or the connection panel.'],
                    ['Resume setup after approval', 'Review the proposed fix, then select Apply & Continue Setup or Apply fix & re-run.'],
                    ['Resume Kerberos after reboot', 'Wait for the DC to return, then select Start Kerberos Setup again.'],
                    ['Inspect install details', 'Open the host drawer and use the Overview or Terminal tab.'],
                    ['Uninstall software', 'Open a completed install card in the host drawer and select Uninstall, or use Uninstall and delete data in Details.'],
                    ['Remove a host', 'Use the host row menu, then Delete host. This does not uninstall software.'],
                    ['Delete a project', 'Use the project actions menu, then Delete project. This does not uninstall software.'],
                  ]}
                />
                <Disclosure title="What happens when a project or host is deleted?">
                  Deleting a host removes it from that project only. The machine is not changed remotely. Deleting a project removes the project’s saved snapshots, install records and workflow state; it does not delete your Vault credentials.
                </Disclosure>
              </Section>

              <Section id="recipes" eyebrow="Recipes" title="Common end-to-end recipes">
                <p>Use these short runbooks for the most frequent tasks. Each recipe assumes you have already added a Vault credential.</p>
                <div className="grid gap-4 lg:grid-cols-2">
                  <Disclosure title="A — First Kubernetes cluster">
                    <ol className="list-decimal space-y-1 pl-5">
                      <li>Add an Ubuntu SSH credential in Vault.</li>
                      <li>Create a Kubernetes project with RKE2 and Calico.</li>
                      <li>Add one Control Plane and two Worker hosts.</li>
                      <li>Check Connection, then Discover.</li>
                      <li>Start Kubernetes Setup and approve only after reviewing high-risk fix commands.</li>
                      <li>Confirm the project shows Ready.</li>
                    </ol>
                  </Disclosure>
                  <Disclosure title="B — First Kerberos domain">
                    <ol className="list-decimal space-y-1 pl-5">
                      <li>Add a Windows WinRM credential with the domain field set.</li>
                      <li>Add a Linux SSH credential for workers.</li>
                      <li>Create a Kerberos project with FQDN, NetBIOS name, DSRM password and backend URL.</li>
                      <li>Add one Windows DC and at least one Linux Worker.</li>
                      <li>Check Connection → Discover → Start Kerberos Setup.</li>
                      <li>If the DC reboots, rerun Start Kerberos Setup after it returns.</li>
                    </ol>
                  </Disclosure>
                  <Disclosure title="C — Install Tomcat on two hosts">
                    <ol className="list-decimal space-y-1 pl-5">
                      <li>Create a Software project and add two Linux hosts.</li>
                      <li>Check Connection and confirm both show Connected.</li>
                      <li>Tick both hosts, open Software and choose Tomcat.</li>
                      <li>Enter version 10.1.34, Java 17 and port 8081.</li>
                      <li>Select Install on 2 host(s) and watch the streamed output.</li>
                      <li>Open each host drawer to confirm ports and accounts.</li>
                    </ol>
                  </Disclosure>
                  <Disclosure title="D — Move a host to a new credential">
                    <ol className="list-decimal space-y-1 pl-5">
                      <li>Add the new credential in Vault.</li>
                      <li>Edit the host and select the new reference.</li>
                      <li>Check that one host from its row menu.</li>
                      <li>Run the workflow again if the previous result was Failed.</li>
                    </ol>
                  </Disclosure>
                </div>
              </Section>

              <Section id="process" eyebrow="End-to-end" title="The complete process, with screenshots">
                <p>Follow these screens in order the first time you use KubeForge. Each image is from the real UI.</p>
                <div className="space-y-4">
                  {[
                    ['01', 'Vault', 'Create the SSH or WinRM credential first.', SHOT('vault.png'), '#vault'],
                    ['02', 'Add credential', 'Name the credential and choose Linux/SSH or Windows/WinRM.', SHOT('vault-add-credential.png'), '#vault'],
                    ['03', 'Choose a type', 'Pick Kubernetes, Kerberos or Software.', SHOT('project-types.png'), '#quick-start'],
                    ['04', 'Project form', 'Enter settings, the AI model and the first group of hosts.', SHOT('new-project.png'), '#quick-start'],
                    ['05', 'Host roles', 'Set roles, OS and ports; Kerberos captures setup fields here too.', SHOT('kubernetes-hosts.png'), '#kubernetes'],
                    ['06', 'Kerberos setup', 'Save the FQDN, NetBIOS name, DSRM password and backend URL.', SHOT('kerberos-setup.png'), '#kerberos'],
                    ['07', 'Software hosts', 'Add hosts before choosing an installer.', SHOT('software-project-form.png'), '#software'],
                    ['08', 'Project workspace', 'Use the full-width project screen and the three-step buttons.', SHOT('project-kubernetes.png'), '#kubernetes'],
                    ['09', 'Kerberos project', 'Check Connection, Discover, then Start Kerberos Setup.', SHOT('project-kerberos.png'), '#kerberos'],
                    ['10', 'Software project', 'Tick hosts and install the selected product.', SHOT('project-software.png'), '#software'],
                    ['11', 'Check Connection', 'Save the only live host snapshot for this project.', SHOT('project-kubernetes.png'), '#hosts'],
                  ].map(([num, title, body, src, href]) => (
                    <div key={num} className="kf-card grid gap-4 p-4 sm:grid-cols-[3rem_minmax(0,1fr)_16rem] sm:items-center">
                      <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-mocha-50 text-sm font-semibold text-mocha-700">{num}</span>
                      <div>
                        <p className="text-sm font-semibold text-mocha-900">{title}</p>
                        <p className="mt-1 text-xs leading-6 text-platinum-600">{body}</p>
                        <a href={href} className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-mocha-700 hover:underline">Read this step <ArrowRight size={11} /></a>
                      </div>
                      <a href={src} target="_blank" rel="noreferrer" className="block overflow-hidden rounded-lg border border-platinum-200">
                        <ScreenshotImage src={src} alt={`${title} step`} className="block h-28 w-full bg-white object-contain" />
                      </a>
                    </div>
                  ))}
                </div>
              </Section>

              <Section id="hosts" eyebrow="Hosts" title="Add and verify hosts">
                <p>
                  Hosts can be entered one by one or pasted as a list. Use <Code>name, ip</Code> per line, or just an IP address and KubeForge will generate a name. Linux hosts connect over SSH on port <Code>22</Code>; Windows hosts connect over WinRM on <Code>5986</Code> when HTTPS is enabled.
                </p>
                <CodeBlock label="Paste host list" code={"k8s-worker-01, 10.0.0.11\nk8s-worker-02, 10.0.0.12\n10.0.0.13"} />
                <div className="kf-card overflow-hidden">
                  <table className="w-full text-left text-sm">
                    <thead className="bg-platinum-50 text-xs uppercase tracking-wide text-platinum-500">
                      <tr><th className="px-4 py-3 font-medium">Field</th><th className="px-4 py-3 font-medium">Example</th><th className="px-4 py-3 font-medium">Purpose</th></tr>
                    </thead>
                    <tbody className="divide-y divide-platinum-100">
                      {[
                        ['Name', 'k8s-worker-01', 'Identifies the host inside the project.'],
                        ['IP address', '10.0.0.11', 'The address KubeForge connects to.'],
                        ['Credential', 'prod-ssh-key', 'Selects a Vault credential — secrets are never typed here.'],
                        ['OS', 'Linux / Windows', 'Chooses SSH or WinRM and the matching install scripts.'],
                        ['Port', '22 / 5986', 'Overrides the transport port when needed.'],
                      ].map(([field, example, purpose]) => (
                        <tr key={field}>
                          <td className="px-4 py-3 font-medium text-mocha-900">{field}</td>
                          <td className="px-4 py-3"><Code>{example}</Code></td>
                          <td className="px-4 py-3 text-platinum-600">{purpose}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <DataTable
                  headers={['Project type', 'Allowed roles', 'OS rule', 'Transport']}
                  rows={[
                    ['Kubernetes', 'Control Plane, Worker', 'Linux nodes', 'SSH'],
                    ['Kerberos', 'DC, Worker', 'DC must be Windows; workers must be Linux', 'WinRM for DC, SSH for workers'],
                    ['Software', 'Host', 'Linux and Windows may be mixed', 'SSH or WinRM'],
                  ]}
                />
                <div className="kf-card p-5">
                  <p className="text-sm font-semibold text-mocha-900">Host row three-dot menu</p>
                  <ul className="mt-3 space-y-2">
                    {[
                      'Software and Kerberos: check connection for this one host.',
                      'Update the host name, IP, credential, role, OS or port.',
                      'Delete the host from the project.',
                    ].map((item) => (
                      <li key={item} className="flex gap-2"><CheckCircle2 size={15} className="mt-1 shrink-0 text-mocha-600" /> {item}</li>
                    ))}
                  </ul>
                  <p className="mt-3 text-xs leading-6 text-platinum-600">Kubernetes nodes offer Update host and Delete host; use the project’s Check Connection step for the cluster. Renaming a host keeps its saved connection and install records by re-keying the project caches.</p>
                </div>
                <div className="grid gap-4 lg:grid-cols-2">
                  <ImagePanel real src={SHOT('kubernetes-hosts.png')} alt="Host table with credentials, roles, OS and ports" caption="Every host references a Vault credential; the secret itself is never stored on the project." />
                  <ImagePanel real src={SHOT('project-kubernetes.png')} alt="Check Connection step in a project" caption="Check Connection is the first step in the project workflow; its result is saved with the project." />
                </div>
                <Note tone="safe" title="Shared hosts stay isolated">
                  A machine can belong to several projects. Each project stores its own connection snapshot, so a Kubernetes project will never show software installs from a software project on the same host.
                </Note>
              </Section>

              <Section id="connection" eyebrow="Verification" title="Check Connection">
                <p>Check Connection is the only manual action whose purpose is to show current reachability and install data. It writes a saved snapshot to the selected project.</p>
                <ol className="space-y-5">
                  <Step number="1" title="Choose the target hosts">Use the Kubernetes step button, the Software/Kerberos project action for ticked hosts, or a host row menu for a single host. If none are ticked, Software and Kerberos check all hosts.</Step>
                  <Step number="2" title="Open the real session">KubeForge uses SSH for Linux and WinRM for Windows, authenticating with the Vault credential referenced by each host.</Step>
                  <Step number="3" title="Read the result">The host table and activity panel show Connected or Failed, the auth type, a timestamp and any reason.</Step>
                  <Step number="4" title="Reuse the snapshot">Opening the project later reads the saved result. It does not contact the machines again until you run another explicit action.</Step>
                </ol>
                <DataTable
                  headers={['Result', 'Meaning', 'Next action']}
                  rows={[
                    ['Connected', 'The session opened successfully.', 'Continue to Discover or install.'],
                    ['Connected · nothing installed', 'The host is reachable and has no saved installs for this project.', 'Continue with the workflow.'],
                    ['Connected · install data unavailable', 'The session worked, but elevated read rights were missing.', 'Grant sudo/local admin rights, then re-check.'],
                    ['Failed', 'Authentication, port or reachability failed.', 'Fix the credential or network, then re-check that host.'],
                  ]}
                />
                <ImagePanel real src={SHOT('project-kubernetes.png')} alt="Check Connection step in the full-width project workspace" caption="Connection is checked from the project page; its result is stored with that project only." />
                <Note tone="info" title="Selection rules">
                  Software and Kerberos check ticked hosts or all hosts when none are ticked. The three-dot menu on a Software or Kerberos host checks just that host. Unknown host names are ignored. A host with no Vault credential shows Failed with guidance to add one on the Vault page; non-Kubernetes projects also snapshot saved install records into the host status. Live checks run up to six hosts in parallel and read all installations for one host through a single session. An API caller may pass <Code>cached=1</Code> or <Code>fresh=0</Code> to reuse a snapshot younger than 60 seconds without opening sessions; missing or older rows are checked live so no stale connection result is returned.
                </Note>
              </Section>

              <Section id="architecture" eyebrow="Security" title="Security and data separation">
                <p>
                  The browser sends form values and workflow requests to the API. Credentials stay encrypted in the Vault and are decrypted only when a workflow actually connects. Connection results are written to the selected project, never to a global host record.
                </p>
                <div className="grid gap-4 lg:grid-cols-2">
                  <ImagePanel real src={SHOT('vault.png')} alt="Vault credential list" caption="Vault holds only credential references and usernames." />
                  <ImagePanel real src={SHOT('project-kubernetes.png')} alt="Project-scoped connection step" caption="Check Connection is run from the selected project, so its result stays with that project." />
                </div>
                <ul className="space-y-2">
                  {[
                    'Vault credentials are encrypted at rest with AES-256-GCM and decrypted in memory only for the connection that needs them.',
                    'Secrets are not returned to the browser after saving. The Vault list shows references and usernames only.',
                    'DSRM passwords are encrypted with the project id; project JSON only exposes dsrmSaved.',
                    'Install account passwords can be revealed only by the explicit Reveal passwords action in the host drawer.',
                    'Opening a project reads the saved snapshot from MongoDB — no SSH or WinRM session is opened.',
                    'An explicit Check Connection refreshes that project snapshot and nothing else.',
                    'Saved details are cached briefly in the browser and backend; Reveal passwords is an explicit live read and is never cached.',
                    'A host can belong to several projects; each project keeps its own connection and install visibility.',
                    'Software visibility is filtered by project type, so Kerberos and Kubernetes projects never show software install lists.',
                    'Every request revalidates the user and organization membership in MongoDB, so deactivation and role changes take effect immediately.',
                    'Projects are created inside the active organization and remain owned by the member who created them; tenant AI overrides are scoped to the organization.',
                    'Viewers are read-only. Tenant Admins manage membership; Platform Owners manage platform AI defaults and mandatory restrictions, and are the only ones allowed to use the platform audit and key-rotation endpoints.',
                  ].map((item) => (
                    <li key={item} className="flex gap-2"><CheckCircle2 size={15} className="mt-1 shrink-0 text-mocha-600" /> {item}</li>
                  ))}
                </ul>
                <Note tone="safe" title="What KubeForge never does">
                  It never configures firewalls, installs a permanent AI agent, guesses an uninstall command, or uninstalls software when you delete a host or project. It does not automatically contact hosts when you open a page.
                </Note>
                <Disclosure title="What is saved and for how long">
                  Connection snapshots, discovery state, install records and an internal execution log are saved in the project so results survive page reloads. Install scripts also keep history and audit files on the host. In the UI, connection logs keep the last 300 entries, install runs keep the last 600 lines, and Kubernetes activity lines are shortened to 400 characters for display.
                </Disclosure>
              </Section>

              <Section id="remote-access" eyebrow="Deployment" title="Reachability and VM callbacks">
                <p>
                  The backend connects out to hosts over SSH or WinRM. Some workflows also need hosts to call back: Kerberos domain controllers fetch their configuration and report worker readiness through <Code>PUBLIC_BASE_URL</Code>. This value must be an address the VM can actually reach — a private LAN address that works from your browser will not work from a VM on another network.
                </p>
                <DataTable
                  headers={['Purpose', 'Current address']}
                  rows={[
                    ['UI (local dev)', 'http://localhost:5173'],
                    ['UI (Compose)', 'http://localhost:8080'],
                    ['Backend', 'http://localhost:5000'],
                    ['AI service', 'http://localhost:8000'],
                    ['VM → backend callbacks', 'https://<your-tunnel>.inc1.devtunnels.ms'],
                  ]}
                />
                <ol className="space-y-5">
                  <Step number="1" title="Start a public Dev Tunnel">Forward backend port 5000 from VS Code and keep the tunnel public/anonymous so a VM can reach it without a browser sign-in.</Step>
                  <Step number="2" title="Set PUBLIC_BASE_URL">Use the HTTPS tunnel origin without a trailing slash in <Code>backend/.env</Code> for a local backend, or in the root <Code>.env</Code> for Docker Compose.</Step>
                  <Step number="3" title="Restart and re-prepare">Restart the backend so generated scripts embed the new URL. Re-prepare existing installs that were generated with an older callback address.</Step>
                  <Step number="4" title="Verify the callback path"><Code>curl https://&lt;tunnel&gt;/api/health</Code> must return <Code>{"{\"status\":\"ok\"}"}</Code> before you run Kerberos setup.</Step>
                </ol>
                <Note tone="info" title="What changed">
                  The backend listens on all interfaces via <Code>app.listen(PORT)</Code>, but listening widely is not enough without a routable URL. The old dummy Docker callback <Code>http://127.0.0.1:9/kubeforge-unused</Code> was removed; runners re-sync the vendor script, runner wrapper and manual Docker config before each run, so stale generated files self-heal.
                </Note>
                <Disclosure title="If the tunnel URL changes">
                  Update <Code>PUBLIC_BASE_URL</Code>, restart the backend and re-prepare generated scripts. Kerberos projects store the URL at creation time, so recreate the project or update its stored backend URL before rerunning setup. No credential secret needs to be changed.
                </Disclosure>
              </Section>

              <Section id="vault" eyebrow="Security" title="Manage credentials in Vault">
                <div className="grid gap-4 lg:grid-cols-2">
                  <ImagePanel real src={SHOT('vault.png')} alt="Vault credential list captured from the running application" caption="The Vault lists references and usernames only. Secrets are never displayed after saving." />
                  <ImagePanel real src={SHOT('vault-add-credential.png')} alt="Add credential dialog" caption="The Add credential dialog takes the secret once, then encrypts it before storage." />
                </div>
                <DataTable
                  headers={['Credential type', 'Use', 'Required fields']}
                  rows={[
                    ['Linux password', 'SSH hosts', 'Reference, username, password'],
                    ['SSH private key', 'Linux hosts', 'Reference, username, PEM private key, optional passphrase'],
                    ['Windows password', 'WinRM hosts', 'Reference, username, password, optional domain'],
                  ]}
                />
                <ul className="space-y-2">
                  {[
                    'Reference names such as prod-ssh-key are what you select on hosts and in projects.',
                    'Editing a credential never shows the current secret. Leave the secret field blank to keep it.',
                    'Changing the authentication type requires a new secret — for example password to SSH key.',
                    'Deleting a credential does not rewrite hosts. Re-point those hosts before their next connection.',
                  ].map((item) => (
                    <li key={item} className="flex gap-2"><CheckCircle2 size={15} className="mt-1 shrink-0 text-mocha-600" /> {item}</li>
                  ))}
                </ul>
                <Note tone="warn" title="Windows credentials">
                  Store the plain username in the username field. If the account is domain-based, put the domain — for example <Code>CORP</Code> — in the separate domain field. KubeForge builds <Code>DOMAIN\user</Code> for WinRM.
                </Note>
              </Section>

              <Section id="settings" eyebrow="Reference" title="Installation settings examples">
                <p>Every software form shows realistic example values. These are the most common starting points:</p>
                <div className="kf-card overflow-hidden">
                  <table className="w-full text-left text-sm">
                    <thead className="bg-platinum-50 text-xs uppercase tracking-wide text-platinum-500">
                      <tr><th className="px-4 py-3 font-medium">Software</th><th className="px-4 py-3 font-medium">Example settings</th></tr>
                    </thead>
                    <tbody className="divide-y divide-platinum-100">
                      {[
                        ['Apache Tomcat', 'Version 10.1.34 · Java 17 · instance main on port 8081'],
                        ['WildFly', 'Version 35.0.1.Final · bind 0.0.0.0 · management user cloudhedge'],
                        ['PostgreSQL', 'Version 16 · database appdb · instance main on port 5433'],
                        ['MySQL', 'Series 8.0 · database sampledb · port 3306'],
                        ['Docker', '2048 MB disk check · optional data symlink /srv/docker-data'],
                        ['NGINX', 'Site site1 · port 8085 · web root /var/www/site1'],
                        ['Harbor', 'registry.example.com · HTTP 80 · data dir /data/harbor'],
                        ['IIS', 'Site Default-Web-Site · port 80 · folder C:\\inetpub\\wwwroot'],
                      ].map(([name, settings]) => (
                        <tr key={name}>
                          <td className="px-4 py-3 font-medium text-mocha-900">{name}</td>
                          <td className="px-4 py-3 text-platinum-600">{settings}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Section>

              <Section id="screenshots" eyebrow="Reference" title="Screenshot index">
                <p>Every image below is supplied from the real KubeForge interface and copied byte-for-byte. Open any image in a new tab to inspect the full screen.</p>
                <ScreenshotGrid
                  items={[
                    ['workspace.png', 'Full-width workspace', 'Projects, counts and quick launch.'],
                    ['project-types.png', 'Project type chooser', 'Kubernetes, Kerberos and Software.'],
                    ['choose-project-type.png', 'Choose project type', 'The chooser when starting another project.'],
                    ['vault.png', 'Vault list', 'References and usernames only; secrets are hidden.'],
                    ['vault-add-credential.png', 'Add credential', 'SSH or WinRM credential form.'],
                    ['new-project.png', 'New project form', 'Project fields and AI model drop-down.'],
                    ['kubernetes-hosts.png', 'Kubernetes hosts', 'Roles, OS, credential and port.'],
                    ['kerberos-setup.png', 'Kerberos setup', 'FQDN, NetBIOS, DSRM and backend URL.'],
                    ['software-project-form.png', 'Software project form', 'Hosts before the installer is chosen.'],
                    ['project-kubernetes.png', 'Kubernetes project', 'Check Connection, Discover and Setup.'],
                    ['project-kerberos.png', 'Kerberos project', 'DC and Worker roles with the three-step flow.'],
                    ['project-software.png', 'Software project', 'Host selection and install panel.'],
                  ]}
                />
              </Section>

              <Section id="whats-new" eyebrow="Overview" title="Platform capabilities">
                <p>These are the capabilities available across all project types.</p>
                <DataTable
                  headers={['Area', 'Capability', 'What you see']}
                  rows={[
                    ['Projects', 'Kubernetes, Kerberos and Software workspaces.', 'Role-based hosts, project-scoped records and dedicated workflow pages.'],
                    ['Accounts', 'Personal accounts, company workspaces and optional Google sign-in.', 'Sign in, link Google safely, and manage sessions from the account menu.'],
                    ['Organizations', 'Multi-tenant workspaces with isolated membership and tenant AI settings.', 'Organization details, rename for admins, and a workspace switcher.'],
                    ['Team', 'Secure invitations with single-use links and five roles.', 'Invite, resend, revoke, change roles, deactivate and reactivate members.'],
                    ['AI settings', 'Tenant overrides, platform defaults and mandatory restrictions.', 'Effective values with source badges and an explicit precedence order.'],
                    ['Kubernetes', 'RKE2, kubeadm and Kubespray with five CNI options.', 'Validated method/CNI pair, streamed output and post-setup checks.'],
                    ['Kerberos', 'Windows DC promotion and Linux worker preparation.', 'Creation-time domain settings, callbacks and Awaiting Reboot state.'],
                    ['Software', 'Install, inspect and uninstall a catalog of products.', 'Host drawer with ports, accounts, status and install history.'],
                    ['Vault', 'Encrypted credentials referenced by hosts.', 'Reference names and usernames only; secrets are never shown after saving.'],
                    ['Connection', 'Bounded-parallel live checks saved as a snapshot.', 'Page loads read saved state instead of contacting hosts.'],
                    ['AI', 'Local retrieval with verified outcomes and an optional planner.', 'Diagnosis, matched pattern and confidence shown on install cards.'],
                    ['Safety', 'Automatic low/medium fixes; approval for high-risk changes.', 'Exact commands displayed before execution and kept on the host.'],
                    ['Lifecycle', 'Retryable uninstall and scoped cleanup.', "Only the affected product's KubeForge files are removed."],
                  ]}
                />
              </Section>

              <Section id="troubleshooting" eyebrow="Help" title="Troubleshooting">
                <div className="space-y-3">
                  {[
                    ['Host shows “unreachable”', 'Check the IP, port and credential. Linux uses SSH; Windows uses WinRM HTTPS on port 5986 by default.'],
                    ['Host is connected but install data is unavailable', 'The SSH/WinRM session worked, but reading install state needed elevated access. Check sudo or local admin rights, then run Check Connection again.'],
                    ['Discover is disabled', 'Not all required hosts are Connected. Re-check failed hosts; Software and Kerberos check ticked hosts or all hosts when none are ticked.'],
                    ['Start Setup is disabled', 'Discovery has not succeeded. Run Discover and resolve any failed hosts first.'],
                    ['Kubernetes setup pauses for approval', 'A high-risk fix was detected. Review the command and select Apply & Continue Setup. For software installs, use Apply fix & re-run in the host drawer.'],
                    ['Kerberos DC shows Awaiting Reboot', 'Domain promotion rebooted the DC. Wait for the host to return, then select Start Kerberos Setup again.'],
                    ['Kerberos worker never becomes ready', 'Confirm the backend URL is reachable from the worker, the DC published a config package, and the worker credential has sudo.'],
                    ['Software catalog is hidden', 'Your selection mixes Linux and Windows. Use All Linux or All Windows, then install each group separately.'],
                    ['Port conflict during install', 'KubeForge shows the owning PID, process name and command, then asks you to choose another port or explicitly confirm stopping that process. It re-checks the holder before acting and refuses protected processes.'],
                    ['Windows Docker reports SID 0x80070534', 'Re-run from KubeForge. The current installer patches the Microsoft bootstrap task to use AtStartup with an explicit SYSTEM principal.'],
                    ['Uninstall failed', 'Keep the install card and use Retry uninstall after fixing the host cause. A success then removes only that software’s KubeForge files.'],
                    ['Kerberos DC cannot fetch config', 'Check PUBLIC_BASE_URL and the Dev Tunnel from the DC, restart the backend if the URL changed, then rerun setup.'],
                    ['Credential selection is empty', 'Add a credential in Vault first, then return to the project or host form.'],
                    ['Team or Organization is missing', 'You are signed in to a personal workspace, or your membership is not active. Ask a Tenant Admin for an invitation or to reactivate you.'],
                    ['Invitation email did not arrive', 'SMTP may not be configured. Open Team as an admin, copy the secure invitation link and share it through a trusted channel. Resend rotates the old link.'],
                    ['AI settings are read-only', 'Your role is Viewer, or you are looking at Platform defaults without being a Platform Owner. Operators can edit tenant overrides.'],
                    ['Cannot change a member role', 'KubeForge refuses to demote or deactivate the last active Tenant Admin, and Platform Owner memberships are protected.'],
                    ['Signed out unexpectedly', 'Deactivation or a role change revokes sessions immediately. Sign in again; if it repeats, ask an admin to check your membership.'],
                    ['Documentation opened inside the app shell', 'Reload /docs. Documentation is a full-page route; the workspace sidebar is intentionally not rendered there.'],
                  ].map(([issue, fix]) => (
                    <div key={issue} className="kf-card p-4">
                      <p className="text-sm font-semibold text-mocha-900">{issue}</p>
                      <p className="mt-1 text-sm leading-7 text-platinum-700">{fix}</p>
                    </div>
                  ))}
                </div>
              </Section>

              <Section id="faq" eyebrow="FAQ" title="Common questions">
                <div className="space-y-3">
                  {[
                    ['Does opening a project contact my hosts?', 'No. Opening a project reads the saved result. Check Connection and an explicit Reveal passwords action contact a host for display data; setup, discovery and installs contact hosts because you asked them to run.'],
                    ['Can two projects use the same host?', 'Yes. Each project has its own connection snapshot, discovery state and install visibility, provided both projects belong to the same organization.'],
                    ['What is the difference between a personal account and a company workspace?', 'A personal account creates a private workspace for one user. A company workspace creates an organization and makes the registrant its first Tenant Admin, so they can invite teammates and manage roles. Neither makes the user a Platform Owner.'],
                    ['Who can invite teammates?', 'Only a Tenant Admin of that organization. Admins can invite, resend, revoke, change roles, deactivate and reactivate members.'],
                    ['What can a Viewer do?', 'A Viewer can read projects, hosts, status and AI settings, but cannot change anything, reveal generated passwords, run setup or approve fixes.'],
                    ['What is a Platform Owner?', 'A deployment-level role, separate from a Tenant Admin. Platform Owners manage platform AI defaults and mandatory restrictions in the AI settings page; the platform audit log and key rotation are also Platform Owner-only. Tenant Admins manage only their own organization.'],
                    ['Who can change AI settings?', 'Everyone can read the effective values. Operator, Approver, Reviewer and Admin can edit tenant overrides. Only a Platform Owner can edit platform defaults and mandatory restrictions.'],
                    ['Can I belong to more than one organization?', 'Yes. The Organization page lists every membership. Use Switch to change the active workspace; each organization keeps its own projects, audit events and tenant AI overrides. Your Vault credentials stay attached to your account.'],
                    ['How does Google sign-in work?', 'When the deployment configures Google, a Sign in with Google button appears. A new email creates a Google account if registration is open. An existing password account must confirm its password once to link Google. Otherwise the button is shown disabled with an explanation.'],
                    ['What happens when my role changes?', 'The change applies immediately and outstanding sessions are revoked, so the next request asks you to sign in again with the new permissions.'],
                    ['Which AI heals the VM?', 'KubeForge AI. It uses local retrieval, verified cases and an optional local planner. It analyses fresh evidence, proposes a fix, applies low and medium-risk fixes with the command shown, and asks for approval on high-risk or destructive actions.'],
                    ['Does KubeForge install an AI agent on my VM?', 'No. Repairs are performed by SSH or WinRM commands during a workflow. There is no permanent healing agent and no internet browsing by the diagnosis engine.'],
                    ['Where are secrets stored?', 'Vault credentials are encrypted at rest with AES-256-GCM and decrypted in memory only when a workflow connects. They are not returned to the browser. Install account passwords can be revealed only by the explicit Reveal passwords action in the host drawer.'],
                    ['Can I change Kerberos domain fields after creation?', 'No. Domain FQDN, NetBIOS name, DSRM password and backend URL are captured at creation and reused by Start Kerberos Setup. The visible Edit project dialog changes name, description and AI assistant only.'],
                    ['Why is the software catalog hidden?', 'Kubernetes projects show no software install list. Kerberos projects reserve the catalog for the Kerberos worker flow. Use a Software project for Tomcat, PostgreSQL, NGINX and the other installers.'],
                    ['Can I mix Linux and Windows in one install?', 'You can keep both in a Software project, but an install batch must contain one OS. If you select both, KubeForge warns you and hides the catalog until you filter to one kind.'],
                    ['What does Rollback remove?', 'It uninstalls a provisioned cluster and reverses remediations that recorded an inverse command. Manual-only fixes and changes without a recorded inverse are not undone automatically.'],
                    ['Is there an activity log?', 'There is no Activity tab or audit terminal. The Kubernetes project page includes an inline Activity Log, Software shows connection and install panels, and Rollback keeps an internal execution record where an inverse command exists.'],
                    ['Why is Documentation not in the sidebar?', 'It is available from the Help & docs button in the top bar, or the Documentation item in the account menu. Both open this full-screen guide in a new tab.'],
                    ['Can I download this guide?', 'Yes. Use the Guide or Download guide button at the top of the page to save the Markdown version.'],
                  ].map(([question, answer]) => (
                    <details key={question} className="kf-card group p-4">
                      <summary className="flex cursor-pointer list-none items-center justify-between gap-3 text-sm font-semibold text-mocha-900">
                        {question}
                        <span className="text-platinum-400 transition group-open:rotate-90"><ArrowRight size={15} /></span>
                      </summary>
                      <p className="mt-3 text-sm leading-7 text-platinum-700">{answer}</p>
                    </details>
                  ))}
                </div>
                <div className="rounded-2xl border border-lavender-300 bg-gradient-to-br from-lavender-100 via-white to-mocha-50 p-6">
                  <p className="flex items-center gap-2 text-sm font-semibold text-mocha-900"><LockKeyhole size={16} /> Ready to begin?</p>
                  <p className="mt-2 text-sm leading-7 text-platinum-700">Add a credential, create a project and run Check Connection. You will see exactly what KubeForge can reach before anything is installed.</p>
                  <Link to={newProject} className="kf-btn-primary mt-4">Create your first project <ArrowRight size={14} /></Link>
                </div>
              </Section>

              <Section id="glossary" eyebrow="Reference" title="Glossary">
                <DataTable
                  headers={['Term', 'Short definition']}
                  rows={[
                    ['DC', 'Domain Controller; the Windows host that runs the Kerberos domain setup.'],
                    ['Worker', 'A Linux host prepared by the Kerberos or Kubernetes workflow.'],
                    ['Control Plane', 'A Kubernetes node that runs cluster control components.'],
                    ['CNI', 'Container Network Interface plugin, for example Calico.'],
                    ['CIDR', 'An IP address range used for pods or services.'],
                    ['DSRM', 'Directory Services Restore Mode password used during domain controller setup.'],
                    ['NetBIOS name', 'Short domain name, for example CORP.'],
                    ['Snapshot', 'Saved result of a Check Connection run.'],
                    ['Approval gate', 'Safety step that pauses high-risk and destructive fixes until a human confirms the exact command.'],
                    ['Rollback', 'Removal of a provisioned cluster plus reversal of recorded fixes where an inverse command exists.'],
                    ['Organization / tenant', 'The top-level workspace that owns membership, invitations, tenant AI overrides and an isolation boundary between customers.'],
                    ['Tenant Admin', 'A per-organization administrator who manages members, invitations and the organization name.'],
                    ['Platform Owner', 'A deployment-level role for platform AI defaults and mandatory restrictions; the platform audit log and key rotation are also Platform Owner-only.'],
                    ['Role', 'A per-organization permission level: viewer, operator, approver, reviewer or admin.'],
                    ['Invitation', 'A single-use, seven-day link that adds a person to an organization with a chosen role.'],
                    ['Tenant override', 'An AI setting that applies only to one organization, above platform defaults.'],
                    ['Mandatory restriction', 'A platform-level AI limit applied last; no organization can override it.'],
                  ]}
                />
                <Feedback />
              </Section>

              <SectionPager active={active} />
            </main>

            <aside className="hidden xl:block">
              <div className="sticky top-24 space-y-4">
                <div className="rounded-xl border border-platinum-200 bg-white p-4">
                  <div className="flex items-center gap-3">
                    <div className="relative h-12 w-12 shrink-0 rounded-full" style={{ background: `conic-gradient(#6b5848 ${progress}%, #e7e5e4 0)` }}>
                      <div className="absolute inset-1 flex items-center justify-center rounded-full bg-white text-[10px] font-semibold text-mocha-800">{Math.round(progress)}%</div>
                    </div>
                    <div>
                      <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-platinum-500">Reading progress</p>
                      <p className="mt-1 text-xs font-medium text-mocha-900">{activeLabel}</p>
                      <p className="mt-0.5 text-[11px] text-platinum-500">Chapter {SECTIONS.findIndex((section) => section.id === active) + 1} of {SECTIONS.length}</p>
                    </div>
                  </div>
                </div>
                <div className="rounded-xl border border-platinum-200 bg-white p-4">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-platinum-500">Popular topics</p>
                  <div className="mt-3 space-y-1">
                    {[
                      ['See the real UI', '#tour'],
                      ['Add a credential', '#vault'],
                      ['Account and sign-in', '#account'],
                      ['Team and roles', '#team'],
                      ['Organizations', '#organization'],
                      ['AI settings', '#ai-settings'],
                      ["What's new in 2.2", '#whats-new'],
                      ['How AI repairs a VM', '#ai-healing'],
                      ['Local AI harness', '#ai-harness'],
                      ['Remote callbacks', '#remote-access'],
                      ['Kubernetes flow', '#kubernetes'],
                      ['Uninstall software', '#uninstall'],
                      ['Check Connection', '#hosts'],
                      ['Troubleshooting', '#troubleshooting'],
                    ].map(([label, href]) => (
                      <a key={label} href={href} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs font-medium text-platinum-600 transition hover:bg-platinum-50 hover:text-mocha-800">
                        <span className="h-1 w-1 rounded-full bg-lavender-500" /> {label}
                      </a>
                    ))}
                  </div>
                </div>
                <div className="rounded-xl border border-lavender-200 bg-lavender-50 p-4">
                  <p className="flex items-center gap-2 text-xs font-semibold text-mocha-900"><CircleHelp size={14} /> Need help?</p>
                  <p className="mt-2 text-xs leading-6 text-platinum-600">Press <Code>/</Code> or <Code>⌘K</Code> to search this guide. Use the copy icon beside any heading to share a direct link.</p>
                  <a href="/docs/USER_GUIDE.md" download className="mt-3 inline-flex items-center gap-1.5 text-xs font-semibold text-mocha-700 hover:underline"><Download size={12} /> Download Markdown</a>
                </div>
                <div className="rounded-xl border border-platinum-200 bg-white p-4">
                  <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-platinum-500">Screenshot set</p>
                  <p className="mt-2 text-xs leading-6 text-platinum-600">12 exact screenshots: workspace, Vault, project forms, host roles, Kerberos setup and all three project pages. No generated or recoloured images.</p>
                  <a href="/docs/reference/workspace.png" target="_blank" rel="noreferrer" className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-mocha-700 hover:underline"><Monitor size={12} /> Open full-size image</a>
                </div>
              </div>
            </aside>
          </div>
        </div>
      </div>
      <DocsFooter workspace={workspace} newProject={newProject} publicView={publicView} />
      <BackToTop />
    </div>
  );
}
