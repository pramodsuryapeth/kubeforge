/**
 * One entry per installable software. Each entry drives three things:
 *   - the form the UI shows (`fields`),
 *   - validation of what the user typed (`validate`), and
 *   - the exact worker-config.json / secrets / env the script expects (`build`).
 *
 * `build(values)` returns:
 *   config   – non-secret JSON the script reads (stored encrypted on the VM)
 *   secrets  – { ENV_NAME: value }; the JSON only names the env var (password_env), never the value
 *   env      – extra non-secret environment for the run
 *   ports    – ports this install will listen on (shown in the UI, checked with `ss`)
 *   accounts – [{ label, username, secretEnv }] shown in the UI (password revealed on request)
 *   files    – extra files to upload, { path, content, mode }
 *   args     – positional arguments for the script (after the config path, when `configArg` is 'positional')
 *
 * Scripts live in backend/scripts/linux and keep all of their state under /opt/kubeforge/<id>/.
 */
const MB = 1024 * 1024;
const NAME_RE = /^[A-Za-z0-9_.-]{1,32}$/;
const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;

/** HTTP-style error carrying a status code (and optional validation details). */
export interface HttpError extends Error {
  status?: number;
  details?: unknown;
}

/** A single field shown on the install form. Extra keys are passed through to the UI. */
export interface CatalogField {
  key: string;
  label?: string;
  type?: string;
  required?: boolean;
  secret?: boolean;
  default?: unknown;
  placeholder?: string;
  help?: string;
  options?: string[];
  min?: number;
  max?: number;
  portKey?: string;
  portMin?: number;
  portLabel?: string;
  extra?: unknown;
  showIf?: string;
}

/** Result of `build(values)` — exactly what the driver writes to the VM. */
export interface BuiltInstall {
  config: unknown;
  secrets: Record<string, string>;
  env: Record<string, string>;
  ports: Array<{ port: number; label: string }>;
  accounts: Array<Record<string, unknown>>;
  files: Array<{ path: string; content: string; mode?: string }>;
  args: string[];
  version?: string;
  instances?: string[];
  winArgs?: string[];
}

/** Windows-specific overrides layered on top of a catalog entry. */
export interface WindowsVariant {
  script: string;
  fields: CatalogField[];
  validate: (v: any) => string[];
  build: (v: any) => BuiltInstall;
  winArgs?: string[];
}

/** One installable software. */
export interface CatalogEntry {
  label: string;
  description?: string;
  script?: string;
  configArg?: string;
  noDecrypt?: boolean;
  special?: boolean;
  windowsOnly?: boolean;
  fields: CatalogField[];
  validate: (v: any) => string[];
  build: (v: any) => BuiltInstall;
  winArgs?: string[];
  windows?: WindowsVariant;
}

/** The catalog keyed by software id; `kerberos-dc` is resolved separately. */
export interface CatalogShape extends Record<string, CatalogEntry> {
  tomcat: CatalogEntry;
  postgresql: CatalogEntry;
  docker: CatalogEntry;
  nginx: CatalogEntry;
}

function httpError(message: string, status = 400, details?: unknown): HttpError {
  const e = new Error(message) as HttpError;
  e.status = status;
  if (details !== undefined) e.details = details;
  return e;
}
const BACKEND_ENV = { endpoint_env: 'KF_BACKEND_ENDPOINT', token_env: 'KF_BACKEND_TOKEN' }; // never set: KubeForge polls, no callback

const bytes = (mb: any) => Math.round(Number(mb || 0) * MB);
const root = (id: any) => `/opt/kubeforge/${id}`;
const num = (v: any) => Number(v);
const yes = (v: any) => v === true || v === 'true';

const storageField = (def: any) => ({ key: 'storage_mb', label: 'Disk space needed (MB)', type: 'number', required: true, default: def, min: 1, help: 'Script checks free space + 20% headroom before installing.' });
const remoteField = { key: 'allow_remote', label: 'Allow remote access (open firewall port if a firewall is active)', type: 'boolean', default: false };

// Optional symlink. Both paths must be supplied together; scripts only create
// the link when both are present, and never overwrite a conflicting path.
const symlinkFields = [
  { key: 'symlink_source', label: 'Symlink source path (optional)', type: 'text', placeholder: '/srv/docker-data', help: 'Existing folder/file on the VM. Leave both symlink fields blank to skip.' },
  { key: 'symlink_link', label: 'Symlink link path (optional)', type: 'text', placeholder: '/var/lib/docker', help: 'Path of the link to create. Both paths are required.' },
];
const symlinkConfig = (v: any) => {
  const source = String(v.symlink_source || '').trim();
  const link = String(v.symlink_link || '').trim();
  return { enabled: Boolean(source && link), source_path: source, link_path: link };
};
const instanceSymlink = (i: any, windows = false) => {
  const source = String(i.symlink_source || '').trim();
  const link = String(i.symlink_link || '').trim();
  return { enabled: Boolean(source && link), source_path: source, link_path: link };
};
const isAbsolutePath = (p: any) => p.startsWith('/') || /^[A-Za-z]:\\/.test(p);
function symlinkErrors(v: any) {
  const source = String(v.symlink_source || '').trim();
  const link = String(v.symlink_link || '').trim();
  const errors = [];
  if (Boolean(source) !== Boolean(link)) errors.push('Both symlink source and link paths must be supplied together');
  if (source && !isAbsolutePath(source)) errors.push('Symlink source must be an absolute path');
  if (link && !isAbsolutePath(link)) errors.push('Symlink link path must be an absolute path');
  return errors;
}

function portErrors(list: any, portKey: any, min: any, label: any) {
  const errs = [];
  const names = new Set(); const ports = new Set();
  (list || []).forEach((i: any, n: any) => {
    const tag = `${label} #${n + 1}`;
    if (!NAME_RE.test(String(i.name || ''))) errs.push(`${tag}: name must be 1-32 chars of letters, digits, _ . -`);
    const p = num(i[portKey]);
    if (!Number.isInteger(p) || p < min || p > 65535) errs.push(`${tag}: port must be a whole number between ${min} and 65535`);
    if (names.has(i.name)) errs.push(`${tag}: duplicate name "${i.name}"`);
    if (ports.has(p)) errs.push(`${tag}: duplicate port ${p}`);
    names.add(i.name); ports.add(p);
  });
  if (!list || list.length === 0) errs.push(`At least one ${label.toLowerCase()} is required`);
  return errs;
}

