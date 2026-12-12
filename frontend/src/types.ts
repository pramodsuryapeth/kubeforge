/**
 * Shared frontend types. Backend JSON is dynamic and project-scoped; `ApiRecord`
 * gives legacy objects an index signature so they stay indexable without
 * blanket `as any` casts in every consumer.
 */
export interface ApiRecord {
  [key: string]: any;
}

export type ProjectType = 'kubernetes' | 'kerberos' | 'software';

export interface User {
  id?: string | number;
  name: string;
  email: string;
  /** Session role (server-derived). Advisory only: every write route re-checks it. */
  role?: 'viewer' | 'operator' | 'approver' | 'reviewer' | 'admin';
  /** Server-derived tenant id; never send this from the client to select a tenant. */
  tenantId?: string;
}

export interface AuthContextValue {
  user: User | null | undefined;
  login: (email: string, password: string) => Promise<void>;
  register: (name: string, email: string, password: string) => Promise<void>;
  registerCompany?: (name: string, email: string, password: string, companyName: string) => Promise<unknown>;
  googleSignIn: (credential: string, password?: string) => Promise<void>;
  logout: () => Promise<void>;
  // Team & invitation
  listTeamInvitations?: () => Promise<unknown[]>;
  inviteTeamMember?: (email: string, role: string) => Promise<unknown>;
  revokeTeamInvitation?: (id: string) => Promise<unknown>;
  acceptInvitation?: (token: string, name?: string, password?: string) => Promise<unknown>;
  teamMembers?: () => Promise<unknown[]>;
}

export interface ApiError extends Error {
  details?: string[];
  code?: string;
  email?: string;
}

export interface Credential extends ApiRecord {
  ref: string;
  username?: string;
  domain?: string;
  authType?: string;
  createdAt?: string;
}

export interface RepairEntry extends ApiRecord {
  at?: string;
  label?: string;
  issueKey?: string;
  failure?: string;
  rootCause?: string;
  matchedId?: string;
  phase?: string;
  confidence?: number | null;
  commands?: Array<ApiRecord | string>;
}

export interface Vm extends ApiRecord {
  name: string;
  ip?: string;
  /** Optional private address for cloud VMs reached over a public IP (AWS, Azure). */
  privateIp?: string;
  credentialRef?: string;
  username?: string;
  role?: string;
  os?: string;
  port?: number | string;
  winrmHttps?: boolean;
  winrmVerifyTls?: boolean;
  repairHistory?: RepairEntry[];
}

export interface LogEntry extends ApiRecord {
  time?: string;
  appliedAt?: string;
  host?: string;
  vmName?: string;
  command?: string;
  output?: string;
  stdout?: string;
  stderr?: string;
  stage?: string;
  success?: boolean;
  rollbackCommand?: string;
}

export interface ValidationCheck extends ApiRecord {
  check?: string;
  detail?: string;
  status?: string;
  key?: string;
  unhealthy?: string[];
}

export interface Project extends ApiRecord {
  id: string;
  name: string;
  type?: string;
  status?: string;
  description?: string;
  aiModel?: string;
  kubernetesVersion?: string;
  provisioningMethod?: string;
  cni?: string;
  podCidr?: string;
  serviceCidr?: string;
  hostCount?: number;
  updatedAt?: string;
  nodeSummary?: string;
  openIssues?: number;
  vms: Vm[];
  connection?: Record<string, ApiRecord>;
  discovery?: Record<string, ApiRecord>;
  hostStatus?: Record<string, ApiRecord>;
  executionLog?: LogEntry[];
  validation?: ValidationCheck[];
  pendingApproval?: ApiRecord;
  provisioned?: boolean;
  provisionedVMs?: string[];
  healthCheckedAt?: string | null;
  healthMonitor?: boolean;
}

export interface ProjectsData {
  projects: Project[];
  stats: {
    total?: number;
    completed?: number;
    inProgress?: number;
    issues?: number;
    byType: Record<string, number>;
  };
}

export interface FormField extends ApiRecord {
  key: string;
  portKey: string;
  label?: string;
  type?: string;
  default?: unknown;
  placeholder?: string;
  showIf?: string;
  required?: boolean;
  min?: number;
  max?: number;
  options?: string[];
  help?: string;
  extra?: FormField[];
  portLabel?: string;
}

export interface SoftwareEntry extends ApiRecord {
  id: string;
  label: string;
  description?: string;
  special?: boolean;
  os?: string[];
  fields?: FormField[];
  windowsFields?: FormField[];
}

export interface InstallCatalog {
  software: SoftwareEntry[];
  publicBaseUrl: string;
}

export interface Installation extends ApiRecord {
  software: string;
  meta: ApiRecord;
  ports: ApiRecord[];
  uninstallable?: boolean;
  solution?: ApiRecord;
  /** Browser links to verify web software (Tomcat, WildFly, NGINX, Harbor, IIS). */
  links?: WebLink[];
}

export interface WebLink {
  label: string;
  url: string;
  note?: string;
}

export interface HostStatusInfo extends ApiRecord {
  reachable?: boolean;
  loading?: boolean;
  error?: string;
  installError?: string;
  connection?: ApiRecord;
  installations?: Installation[];
}

export interface InstallDetails extends ApiRecord {
  root?: string;
  steps?: ApiRecord[];
  history?: ApiRecord[];
  config?: unknown;
  encryptedPreview?: string;
  solution?: ApiRecord;
  logTail?: string[];
  values?: Record<string, unknown>;
  accounts?: Array<{ password?: string }>;
  meta?: ApiRecord;
}

export interface RunState extends ApiRecord {
  lines: string[];
  steps?: string[];
  state: string;
  message?: string;
  finished?: boolean;
}

export interface Holder extends ApiRecord {
  port: number;
  pid: number;
  name?: string;
  user?: string;
  command?: string;
  protected?: boolean;
  protectedReason?: string;
  commands?: string[];
}

export interface PortPromptData extends ApiRecord {
  message?: string;
  reason?: string;
  holderInspectError?: string;
  fields: Array<{ key: string; label: string; value?: string | number; min: number; max: number }>;
  holders?: Holder[];
}

export interface StreamCallbacks {
  onLog?: (entry: LogEntry) => void;
  onStep?: (message: string) => void;
  onStatus?: (status: string) => void;
  onDone?: (project: Project) => void;
  onError?: (message: string, details?: string[]) => void;
}

export interface InstallStreamCallbacks {
  onLog?: (line: string) => void;
  onStep?: (message: string) => void;
  onStatus?: (status: ApiRecord) => void;
  onDone?: (result: ApiRecord) => void;
  onError?: (message: string, details?: string[]) => void;
}

export interface CredentialForm {
  ref: string;
  username: string;
  authType: string;
  domain: string;
  secret: string;
  passphrase: string;
  clearPassphrase: boolean;
}
