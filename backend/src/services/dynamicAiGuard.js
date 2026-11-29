/**
 * Guard rails for the optional free-form local-SLM path.
 *
 * The local model is allowed to WRITE probe and fix commands in this mode, but
 * its output is untrusted. Nothing here executes anything: this module only
 * decides whether a proposed command may be handed to the collector (probes)
 * or to the existing Safety Engine (fixes). A command rejected here always
 * falls back to the deterministic catalogue/playbook path.
 *
 * Keep these rules deliberately narrow. Unknown commands are not "probably
 * fine" — they wait for a human who sees the exact command.
 */
const MAX_PROBE_LENGTH = 240;
const MAX_FIX_LENGTH = 400;

const SHELL_META = /[;><`|]|\|\||&&|\$\(|[\r\n]/;
const SECRET_MATERIAL = /(-----BEGIN [A-Z ]*PRIVATE KEY-----)|((password|passwd|token|api[_-]?key|secret|access[_-]?key)\s*[=:]\s*['"]?[^\s'"]{6,})/i;
const SENSITIVE_PATH = /(credential|secret|password|token|\.env\b|\.aws\/|\.kube\/config|shadow|id_rsa|private[_-]?key)/i;

const PROBE_MUTATING = [
  /\b(rm|rmdir|del|remove-item|remove|unlink|kill|killall|pkill|mkfs|dd|chmod|chown|chgrp|mv|cp|tee|truncate|shutdown|reboot|halt|poweroff)\b/i,
  /\b(stop|restart|start|set|new|install|uninstall|enable|disable)-/i,
  /\b(git\s+(push|reset|clean)|kubectl\s+(delete|apply|patch|edit|rollout|drain|cordon|uncordon|taint|label)|docker\s+(rm|stop|kill|prune)|crictl\s+(rmp|rmi|stop))\b/i,
  /(-delete|-exec|-ok)\b/i,
];

// Fix commands are mutating by definition; only irreversible patterns are
// rejected here. The reversibility decision comes from FIX_ALLOW below.
const FIX_DESTRUCTIVE = [
  /\b(rm|rmdir|del|remove-item|unlink|mkfs|dd|shutdown|reboot|halt|poweroff|truncate)\b/i,
  /\b(kill|killall|pkill)\b/i,
  /(-delete|-exec|-ok|-Recurse)\b/i,
];

const READ_ONLY_LINUX = [
  /^(uname|date|id|df|du|uptime|free|whoami)\b/i,
  /^(ip|ifconfig|route|ss|netstat|getent|host|dig|nslookup)\b/i,
  /^(cat|head|tail|ls|stat|find|grep|wc|sort|uniq)\b/i,
  /^(ps|lsof|mount|lsblk|lsmod|fdisk\s+-l)\b/i,
  /^systemctl\s+(--failed|is-active|is-enabled|status|list-units|list-daemons|show|cat)\b/i,
  /^journalctl\b/i,
  /^kubectl\s+(get|describe|logs|explain|api-resources|version|top|config\s+view)\b/i,
  /^crictl\s+(ps|images|logs|info|inspect)\b/i,
  /^docker\s+(ps|images|info|logs|version|inspect)\b/i,
  /^apt-cache\b/i,
  /^(dpkg|dpkg-query|rpm)\b/i,
  /^(dnf|yum)\s+repolist\b/i,
  /^apk\s+info\b/i,
  /^timedatectl\b|^chronyc\b|^ntpstat\b/i,
  /^sysctl\b(?!\s+-w\b)/i,
  /^openssl\s+(x509|version|s_client)\b/i,
];

const READ_ONLY_WINDOWS = [
  /^get-[a-z0-9]+/i,
  /^test-(netconnection|path|networkconnection|networkpath)\b/i,
  /^(whoami|\$PSVersionTable|Get-Date|Get-ExecutionPolicy)\b/i,
];

// Reversible operations only. Anything not on this list needs a human.
const FIX_ALLOW = [
  /^systemctl\s+(restart|try-restart|reload|start|enable)\s+[a-z0-9@_.\\-]+$/i,
  /^(swapoff|swapon)\s+-a$/i,
  /^modprobe\s+[a-z0-9_-]+$/i,
  /^(apt-get|apt)\s+install\s+-y\s+[a-z0-9+._-]+(?:\s+[a-z0-9+._-]+)*$/i,
  /^(dnf|yum)\s+install\s+-y\s+[a-z0-9+._-]+(?:\s+[a-z0-9+._-]+)*$/i,
  /^apk\s+add\s+[a-z0-9+._-]+(?:\s+[a-z0-9+._-]+)*$/i,
  /^sysctl\s+-w\s+(net\.ipv4\.ip_forward|net\.bridge\.bridge-nf-call-iptables|net\.bridge\.bridge-nf-call-ip6tables|vm\.swappiness)=\d+$/i,
  /^mkdir\s+-p\s+\/[a-z0-9_/.-]+$/i,
  /^touch\s+\/[a-z0-9_/.-]+$/i,
  /^chmod\s+[0-7]{3,4}\s+\/[a-z0-9_/.-]+$/i,
  /^chown\s+[a-z0-9_-]+(?::[a-z0-9_-]+)?\s+\/[a-z0-9_/.-]+$/i,
  /^kubectl\s+(apply|label|annotate|uncordon|taint)\b/i,
  /^(crictl|docker)\s+pull\s+[a-z0-9./_-]+(?::[a-z0-9._-]+)?$/i,
  /^(curl|wget)\s+\S+\s+(?:-o|--output|-O)\s+\/[a-z0-9_/.-]+$/i,
  /^Start-Service\s+[A-Za-z0-9_-]+$/i,
  /^Restart-Service\s+[A-Za-z0-9_-]+$/i,
  /^Set-ExecutionPolicy\s+-Scope\s+Process\b/i,
  /^Install-WindowsFeature\b/i,
  /^New-Item\s+-ItemType\s+Directory\b/i,
];

function asCommand(value, limit) {
  const text = String(value === undefined || value === null ? '' : value).trim();
  return text && text.length <= limit ? text : '';
}

function containsSecretMaterial(command) {
  return SECRET_MATERIAL.test(String(command || ''));
}

/** Only read-only, bounded, non-chained commands may be collected as probes. */
function isReadOnlyCommand(command, os = 'linux') {
  const text = asCommand(command, MAX_PROBE_LENGTH);
  if (!text) return false;
  if (SHELL_META.test(text) || SECRET_MATERIAL.test(text) || SENSITIVE_PATH.test(text)) return false;
  if (PROBE_MUTATING.some((pattern) => pattern.test(text))) return false;
  const allowed = os === 'windows' ? READ_ONLY_WINDOWS : READ_ONLY_LINUX;
  return allowed.some((pattern) => pattern.test(text));
}

/** Validates a SLM probe list and caps it to the harness budget. */
function validProbeCommands(value, os = 'linux', limit = 2) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const chosen = [];
  for (const candidate of value) {
    const command = asCommand(candidate, MAX_PROBE_LENGTH);
    if (!command || seen.has(command) || !isReadOnlyCommand(command, os)) continue; // eslint-disable-line no-continue
    seen.add(command);
    chosen.push(command);
    if (chosen.length >= limit) break;
  }
  return chosen;
}

/** Free-form fix commands must be reversible, chained-free and secret-free. */
function isAllowlistedDynamicCommand(command) {
  const text = asCommand(command, MAX_FIX_LENGTH);
  if (!text) return false;
  if (SHELL_META.test(text) || SECRET_MATERIAL.test(text) || SENSITIVE_PATH.test(text)) return false;
  if (FIX_DESTRUCTIVE.some((pattern) => pattern.test(text))) return false;
  return FIX_ALLOW.some((pattern) => pattern.test(text));
}

module.exports = {
  MAX_PROBE_LENGTH,
  MAX_FIX_LENGTH,
  containsSecretMaterial,
  isReadOnlyCommand,
  validProbeCommands,
  isAllowlistedDynamicCommand,
};
