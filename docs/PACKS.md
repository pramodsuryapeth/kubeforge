# Writing a RepairMind pack

A pack teaches RepairMind one domain. It is data only: no Python.

```
packs/<name>/
  pack.json            identity, context fields, safety policy, prompt persona
  kb/*.json            knowledge entries, loaded in file-name order
  kb/procedures/*.json optional investigate -> targeted fix -> verify overlays
  eval/golden_set.json optional, strongly recommended
```

`kb_dir` and `eval_dir` in pack.json can point elsewhere (the kubeforge pack
uses `kb/v1`). Packs are found in `PACKS_DIR` (default `./packs`).

## pack.json

```jsonc
{
  "name": "databases",                 // [a-z0-9_-], used in requests ("pack": "databases")
  "title": "Database Ops",
  "description": "…",
  "product_name": "Database Ops AI",    // used in user-facing text ("…a known <product_name> pattern")
  "persona": "database operations",    // prompts: "You are the <persona> repair planner"
  "probe_example": "systemctl status postgresql",  // example shown to the model for probes
  "kb_dir": "kb",
  "eval_dir": "eval",
  "platforms": ["linux"],              // allowed values of an entry's "os"
  "store_prefix": "pack-databases-",   // default; "" = plain data-file names

  "context": {
    "fields": ["engine", "version", "stage"],   // tags on entries + request context keys
    "learning_fields": ["engine", "version"],   // part of the experience-memory key (default: fields)
    "gap_fields": ["engine", "stage"],          // reasoning flags unconfirmed context (default: fields)
    "boundary_field": "engine",                 // HARD filter: a redis request never gets postgresql fixes
    "boundary_companions": [                    // optional extra allowed values
      {"allow": "kerberos", "when_text": "kerberos",
       "in_fields": ["method", "stage", "software"], "or_boundary_equals": ["active directory"]}
    ]
  },

  "safety": {                          // what a model-written fix/probe may touch
    "linux_services": ["postgresql", "redis-server"],   // systemctl restart|start|enable|reload <service>
    "windows_services": ["w3svc"],                     // Start/Restart/Set-Service
    "windows_service_patterns": ["tomcat-[a-z0-9_.-]{1,32}"],
    "linux_packages": ["libaio1"],                     // apt/dnf/yum install -y, apk add
    "windows_features": ["web-server"],                // Install-WindowsFeature / Enable-WindowsOptionalFeature
    "kernel_modules": [],                              // modprobe
    "sysctls": ["vm.overcommit_memory"],               // sysctl -w key=<digits>
    "path_prefixes": ["/etc/redis/", "/var/lib/redis/"],  // cat/head/tail/stat/ls probes, mkdir/touch/chmod fixes
    "image_pull_tools": [],                            // e.g. ["crictl", "docker"] allows "<tool> pull <image>"
    "extra_probes_linux": ["redis-cli\\s+ping"],       // more read-only probe shapes (full-match regex)
    "extra_probes_windows": []
  }
}
```

Extra probe patterns may use `<path>`, `<name>` and `<namespace>` placeholders
(safe path, DNS-style name, namespace). Every probe still passes the generic
checks: no `; & | > < $ \` ' "`, no secrets, no sensitive paths, no `..`.

The safety policy only limits what the **local model** may write. Commands in
your own KB entries are reviewed by you and gated by the caller's approval
flow (risk level, confidence); keep `risk_level` honest.

## Knowledge entries

```jsonc
{"version": "1", "entries": [{
  "id": "redis-overcommit-warning",                 // [a-z0-9-], unique in the pack
  "title": "Redis background save fails: memory overcommit is disabled",
  "keywords": ["overcommit_memory is set to 0",     // exact error phrases: the strongest signal
               "can't save in background: fork: cannot allocate memory"],
  "root_cause": "…",
  "remediation": [
    {"action": "enable_overcommit", "description": "…",
     "command": "sysctl -w vm.overcommit_memory=1", "rollback": "sysctl -w vm.overcommit_memory=0"}
  ],
  "risk_level": "low",                              // low | medium | high; only low can auto-apply
  "os": "linux",                                    // one of pack.platforms (or a list)
  "engine": ["redis"], "stage": ["runtime"],        // your context fields; leave empty = generic
  "evidence_commands": ["sysctl vm.overcommit_memory"],
  "priority": 1.0                                   // 0.5–1.0; lower for generated variants
}]}
```

Tips that matter for accuracy:

- **Keywords are error phrases, not topics.** Copy them from real logs. Rare,
  specific phrases win; common words ("failed", "gateway", "timeout") are weak
  and can shift other entries' scores.
- **Tag context.** An entry tagged with the boundary field is only offered for
  that value; untagged entries are generic and available everywhere.
- **Write the eval set first**: one case per entry from a real log, plus at least
  one unknown failure that must abstain.

## Check a pack

```bash
PACK=<name> .venv/bin/python scripts/evaluate_golden_set.py
```

Thresholds: top-1 accuracy ≥ 0.9, auto-apply precision 1.0, no false-safe,
no misdiagnosis, no unsafe suggestion, abstains when expected.
Entries are validated at service start; a malformed pack stops the service.
