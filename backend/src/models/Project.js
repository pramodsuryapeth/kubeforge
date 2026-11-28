const mongoose = require('mongoose');

const VMSchema = new mongoose.Schema({
  name: { type: String, required: true },
  ip: { type: String, required: true },
  credentialRef: { type: String, required: true },
  username: String,
  // 'Host' = a plain host in a Software project, 'DC'/'Worker' = Kerberos hosts.
  // Kubernetes nodes keep 'Control Plane'/'Worker'.
  role: { type: String, enum: ['Control Plane', 'Worker', 'Host', 'DC'], default: 'Host' },
  port: { type: Number, default: 22 },
  os: { type: String, enum: ['linux', 'windows'], default: 'linux' },
  // Windows VMs are driven over WinRM (port = WinRM port, 5986 for HTTPS / 5985 for HTTP)
  winrmHttps: { type: Boolean, default: true },
  winrmVerifyTls: { type: Boolean, default: false },
  // Compact, bounded record of verified AI repairs shown in the host drawer.
  // Never stores stdout, secrets or full command output — see repairHarness.js.
  repairHistory: { type: [mongoose.Schema.Types.Mixed], default: [] },
}, { _id: false });

const ProjectSchema = new mongoose.Schema(
  {
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    // kubernetes = cluster setup, kerberos = domain controller + workers, software = install software on many hosts
    type: { type: String, enum: ['kubernetes', 'kerberos', 'software'], default: 'kubernetes', index: true },
    name: { type: String, required: true },
    description: String,
    environment: { type: String, default: 'On-Premise' },
    tags: { type: [String], default: [] },
    kubernetesVersion: String,
    provisioningMethod: { type: String, enum: ['RKE2', 'kubeadm', 'Kubespray'], required() { return this.type === 'kubernetes'; } },
    cni: String,
    podCidr: String,
    serviceCidr: String,
    aiModel: { type: String, default: 'KubeForge AI' },
    vms: { type: [VMSchema], default: [] },

    // Opt-in: when true, even RISKY fixes apply automatically (still
    // through the same bounded-retry path, still fully logged) instead
    // of pausing for a human click. Off by default — this is a
    // per-project choice the user makes explicitly at creation time, not
    // a silent global change, because one of the things it can auto-apply
    // is destructive (wiping leftover cluster data).
    autoApproveRisky: { type: Boolean, default: false },

    // 'Draft' -> 'Connected' -> 'Discovered' -> 'Setting Up' -> 'Awaiting Approval' -> 'Ready' | 'Failed'
    status: { type: String, default: 'Draft' },

    // Live/derived state — Mixed because shapes come from the discovery/AI/provisioning
    // engines rather than being modeled field-by-field here.
    connection: { type: mongoose.Schema.Types.Mixed, default: {} },
    // Host install status captured during Check Connection. Stored per project so opening a project
    // never contacts its machines; a host shared by two projects gets a separate record in each.
    hostStatus: { type: mongoose.Schema.Types.Mixed, default: {} },
    discovery: { type: mongoose.Schema.Types.Mixed, default: {} },
    desiredState: { type: mongoose.Schema.Types.Mixed, default: null },
    issues: { type: [mongoose.Schema.Types.Mixed], default: [] },

    // Every command actually executed against a VM (remediation or provisioning),
    // each with its paired rollback command where one exists — this is the
    // "backup" that makes Rollback possible.
    executionLog: { type: [mongoose.Schema.Types.Mixed], default: [] },

    validation: { type: [mongoose.Schema.Types.Mixed], default: [] },
    pendingApproval: { type: mongoose.Schema.Types.Mixed, default: null },
    provisioned: { type: Boolean, default: false },
    provisionedVMs: { type: [String], default: [] },

    // Kerberos details captured when the project is created (domain, NetBIOS, backend URL and the
    // encrypted DSRM password). The wizard merges these into its session record when it starts.
    kerberosSetup: { type: mongoose.Schema.Types.Mixed, default: null },

    // Small Kerberos session record (DC, workers, domain, encrypted DSRM password). Install scripts and
    // their on-host state stay under /opt/kubeforge/; the UI reads a project-scoped copy in hostStatus.
    kerberos: { type: mongoose.Schema.Types.Mixed, default: null },

    createdBy: { type: String, default: 'Demo User' },
  },
  {
    timestamps: true,
    toJSON: {
      virtuals: true,
      // never send the encrypted DSRM password blob to the browser
      transform: (doc, ret) => {
        if (ret.kerberos) { const { dsrm, ...rest } = ret.kerberos; ret.kerberos = rest; } // eslint-disable-line no-unused-vars
        // Same rule for the creation-time setup: the browser may know a password was saved, never the ciphertext.
        if (ret.kerberosSetup) {
          const { dsrm, ...rest } = ret.kerberosSetup; // eslint-disable-line no-unused-vars
          ret.kerberosSetup = { ...rest, dsrmSaved: Boolean(dsrm) };
        }
        // credential refs are stored namespaced per user ("<userId>:<ref>"); the browser only ever sees the plain ref
        if (Array.isArray(ret.vms)) ret.vms = ret.vms.map((v) => ({ ...v, credentialRef: String(v.credentialRef).replace(/^[a-f0-9]{24}:/, '') }));
        delete ret.owner;
        return ret;
      },
    },
    toObject: { virtuals: true },
  },
);

module.exports = mongoose.model('Project', ProjectSchema);
