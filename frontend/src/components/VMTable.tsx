import { Plus, Trash2 } from 'lucide-react';
import { Link } from 'react-router-dom';

const ROLE_OPTIONS = ['Control Plane', 'Worker'];

function emptyVM(defaultCredentialRef: any, roles: any, simple: any) {
  return { name: '', ip: '', credentialRef: defaultCredentialRef || '', username: '', role: roles ? roles[0] : (simple ? 'Host' : 'Worker'), os: 'linux', port: 22, winrmHttps: true };
}

/**
 * `simple` renders a Software/Kerberos host table. `roles` (e.g. Worker/DC for Kerberos) adds a role
 * column; choosing DC also switches that row to Windows/WinRM so it can actually be a domain controller.
 */
export default function VMTable({ vms, onChange, credentialOptions, simple = false, roles = null }: any) {
  const updateRow = (index: any, field: any, value: any) => {
    const next = vms.slice();
    next[index] = { ...next[index], [field]: value };
    if (field === 'credentialRef') {
      const cred = credentialOptions.find((c: any) => c.ref === value);
      if (cred) {
        next[index].username = cred.username;
        if (cred.authType === 'windows-password') {
          next[index].os = 'windows'; next[index].port = 5986;
          if (roles?.includes('DC')) next[index].role = 'DC';
        }
      }
    }
    onChange(next);
  };

  const changeRole = (index: any, role: any) => {
    const next = vms.slice();
    const current = next[index];
    const patch = { role };
    if (roles && roles.includes('DC')) {
      if (role === 'DC') Object.assign(patch, { os: 'windows', port: 5986, winrmHttps: true });
      else if (current.role === 'DC') Object.assign(patch, { os: 'linux', port: 22, winrmHttps: true });
    }
    next[index] = { ...current, ...patch };
    onChange(next);
  };

  const addRow = () => onChange([...vms, emptyVM(credentialOptions[0]?.ref, roles, simple)]);
  const removeRow = (index: any) => onChange(vms.filter((_: any, i: any) => i !== index));

  if (credentialOptions.length === 0) {
    return (
      <p className="rounded-lg border border-dashed border-amber-300 bg-amber-50 px-4 py-4 text-sm text-amber-800">
        No Vault credentials registered yet. <Link to="/vault" className="font-medium underline">Add one on the Vault page</Link> before adding {simple ? 'hosts' : 'VMs'}.
      </p>
    );
  }

  return (
    <div>
      <div className="overflow-x-auto rounded-lg border border-gray-200">
        <table className="min-w-full divide-y divide-gray-200 text-sm">
          <thead className="bg-gray-50">
            <tr>
              <th className="px-3 py-2 text-left font-medium text-gray-500">{simple ? 'Host Name' : 'VM Name'}</th>
              <th className="px-3 py-2 text-left font-medium text-gray-500" title="Cloud VMs: the public IP KubeForge connects to, plus the optional private IP the nodes use between themselves">IP Address <span className="font-normal text-gray-400">/ private IP</span></th>
              <th className="px-3 py-2 text-left font-medium text-gray-500">Vault Credential</th>
              <th className="px-3 py-2 text-left font-medium text-gray-500">Username</th>
              {(roles || !simple) && <th className="px-3 py-2 text-left font-medium text-gray-500">Role</th>}
              <th className="px-3 py-2 text-left font-medium text-gray-500">OS</th>
              <th className="px-3 py-2 text-left font-medium text-gray-500">SSH / WinRM port</th>
              <th className="px-3 py-2" />
            </tr>
          </thead>
          <tbody className="divide-y divide-gray-100 bg-white">
            {vms.map((vm: any, index: any) => (
              <tr key={index}>
                <td className="px-3 py-2">
                  <input
                    value={vm.name}
                    onChange={(e) => updateRow(index, 'name', e.target.value)}
                    placeholder={simple ? 'web-01' : 'control-plane-01'}
                    className="w-32 rounded-md border border-gray-300 px-2 py-1.5 text-sm focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
                  />
                </td>
                <td className="px-3 py-2">
                  <input
                    value={vm.ip}
                    onChange={(e) => updateRow(index, 'ip', e.target.value)}
                    placeholder="10.0.0.11"
                    className="w-36 rounded-md border border-gray-300 px-2 py-1.5 text-sm focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
                  />
                  <input
                    value={vm.privateIp || ''}
                    onChange={(e) => updateRow(index, 'privateIp', e.target.value)}
                    placeholder="Private IP (cloud, optional)"
                    aria-label="Private IP for cloud VMs (optional)"
                    title="AWS / Azure: leave empty and discovery finds it, or enter the VM's private IP"
                    className="mt-1 block w-36 rounded-md border border-dashed border-gray-300 px-2 py-1 text-xs focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
                  />
                </td>
                <td className="px-3 py-2">
                  <select
                    value={vm.credentialRef}
                    onChange={(e) => updateRow(index, 'credentialRef', e.target.value)}
                    className="rounded-md border border-gray-300 px-2 py-1.5 text-sm focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
                  >
                    {credentialOptions.map((c: any) => (
                      <option key={c.ref} value={c.ref}>{c.ref}</option>
                    ))}
                  </select>
                </td>
                <td className="px-3 py-2 text-gray-500">{vm.username}</td>
                {(roles || !simple) && (
                  <td className="px-3 py-2">
                    <select
                      value={vm.role || (roles ? roles[0] : 'Worker')}
                      onChange={(e) => changeRole(index, e.target.value)}
                      aria-label="Host role"
                      className="rounded-md border border-gray-300 px-2 py-1.5 text-sm focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
                    >
                      {(roles || ROLE_OPTIONS).map((r: any) => (
                        <option key={r} value={r}>{r}</option>
                      ))}
                    </select>
                  </td>
                )}
                <td className="px-3 py-2">
                  <select
                    value={vm.os || 'linux'}
                    onChange={(e) => {
                      const os = e.target.value;
                      onChange(vms.map((r: any, i: any) => {
                        if (i !== index) return r;
                        const role = roles?.includes('DC') ? (os === 'windows' ? 'DC' : 'Worker') : r.role;
                        return { ...r, os, role, port: os === 'windows' ? 5986 : 22, winrmHttps: true };
                      }));
                    }}
                    className="rounded-md border border-gray-300 px-2 py-1.5 text-sm focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
                  >
                    <option value="linux">Linux</option>
                    <option value="windows">Windows</option>
                  </select>
                </td>
                <td className="px-3 py-2">
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      value={vm.port ?? (vm.os === 'windows' ? 5986 : 22)}
                      onChange={(e) => updateRow(index, 'port', Number(e.target.value))}
                      title={vm.os === 'windows' ? 'WinRM port (5986 HTTPS, 5985 HTTP)' : 'SSH port'}
                      className="w-20 rounded-md border border-gray-300 px-2 py-1.5 text-sm focus:border-brand-500 focus:outline-none focus:ring-1 focus:ring-brand-500"
                    />
                    {vm.os === 'windows' && (
                      <label className="flex items-center gap-1 text-xs text-gray-500" title="Use HTTPS for WinRM (recommended)">
                        <input type="checkbox" checked={vm.winrmHttps !== false} onChange={(e) => updateRow(index, 'winrmHttps', e.target.checked)} /> TLS
                      </label>
                    )}
                  </div>
                </td>
                <td className="px-3 py-2 text-right">
                  <button
                    type="button"
                    onClick={() => removeRow(index)}
                    disabled={!simple && vms.length <= 1}
                    className="rounded p-1.5 text-gray-400 hover:bg-red-50 hover:text-red-600 disabled:cursor-not-allowed disabled:opacity-30"
                    aria-label={simple ? 'Remove host' : 'Remove VM'}
                  >
                    <Trash2 size={15} />
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <button
        type="button"
        onClick={addRow}
        className="mt-3 inline-flex items-center gap-1.5 text-sm font-medium text-brand-600 hover:text-brand-700"
      >
        <Plus size={15} /> Add {simple ? 'Host' : 'VM'}
      </button>

      {roles?.includes('DC') && (
        <p className="mt-3 rounded-md bg-lavender-100 p-2.5 text-xs text-mocha-800">
          Choose <b>DC</b> for the Windows domain controller (set to WinRM automatically) and <b>Worker</b> for the Linux hosts. Only DC-role hosts appear in the domain controller dropdown later.
        </p>
      )}
      <p className="mt-3 flex items-start gap-1.5 rounded-md bg-gray-50 p-2.5 text-xs text-gray-500">
        Credentials are encrypted in Vault (AES-256-GCM). Secrets are never saved in the project database.
      </p>
    </div>
  );
}