const CATALOG: CatalogShape = {
  // ------------------------------------------------------------------ Tomcat
  tomcat: {
    label: 'Apache Tomcat',
    description: 'Tomcat (8.5 - 11) from archive.apache.org, one systemd service per instance.',
    script: 'TomcatInstallation.sh',
    configArg: 'positional',
    fields: [
      { key: 'version', label: 'Tomcat version', type: 'text', required: true, default: '10.1.34', placeholder: '10.1.34', help: 'Exact release that exists on archive.apache.org, e.g. 10.1.34 or 9.0.98.' },
      { key: 'java_major', label: 'Minimum Java major version', type: 'number', required: true, default: 17, placeholder: '17', help: 'OpenJDK of this version is installed if Java is missing.' },
      { key: 'install_root', label: 'Install directory', type: 'text', required: true, default: '/opt', placeholder: '/opt' },
      storageField(512),
      { key: 'manager_user', label: 'Manager username', type: 'text', default: 'admin', placeholder: 'admin' },
      { key: 'manager_password', label: 'Manager password', type: 'password', secret: true, placeholder: 'Use a strong 16+ character password' },
      remoteField,
      { key: 'instances', label: 'Instances', type: 'instances', portKey: 'port', portMin: 1024, portLabel: 'HTTP port', default: [{ name: 'main', port: 8081 }], help: 'Each instance uses port, port+1 (shutdown) and port+2 (redirect).' },
      ...symlinkFields,
    ],
    validate(v: any) {
      const e = portErrors(v.instances, 'port', 1024, 'Instance');
      e.push(...symlinkErrors(v));
      if (!/^\d+\.\d+\.\d+$/.test(String(v.version || ''))) e.push('Tomcat version must look like 10.1.34');
      if (v.manager_user && !v.manager_password) e.push('Manager password is required when a manager username is set');
      return e;
    },
    build(v: any) {
      const secrets = v.manager_password ? { KF_TOMCAT_MANAGER_PASSWORD: v.manager_password } : {};
      return {
        config: {
          tomcat: {
            version: v.version,
            install_root: v.install_root || '/opt',
            java_required_major: num(v.java_major),
            storage_required_bytes: bytes(v.storage_mb),
            firewall: { allow_remote: yes(v.allow_remote) },
            manager: { username: v.manager_user || '', password_env: 'KF_TOMCAT_MANAGER_PASSWORD' },
            symlink: symlinkConfig(v),
            instances: v.instances.map((i: any) => ({ name: i.name, port: num(i.port) })),
          },
          symlink: symlinkConfig(v),
          backend: BACKEND_ENV,
        },
        secrets,
        env: {},
        ports: v.instances.map((i: any) => ({ port: num(i.port), label: `Tomcat ${i.name}` })),
        accounts: v.manager_user ? [{ label: 'Tomcat manager', username: v.manager_user, secretEnv: 'KF_TOMCAT_MANAGER_PASSWORD' }] : [],
        files: [],
        args: [],
        version: v.version,
        instances: v.instances.map((i: any) => i.name),
      };
    },
  },

  // ------------------------------------------------------------------ WildFly
  wildfly: {
    label: 'WildFly',
    description: 'WildFly standalone from GitHub releases; each instance has its own base dir and port offset.',
    script: 'WildFlyInstallation.sh',
    configArg: 'positional',
    fields: [
      { key: 'version', label: 'WildFly version', type: 'text', required: true, default: '35.0.1.Final', placeholder: '35.0.1.Final', help: 'Exact "x.y.z.Final" release tag.' },
      { key: 'java_major', label: 'Minimum Java major version', type: 'number', required: true, default: 17, placeholder: '17' },
      { key: 'install_base', label: 'Install directory', type: 'text', required: true, default: '/opt', placeholder: '/opt' },
      storageField(1024),
      { key: 'http_bind', label: 'HTTP bind address', type: 'text', default: '0.0.0.0', placeholder: '0.0.0.0' },
      { key: 'management_bind', label: 'Management bind address', type: 'text', default: '127.0.0.1', placeholder: '127.0.0.1' },
      { key: 'mgmt_user', label: 'Management username', type: 'text', required: true, default: 'cloudhedge', placeholder: 'cloudhedge' },
      { key: 'mgmt_password', label: 'Management password', type: 'password', required: true, secret: true, placeholder: 'Use a strong 16+ character password' },
      remoteField,
      { key: 'instances', label: 'Instances', type: 'instances', portKey: 'http_port', portMin: 8080, portLabel: 'HTTP port (8080 or higher)', default: [{ name: 'main', http_port: 8080 }], help: 'Port offset = http_port - 8080 (management port 9990 shifts by the same offset).' },
      ...symlinkFields,
    ],
    validate(v: any) {
      const e = portErrors(v.instances, 'http_port', 8080, 'Instance');
      e.push(...symlinkErrors(v));
      if (!/^\d+\.\d+(\.\d+)?\.Final$/.test(String(v.version || ''))) e.push('WildFly version must look like 35.0.1.Final');
      return e;
    },
    build(v: any) {
      return {
        config: {
          wildfly: {
            version: v.version,
            install_base: v.install_base || '/opt',
            java_major: num(v.java_major),
            http_bind: v.http_bind || '0.0.0.0',
            management_bind: v.management_bind || '127.0.0.1',
            storage_required_bytes: bytes(v.storage_mb),
            firewall: { allow_remote: yes(v.allow_remote) },
            management: { username: v.mgmt_user, password_env: 'KF_WILDFLY_MGMT_PASSWORD' },
            symlink: symlinkConfig(v),
            instances: v.instances.map((i: any) => ({ name: i.name, http_port: num(i.http_port) })),
          },
          backend: BACKEND_ENV,
        },
        secrets: { KF_WILDFLY_MGMT_PASSWORD: v.mgmt_password },
        env: {},
        ports: v.instances.flatMap((i: any) => [
          { port: num(i.http_port), label: `WildFly ${i.name} HTTP` },
          { port: 9990 + (num(i.http_port) - 8080), label: `WildFly ${i.name} management` },
        ]),
        accounts: [{ label: 'WildFly management', username: v.mgmt_user, secretEnv: 'KF_WILDFLY_MGMT_PASSWORD' }],
        files: [],
        args: [],
        version: v.version,
        instances: v.instances.map((i: any) => i.name),
      };
    },
  },

  // ------------------------------------------------------------------ PostgreSQL
  postgresql: {
    label: 'PostgreSQL',
    description: 'PostgreSQL 14-18 (PGDG on Ubuntu, packages on RHEL family), one pg_ctl-managed service per instance.',
    script: 'PostgreSQLInstallation.sh',
    configArg: 'env:CONFIG_PATH',
    fields: [
      { key: 'version', label: 'PostgreSQL major version', type: 'select', required: true, default: '16', placeholder: '16', options: ['14', '15', '16', '17', '18'] },
      { key: 'db_name', label: 'Application database', type: 'text', required: true, default: 'cloudhedge', placeholder: 'appdb' },
      { key: 'db_user', label: 'Application user', type: 'text', required: true, default: 'cloudhedge', placeholder: 'appuser' },
      { key: 'db_password', label: 'Application user password', type: 'password', required: true, secret: true, placeholder: 'Use a strong 16+ character password' },
      { key: 'admin_password', label: 'postgres (admin) password', type: 'password', secret: true, placeholder: 'Use a strong 16+ character password', help: 'Optional on Linux, local admin uses the postgres OS account.' },
      storageField(1024),
      remoteField,
      { key: 'instances', label: 'Instances', type: 'instances', portKey: 'port', portMin: 1, portLabel: 'Port', extra: [{ key: 'data_directory', label: 'Data directory', placeholder: '/var/lib/postgresql/kf-main' }], default: [{ name: 'main', port: 5433, data_directory: '/var/lib/postgresql/kf-main' }], help: 'Use a port other than 5432: Ubuntu already creates a default cluster there.' },
      ...symlinkFields,
    ],
    validate(v: any) {
      const e = portErrors(v.instances, 'port', 1, 'Instance');
      e.push(...symlinkErrors(v));
      if (!IDENT_RE.test(String(v.db_name || ''))) e.push('Database name must be a simple identifier (letters, digits, underscore)');
      if (!IDENT_RE.test(String(v.db_user || ''))) e.push('Application user must be a simple identifier (letters, digits, underscore)');
      (v.instances || []).forEach((i: any, n: any) => { if (!String(i.data_directory || '').startsWith('/')) e.push(`Instance #${n + 1}: data directory must be an absolute path`); });
      return e;
    },
    build(v: any) {
      const instances = v.instances.map((i: any) => ({ name: i.name, port: num(i.port), data_directory: i.data_directory || `/var/lib/postgresql/kf-${i.name}` }));
      const secrets: Record<string, string> = { KF_PG_APP_PASSWORD: v.db_password };
      if (v.admin_password) secrets.KF_PG_ADMIN_PASSWORD = v.admin_password;
      return {
        config: {
          postgresql: {
            version: num(v.version),
            database: { name: v.db_name, user: v.db_user, password_env: 'KF_PG_APP_PASSWORD' },
            admin_password_env: 'KF_PG_ADMIN_PASSWORD',
            default_port: instances[0].port,
            multiple_instances: { enabled: instances.length > 1, count: instances.length },
            instances,
            storage_required_bytes: bytes(v.storage_mb),
            data_storage_required_bytes: 0,
            symlink: symlinkConfig(v),
            firewall: { allow_remote: yes(v.allow_remote) },
          },
        },
        secrets,
        env: {},
        ports: instances.map((i: any) => ({ port: i.port, label: `PostgreSQL ${i.name}` })),
        accounts: [{ label: 'PostgreSQL application user', username: v.db_user, secretEnv: 'KF_PG_APP_PASSWORD', database: v.db_name }],
        files: [],
        args: [],
        version: String(v.version),
        instances: instances.map((i: any) => i.name),
      };
    },
  },

  // ------------------------------------------------------------------ MySQL
  mysql: {
    label: 'MySQL',
    description: 'Oracle MySQL from the OS package repository. One local-only instance per run (MariaDB is rejected).',
    script: 'MySQLInstallation.sh',
    configArg: 'positional',
    fields: [
      { key: 'version', label: 'Expected MySQL series', type: 'text', default: '8.0', placeholder: '8.0', help: 'Must equal what the OS repository installs (Ubuntu 22.04/24.04 ship 8.0). Leave blank to skip the check.' },
      { key: 'database', label: 'Database', type: 'text', required: true, default: 'sampledb', placeholder: 'sampledb' },
      { key: 'app_user', label: 'Application user', type: 'text', required: true, default: 'cloudhedge', placeholder: 'appuser' },
      { key: 'app_password', label: 'Application user password', type: 'password', required: true, secret: true, placeholder: 'Use a strong 16+ character password' },
      { key: 'root_password', label: 'root password', type: 'password', secret: true, placeholder: 'Use a strong 16+ character password', help: 'Only needed if root socket login is not available. 12+ chars from A-Z a-z 0-9 _ . ! @ # -' },
      { key: 'port', label: 'Port', type: 'number', required: true, default: 3306, placeholder: '3306', min: 1024, max: 65535 },
      storageField(1024),
      ...symlinkFields,
    ],
    validate(v: any) {
      const e = symlinkErrors(v);
      if (!/^[A-Za-z0-9_]{1,32}$/.test(String(v.database || ''))) e.push('Database must be 1-32 chars of letters, digits, underscore');
      if (!/^[A-Za-z0-9_]{1,32}$/.test(String(v.app_user || ''))) e.push('Application user must be 1-32 chars of letters, digits, underscore');
      const p = num(v.port);
      if (!Number.isInteger(p) || p < 1024 || p > 65535) e.push('Port must be between 1024 and 65535');
      if (v.root_password && !/^[A-Za-z0-9_.!@#-]{12,}$/.test(v.root_password)) e.push('root password must be 12+ characters from A-Z a-z 0-9 _ . ! @ # -');
      return e;
    },
    build(v: any) {
      const secrets: Record<string, string> = { KF_MYSQL_APP_PASSWORD: v.app_password };
      if (v.root_password) secrets.KF_MYSQL_ROOT_PASSWORD = v.root_password;
      return {
        config: {
          mysql: {
            version: v.version || '',
            database: v.database,
            app_user: v.app_user,
            port: num(v.port),
            data_directory: '/var/lib/mysql',
            storage_required_bytes: bytes(v.storage_mb),
            root_password_env: 'KF_MYSQL_ROOT_PASSWORD',
            app_password_env: 'KF_MYSQL_APP_PASSWORD',
            symlink: symlinkConfig(v),
            firewall: { allow_remote: false },
          },
          backend: { status_endpoint: '', api_token_env: 'KF_BACKEND_TOKEN' },
        },
        secrets,
        env: {},
        ports: [{ port: num(v.port), label: 'MySQL (127.0.0.1 only)' }],
        accounts: [{ label: 'MySQL application user', username: v.app_user, secretEnv: 'KF_MYSQL_APP_PASSWORD', database: v.database }],
        files: [],
        args: [],
        version: v.version || 'repo default',
        instances: ['main'],
      };
    },
  },

  // ------------------------------------------------------------------ Docker
  docker: {
    label: 'Docker Engine',
    description: 'Docker Engine via the official get.docker.com installer. Skipped if docker is already installed.',
    script: 'DockerInstallation.sh',
    configArg: 'env:CONFIG_PATH',
    fields: [{ ...storageField(2048), placeholder: '2048' }, ...symlinkFields],
    validate(v: any) { return symlinkErrors(v); },
    build(v: any) {
      return {
        config: { docker: { install: true, storage_required_bytes: bytes(v.storage_mb), symlink: symlinkConfig(v) } },
        secrets: {},
        env: {},
        ports: [],
        accounts: [],
        files: [],
        args: [],
        version: 'latest',
        instances: [],
      };
    },
  },

  // ------------------------------------------------------------------ Nginx
  nginx: {
    label: 'NGINX website',
    description: 'NGINX from the OS repository, one systemd service + site per instance, with a /health endpoint. Stops immediately if NGINX is already present; no existing install is changed.',
    script: 'NginxInstallation.sh',
    configArg: 'positional',
    fields: [
      storageField(256),
      { key: 'index_html', label: 'Website index.html', type: 'textarea', default: '<!DOCTYPE html>\n<html><head><meta charset="UTF-8"><title>KubeForge</title></head>\n<body><h1>NGINX is running.</h1></body></html>\n', placeholder: '<!-- Example: KubeForge deployment -->', help: 'Deployed to each instance web root (existing sites are never overwritten).' },
      { key: 'instances', label: 'Sites', type: 'instances', portKey: 'listen_port', portMin: 1, portLabel: 'Listen port', extra: [{ key: 'web_root', label: 'Web root', placeholder: '/var/www/site1' }, { key: 'remote_access', label: 'Remote', type: 'boolean' }, { key: 'symlink_source', label: 'Symlink source (optional)' }, { key: 'symlink_link', label: 'Symlink link path (optional)' }], default: [{ name: 'site1', listen_port: 8085, web_root: '/var/www/site1', remote_access: false }] },
    ],
    validate(v: any) {
      const e = portErrors(v.instances, 'listen_port', 1, 'Site');
      (v.instances || []).forEach((i: any, n: any) => {
        if (!String(i.web_root || '').startsWith('/')) e.push(`Site #${n + 1}: web root must be an absolute path`);
        if (Boolean(i.symlink_source) !== Boolean(i.symlink_link)) e.push(`Site #${n + 1}: both symlink source and link path are required`);
      });
      if (!String(v.index_html || '').trim()) e.push('index.html content is required');
      return e;
    },
    build(v: any) {
      const dir = `${root('nginx')}/website`;
      return {
        config: {
          storage_required_bytes: bytes(v.storage_mb),
          data_storage_required_bytes: 0,
          storage_check_path: '/',
          website_source_dir: dir,
          instances: v.instances.map((i: any) => ({
            name: i.name, listen_port: num(i.listen_port), web_root: i.web_root || `/var/www/${i.name}`,
            server_name: '_', remote_access: yes(i.remote_access), overwrite_website: false, symlink: instanceSymlink(i),
          })),
        },
        secrets: {},
        env: { NGINX_AUTOMATION_LOG_DIR: `${root('nginx')}/logs`, NGINX_AUTOMATION_STATE_DIR: `${root('nginx')}/status` },
        ports: v.instances.map((i: any) => ({ port: num(i.listen_port), label: `NGINX ${i.name}` })),
        accounts: [],
        files: [{ path: `${dir}/index.html`, content: v.index_html, mode: '0644' }],
        args: [dir],
        version: 'repo default',
        instances: v.instances.map((i: any) => i.name),
      };
    },
  },

  // ------------------------------------------------------------------ Harbor
  harbor: {
    label: 'Harbor registry',
    description: 'Harbor (Docker Compose installer). Needs 2 CPU, 4 GB RAM, 40 GB free. Installs Docker first if missing.',
    script: 'HarborInstallation.sh',
    configArg: 'none',
    fields: [
      { key: 'hostname', label: 'Hostname / FQDN / IP', type: 'text', required: true, placeholder: 'registry.example.com' },
      { key: 'version', label: 'Harbor version', type: 'text', placeholder: '2.13.1', help: 'Leave blank for the latest stable release, or e.g. 2.13.1.' },
      { key: 'http_port', label: 'HTTP port', type: 'number', required: true, default: 80, placeholder: '80' },
      { key: 'https', label: 'Enable HTTPS', type: 'boolean', default: false },
      { key: 'https_port', label: 'HTTPS port', type: 'number', default: 443, placeholder: '443', showIf: 'https' },
      { key: 'tls_cert', label: 'TLS certificate path (on the VM)', type: 'text', placeholder: '/etc/ssl/certs/harbor.crt', showIf: 'https' },
      { key: 'tls_key', label: 'TLS private key path (on the VM)', type: 'text', placeholder: '/etc/ssl/private/harbor.key', showIf: 'https' },
      { key: 'data_dir', label: 'Data directory', type: 'text', required: true, default: '/data/harbor', placeholder: '/data/harbor' },
      { key: 'install_dir', label: 'Install directory', type: 'text', required: true, default: '/opt/harbor', placeholder: '/opt/harbor' },
      { key: 'package', label: 'Installer package', type: 'select', default: 'online', placeholder: 'online', options: ['online', 'offline'] },
      { key: 'admin_password', label: 'Harbor admin password', type: 'password', required: true, secret: true, placeholder: 'Use a strong 16+ character password' },
      { key: 'db_password', label: 'Harbor database password', type: 'password', required: true, secret: true, placeholder: 'Use a strong 16+ character password' },
      ...symlinkFields,
    ],
    validate(v: any) {
      const e = symlinkErrors(v);
      if (String(v.admin_password || '').length < 8) e.push('Admin password must be at least 8 characters');
      if (String(v.db_password || '').length < 8) e.push('Database password must be at least 8 characters');
      if (yes(v.https) && (!v.tls_cert || !v.tls_key)) e.push('HTTPS needs a certificate and key path');
      return e;
    },
    build(v: any) {
      const https = yes(v.https);
      const ports = [{ port: num(v.http_port), label: 'Harbor HTTP' }];
      if (https) ports.push({ port: num(v.https_port || 443), label: 'Harbor HTTPS' });
      return {
        config: {
          harbor: {
            hostname: v.hostname, version: v.version || 'latest', http_port: num(v.http_port), https, https_port: num(v.https_port || 443),
            tls_cert: v.tls_cert || '', tls_key: v.tls_key || '', data_dir: v.data_dir, install_dir: v.install_dir, package: v.package || 'online',
            symlink: symlinkConfig(v),
          },
        },
        secrets: { KF_admin_password: v.admin_password, KF_db_password: v.db_password },
        env: {
          KF_NONINTERACTIVE: '1',
          KF_LOG_DIR: `${root('harbor')}/logs`,
          KF_hostname: v.hostname,
          KF_VERSION_CHOICE: v.version || '',
          KF_HTTP_PORT: String(v.http_port),
          KF_enable_https: https ? 'y' : 'n',
          KF_HTTPS_PORT: String(v.https_port || 443),
          KF_TLS_CERT: v.tls_cert || '',
          KF_TLS_KEY: v.tls_key || '',
          KF_DATA_DIR: v.data_dir,
          KF_data_dir: v.data_dir,
          KF_INSTALL_DIR: v.install_dir,
          KF_package_choice: v.package === 'offline' ? '2' : '1',
          KF_answer: 'y',
          KF_SYMLINK_SOURCE: String(v.symlink_source || '').trim(),
          KF_SYMLINK_LINK: String(v.symlink_link || '').trim(),
        },
        ports,
        accounts: [{ label: 'Harbor admin', username: 'admin', secretEnv: 'KF_admin_password' }],
        files: [],
        args: [],
        version: v.version || 'latest',
        instances: ['harbor'],
      };
    },
  },

  // ------------------------------------------------------------------ Kerberos worker
  // Not installed from the generic form: the Kerberos wizard (kerberos.js) prepares it on every worker, the DC script
  // pushes the encrypted package, and the DC's "worker ready" signal makes the backend run it. The worker script
  // reads worker-config.enc itself, so kf-run.sh does not decrypt anything for it (noDecrypt).
  kerberos: {
    label: 'Kerberos worker',
    description: 'Domain controller script pushes the encrypted config to worker VMs, then the backend starts the worker script on each.',
    script: 'KerberosWorker.sh',
    configArg: 'none',
    noDecrypt: true,
    special: true,
    fields: [
      { key: 'domain_fqdn', label: 'Domain (FQDN)', type: 'text', required: true, default: 'corp.example.com', placeholder: 'corp.example.com' },
      { key: 'netbios_name', label: 'NetBIOS name', type: 'text', required: true, default: 'CORP', placeholder: 'CORP' },
    ],
    validate(v: any) {
      const e = [];
      if (!/^[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)+$/.test(String(v.domain_fqdn || ''))) e.push('Domain must be a fully qualified name such as corp.example.com');
      if (!/^[A-Za-z0-9-]{1,15}$/.test(String(v.netbios_name || ''))) e.push('NetBIOS name must be 1-15 letters, digits or hyphens');
      return e;
    },
    build(v: any) {
      return {
        config: { kerberos: { role: 'worker', domain_fqdn: v.domain_fqdn, netbios_name: v.netbios_name } },
        secrets: {}, env: {}, ports: [], accounts: [], files: [], args: [], version: v.domain_fqdn, instances: [],
      };
    },
  },
};


/* ------------------------------------------------------------------ Windows variants (WinRM, .ps1 scripts)
 * Each `windows` block overrides what differs: script file, form defaults, validation, config JSON, argument list.
 * '@cfg' in `winArgs` becomes the path of the decrypted config. State lives in C:\ProgramData\KubeForge\<id>\.
 * MySQL on Windows is not supported yet: its script takes SecureString parameters and an MSI instead of a config file.
 */
const patch = (fields: any, changes: any) => fields.map((f: any) => (changes[f.key] ? { ...f, ...changes[f.key] } : f));
const WROOT = (id: any) => `C:\\ProgramData\\KubeForge\\${id}`;
const WIN_PATH_RE = /^[A-Za-z]:\\/;

CATALOG.tomcat.windows = {
  script: 'TomcatInstallation.ps1',
  fields: patch(CATALOG.tomcat.fields, {
    version: { default: '11.0.5', placeholder: '11.0.5', help: 'The Windows script installs Tomcat 11.x only (archive.apache.org). A JDK must already be installed (java.exe on PATH).' },
    install_root: { default: 'C:\\Apache', placeholder: 'C:\\Apache' },
  }),
  validate(v: any) {
    const e = CATALOG.tomcat.validate(v);
    if (!/^11\./.test(String(v.version || ''))) e.push('On Windows only Tomcat 11.x is supported by the install script');
    if (!WIN_PATH_RE.test(String(v.install_root || ''))) e.push('Install directory must be a Windows path such as C:\\Apache');
    return e;
  },
  build: (v: any) => CATALOG.tomcat.build(v),
  winArgs: ['-ConfigPath', '@cfg'],
};

CATALOG.postgresql.windows = {
  script: 'PostgreSQLInstallation.ps1',
  fields: patch(CATALOG.postgresql.fields, {
    admin_password: { required: true, help: 'Becomes the postgres superuser password (required by the EDB installer).' },
    instances: { default: [{ name: 'main', port: 5432, data_directory: 'C:\\PostgreSQL\\kf-main' }], portMin: 1, extra: [{ key: 'data_directory', label: 'Data directory', placeholder: 'C:\\PostgreSQL\\kf-main' }], help: 'Each instance needs a unique port and data directory. The first one is created by the EDB installer.' },
  }),
  validate(v: any) {
    const e = portErrors(v.instances, 'port', 1, 'Instance');
    if (!IDENT_RE.test(String(v.db_name || ''))) e.push('Database name must be a simple identifier (letters, digits, underscore)');
    if (!IDENT_RE.test(String(v.db_user || ''))) e.push('Application user must be a simple identifier (letters, digits, underscore)');
    if (!v.admin_password) e.push('The postgres (admin) password is required on Windows');
    (v.instances || []).forEach((i: any, n: any) => { if (!WIN_PATH_RE.test(String(i.data_directory || ''))) e.push(`Instance #${n + 1}: data directory must be a Windows path such as C:\\PostgreSQL\\data`); });
    return e;
  },
  build: (v: any) => CATALOG.postgresql.build(v),
  winArgs: ['-ConfigPath', '@cfg'],
};

CATALOG.docker.windows = {
  script: 'DockerInstallation.ps1',
  fields: CATALOG.docker.fields,
  validate: (v: any) => symlinkErrors(v),
  build: (v: any) => CATALOG.docker.build(v),
  // KubeForge reads status from the VM; the script's backend callback is optional,
  // so no dummy endpoint is passed (a guaranteed-failing POST only adds log noise).
  winArgs: ['-ConfigPath', '@cfg', '-Base', WROOT('docker')],
};

CATALOG.nginx.windows = {
  script: 'NginxInstallation.ps1',
  fields: [
    storageField(256),
    { key: 'nginx_version', label: 'NGINX version', type: 'text', required: true, default: '1.28.0', placeholder: '1.28.0', help: 'Downloaded from nginx.org as nginx-<version>.zip.' },
    CATALOG.nginx.fields[1]!, // index.html
    { key: 'instances', label: 'Sites', type: 'instances', portKey: 'listen_port', portMin: 1, portLabel: 'Listen port', extra: [{ key: 'web_root', label: 'Web root', placeholder: 'C:\\sites\\site1' }, { key: 'remote_access', label: 'Remote', type: 'boolean' }, { key: 'symlink_source', label: 'Symlink source (optional)' }, { key: 'symlink_link', label: 'Symlink link path (optional)' }], default: [{ name: 'site1', listen_port: 8085, web_root: 'C:\\sites\\site1', remote_access: false }] },
  ],
  validate(v: any) {
    const e = portErrors(v.instances, 'listen_port', 1, 'Site');
    (v.instances || []).forEach((i: any, n: any) => {
      if (!WIN_PATH_RE.test(String(i.web_root || ''))) e.push(`Site #${n + 1}: web root must be a Windows path such as C:\\sites\\site1`);
      if (Boolean(i.symlink_source) !== Boolean(i.symlink_link)) e.push(`Site #${n + 1}: both symlink source and link path are required`);
      if (i.symlink_source && !WIN_PATH_RE.test(String(i.symlink_source))) e.push(`Site #${n + 1}: symlink source must be an absolute Windows path`);
      if (i.symlink_link && !WIN_PATH_RE.test(String(i.symlink_link))) e.push(`Site #${n + 1}: symlink link path must be an absolute Windows path`);
    });
    if (!/^\d+\.\d+\.\d+$/.test(String(v.nginx_version || ''))) e.push('NGINX version must look like 1.28.0');
    if (!String(v.index_html || '').trim()) e.push('index.html content is required');
    return e;
  },
  build(v: any) {
    const dir = `${WROOT('nginx')}\\website`;
    return {
      config: {
        storage_required_bytes: bytes(v.storage_mb),
        data_storage_required_bytes: 0,
        storage_check_path: 'C:\\',
        website_source_dir: dir,
        windows_install_root: `${WROOT('nginx')}\\runtime`,
        nginx_windows_version: v.nginx_version,
        instances: v.instances.map((i: any) => ({
          name: i.name, listen_port: num(i.listen_port), web_root: i.web_root, windows_web_root: i.web_root,
          server_name: '_', remote_access: yes(i.remote_access), overwrite_website: false,
          windows_symlink: instanceSymlink(i, true),
        })),
      },
      secrets: {},
      env: {},
      ports: v.instances.map((i: any) => ({ port: num(i.listen_port), label: `NGINX ${i.name}` })),
      accounts: [],
      files: [{ path: `${dir}\\index.html`, content: v.index_html }],
      args: [],
      winArgs: ['-ConfigPath', '@cfg', '-WebsitePath', dir],
      version: v.nginx_version,
      instances: v.instances.map((i: any) => i.name),
    };
  },
};

// IIS exists only on Windows
CATALOG.iis = {
  label: 'IIS web server',
  description: 'Windows IIS with one or more sites (Windows VMs only).',
  windowsOnly: true,
  fields: [],
  validate: () => [],
  build: () => { throw new Error('IIS is only available on Windows VMs'); },
  windows: {
    script: 'IISInstallation.ps1',
    fields: [
      storageField(512),
      { key: 'site_path', label: 'Default site folder', type: 'text', required: true, default: 'C:\\inetpub\\wwwroot', placeholder: 'C:\\inetpub\\wwwroot' },
      { key: 'allow_http', label: 'Open the firewall for the site ports', type: 'boolean', default: true },
      ...symlinkFields,
      { key: 'instances', label: 'Sites', type: 'instances', portKey: 'port', portMin: 1, portLabel: 'Port', extra: [{ key: 'site_path', label: 'Site folder', placeholder: 'C:\\inetpub\\wwwroot' }, { key: 'host_header', label: 'Host header (optional)', placeholder: 'www.example.com' }], default: [{ name: 'Default-Web-Site', port: 80, site_path: 'C:\\inetpub\\wwwroot', host_header: '' }] },
    ],
    validate(v: any) {
      const e = portErrors(v.instances, 'port', 1, 'Site');
      e.push(...symlinkErrors(v));
      (v.instances || []).forEach((i: any, n: any) => { if (!WIN_PATH_RE.test(String(i.site_path || ''))) e.push(`Site #${n + 1}: site folder must be a Windows path`); });
      return e;
    },
    build(v: any) {
      const n = v.instances.length;
      return {
        config: {
          iis: {
            multiple_instances: { enabled: n > 1, count: n },
            site_path: v.site_path,
            default_port: num(v.instances[0].port),
            firewall: { allow_http: yes(v.allow_http), profiles: ['Domain', 'Private'], rule_name: 'IIS HTTP' },
            storage_required_bytes: bytes(v.storage_mb),
            symlink: symlinkConfig(v),
            instances: v.instances.map((i: any) => ({ name: i.name, port: num(i.port), site_path: i.site_path || v.site_path, host_header: i.host_header || '' })),
          },
        },
        secrets: {},
        env: {},
        ports: v.instances.map((i: any) => ({ port: num(i.port), label: `IIS ${i.name}` })),
        accounts: [],
        files: [],
        args: [],
        winArgs: ['-ConfigPath', '@cfg'],
        version: 'Windows feature',
        instances: v.instances.map((i: any) => i.name),
      };
    },
  },
};

/** Internal: the Windows domain controller (driven by kerberos.js, never shown in the install form). */
const KERBEROS_DC: CatalogEntry = {
  label: 'Kerberos domain controller',
  script: 'KerberosDC.ps1',
  noDecrypt: true,
  fields: [],
  validate: () => [],
  build: () => ({ config: {}, secrets: {}, env: {}, ports: [], accounts: [], files: [], args: [], winArgs: [], version: '', instances: [] }),
};

/**
 * The effective definition of `id` for a VM operating system. Linux returns the entry as written;
 * Windows layers `entry.windows` over it. Throws a 400 when the software does not exist for that OS.
 */
function resolve(id: any, os = 'linux'): CatalogEntry {
  if (id === 'kerberos-dc') return KERBEROS_DC;
  const entry = CATALOG[id];
  if (!entry) throw httpError(`Unknown software "${id}"`, 400);
  if (os !== 'windows') {
    if (entry.windowsOnly) throw httpError(`${entry.label} is only available on Windows VMs`, 400);
    return entry;
  }
  const windows = entry.windows;
  if (!windows) throw httpError(`${entry.label} is not supported on Windows VMs yet`, 400);
  return { ...entry, ...windows, fields: windows.fields, validate: windows.validate, build: windows.build, script: windows.script, configArg: 'windows' };
}

function get(id: any): CatalogEntry {
  const entry = CATALOG[id];
  if (!entry) throw httpError(`Unknown software "${id}"`, 400);
  return entry;
}

/** Applies defaults, trims strings, returns the cleaned values or throws a 400 with details. */
function normalize(id: any, raw: any, os = 'linux') {
  const entry = resolve(id, os);
  const values: Record<string, unknown> = {};
  const errors: string[] = [];
  for (const f of entry.fields) {
    let val = raw ? raw[f.key] : undefined;
    if (val === undefined || val === null || val === '') val = f.default !== undefined ? JSON.parse(JSON.stringify(f.default)) : (f.type === 'boolean' ? false : '');
    if (typeof val === 'string' && f.type !== 'password' && f.type !== 'textarea') val = val.trim();
    if (f.type === 'number' && val !== '') val = num(val);
    if (f.type === 'boolean') val = yes(val);
    if (f.required && (val === '' || val === undefined || (f.type === 'number' && Number.isNaN(val)))) errors.push(`${f.label} is required`);
    if (f.type === 'number' && val !== '' && !Number.isNaN(val)) {
      if (f.min !== undefined && val < f.min) errors.push(`${f.label} must be at least ${f.min}`);
      if (f.max !== undefined && val > f.max) errors.push(`${f.label} must be at most ${f.max}`);
    }
    if (f.type === 'select' && f.options && !f.options.includes(String(val))) errors.push(`${f.label} must be one of ${f.options.join(', ')}`);
    values[f.key] = val;
  }
  if (errors.length === 0) errors.push(...entry.validate(values));
  if (errors.length > 0) throw httpError('Installation settings failed validation', 400, errors);
  return values;
}

/** Example placeholders for fields with a primitive default and no explicit placeholder; arrays, objects and booleans are skipped. */
function applyDefaultPlaceholders(fields: any) {
  return fields.map((f: any) => {
    if (f.placeholder !== undefined || f.default === undefined || f.default === null) return f;
    if (typeof f.default === 'object' || typeof f.default === 'boolean' || typeof f.default === 'function') return f;
    return { ...f, placeholder: String(f.default) };
  });
}
Object.values(CATALOG).forEach((entry) => {
  const base = entry.fields;
  entry.fields = applyDefaultPlaceholders(base);
  if (entry.windows) entry.windows.fields = entry.windows.fields === base ? entry.fields : applyDefaultPlaceholders(entry.windows.fields);
});

/** What the browser needs: no functions, no server paths. */
function publicCatalog() {
  return Object.entries(CATALOG).map(([id, c]) => ({
    id, label: c.label, description: c.description, special: Boolean(c.special),
    os: [...(c.windowsOnly ? [] : ['linux']), ...(c.windows ? ['windows'] : [])],
    fields: c.fields,
    windowsFields: c.windows ? c.windows.fields : null,
  }));
}

/**
 * Installation records live on the host, not in a project document. A machine added to several projects
 * therefore exposes the same records to all of them. Only show the records that belong to the kind of
 * project being viewed: software installs in software projects, the Kerberos worker in Kerberos projects,
 * and nothing in Kubernetes projects. A missing type (older callers / tests) means "no filter".
 */
function visibleIds(projectType: any) {
  if (!projectType) return null;
  if (projectType === 'kerberos') return ['kerberos'];
  if (projectType === 'software') return Object.keys(CATALOG).filter((id) => !CATALOG[id]?.special);
  return [];
}

/* ------------------------------------------------------------ port retry helpers */
const PORT_PATH_RE = /^([A-Za-z_][A-Za-z0-9_-]*)\[(\d+)\]\.([A-Za-z_][A-Za-z0-9_-]*)$/;

/**
 * Ports that a user may safely change after a "port already in use" failure.
 * Keys are explicit paths into the saved form values, so the browser can send
 * back only the ports without re-submitting passwords or other secrets.
 */
interface PortFieldInfo { key: string; label?: string | undefined; value?: unknown; min: number; max: number; }

function portFields(id: any, os = 'linux', values: Record<string, unknown> = {}): PortFieldInfo[] {
  const entry = resolve(id, os);
  const out: PortFieldInfo[] = [];
  for (const f of entry.fields) {
    if (f.type === 'instances' && f.portKey) {
      const portKey = f.portKey;
      const provided = values[f.key];
      const rows: any[] = Array.isArray(provided) ? provided : (Array.isArray(f.default) ? f.default : []);
      rows.forEach((row: any, i: number) => out.push({
        key: `${f.key}[${i}].${portKey}`,
        label: `${row?.name || `${f.label || 'Instance'} ${i + 1}`} · ${f.portLabel || 'Port'}`,
        value: row ? row[portKey] : undefined,
        min: f.portMin === undefined ? 1 : f.portMin,
        max: 65535,
      }));
    } else if (f.type === 'number' && /port/i.test(f.key)) {
      out.push({
        key: f.key, label: f.label, value: values[f.key] === undefined ? f.default : values[f.key],
        min: f.min === undefined ? 1 : f.min,
        max: f.max === undefined ? 65535 : f.max,
      });
    }
  }
  return out;
}

interface PortChange { key: string; label?: string | undefined; from: number; to: number; }

/** Applies only known port paths, re-runs the normal form validation, and reports what changed. */
function applyPortValues(id: any, os: any, values: any, ports: any): { values: Record<string, unknown>; changed: PortChange[] } {
  const fields = portFields(id, os, values);
  const supplied: Record<string, unknown> = ports && typeof ports === 'object' && !Array.isArray(ports) ? ports : {};
  const allowed = new Set(fields.map((f) => f.key));
  const unknown = Object.keys(supplied).filter((k) => !allowed.has(k));
  if (unknown.length) throw httpError(`Unknown port field(s): ${unknown.join(', ')}`, 400);
  const next = JSON.parse(JSON.stringify(values || {}));
  const changed: PortChange[] = [];
  for (const f of fields) {
    if (!Object.prototype.hasOwnProperty.call(supplied, f.key)) continue;
    const port = num(supplied[f.key]);
    if (!Number.isInteger(port) || port < f.min || port > f.max) {
      throw httpError(`${f.label} must be a whole number between ${f.min} and ${f.max}`, 400);
    }
    const match = PORT_PATH_RE.exec(f.key);
    const group = match?.[1];
    const index = match?.[2];
    const prop = match?.[3];
    const hasMatch = match !== null && group !== undefined && index !== undefined && prop !== undefined;
    const from = hasMatch ? next[group!]?.[Number(index!)]?.[prop!] : next[f.key];
    if (num(from) === port) continue;
    if (hasMatch) {
      if (!Array.isArray(next[group!]) || !next[group!][Number(index!)]) throw httpError(`Saved settings no longer contain ${f.label}`, 400);
      next[group!][Number(index!)][prop!] = port;
    } else {
      next[f.key] = port;
    }
    changed.push({ key: f.key, label: f.label, from: num(from), to: port });
  }
  if (changed.length === 0) throw httpError('Choose a different port before retrying', 400);
  return { values: normalize(id, next, os), changed };
}

const UNINSTALL_SCRIPTS: { linux: Record<string, string>; windows: Record<string, string> } = {
  linux: {
    tomcat: 'TomcatUninstall.sh', wildfly: 'WildFlyUninstall.sh', postgresql: 'PostgreSQLUninstall.sh',
    mysql: 'MySQLUninstall.sh', docker: 'DockerUninstall.sh', nginx: 'NginxUninstall.sh',
    harbor: 'HarborUninstall.sh', kerberos: 'KerberosWorkerUninstall.sh',
  },
  windows: {
    tomcat: 'TomcatUninstall.ps1', postgresql: 'PostgreSQLUninstall.ps1', mysql: 'MySQLUninstall.ps1',
    docker: 'DockerUninstall.ps1', nginx: 'NginxUninstall.ps1', iis: 'IISUninstall.ps1',
    kerberos: 'KerberosWorkerUninstall.ps1', 'kerberos-dc': 'KerberosDCUninstall.ps1',
  },
};

const uninstallTable = (os: string): Record<string, string> => (os === 'windows' ? UNINSTALL_SCRIPTS.windows : UNINSTALL_SCRIPTS.linux);

const canUninstall = (id: any, os = 'linux') => Boolean(uninstallTable(os)[id]);

/** The matching uninstaller for a completed install, or a 400 when no script exists for that OS. */
function uninstallScript(id: any, os = 'linux') {
  const script = uninstallTable(os)[id];
  if (!script) throw httpError(`No uninstall script is available for "${id}" on ${os === 'windows' ? 'Windows' : 'Linux'}`, 400);
  return script;
}

export default { CATALOG, get, resolve, normalize, publicCatalog, visibleIds, canUninstall, uninstallScript, root, MB, portFields, applyPortValues };

export { CATALOG };
export { get };
export { resolve };
export { normalize };
export { publicCatalog };
export { visibleIds };
export { canUninstall };
export { uninstallScript };
export { root };
export { MB };
export { portFields };
export { applyPortValues };
