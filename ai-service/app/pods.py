"""
Why a pod does not run, read from kubectl output: state, events, logs, endpoints and, when present, what the last rollout changed.

Kubernetes prints one symptom ("CrashLoopBackOff") for many causes, so words alone cannot tell them apart. The checks below run
from the most to the least certain sign and return the line that proves each one. The answer is always advice for a person:
high risk and without a command, so nothing here can start an automatic fix.
Kept the same in ai-service/app and repairmind/repairmind.
"""
import re

# id: (title, cause, what to do). {0}, {1} are filled from the evidence.
CAUSES = {
    "pod-configmap-missing": ("ConfigMap is missing", "The pod asks for ConfigMap {0}, which does not exist in its namespace.", "Correct the ConfigMap name in the deployment, or create {0}."),
    "pod-configmap-key-missing": ("ConfigMap key is missing", "ConfigMap {1} has no key {0}.", "Correct the key name in the deployment, or add {0} to {1}."),
    "pod-secret-missing": ("Secret is missing", "The pod asks for Secret {0}, which does not exist in its namespace.", "Correct the Secret name in the deployment, or create {0}."),
    "pod-secret-key-missing": ("Secret key is missing", "Secret {1} has no key {0}.", "Correct the key name in the deployment, or add {0} to {1}."),
    "pod-image-tag-missing": ("Image tag does not exist", "The registry does not have this tag: {0}.", "Set an existing tag; the previous version still worked if this began with a rollout."),
    "pod-image-name-wrong": ("Image name is wrong", "The image name was changed to one that cannot be pulled: {0}.", "Correct the image name in the deployment."),
    "pod-image-not-found": ("Image cannot be found", "The image {0} does not exist, or the registry hides it because no login was sent.", "Check name and tag; for a private image add an imagePullSecret."),
    "pod-image-login": ("Registry refuses the login", "The registry did not accept the credentials for {0}.", "Add or renew the imagePullSecret of the pod."),
    "pod-registry-unreachable": ("Registry cannot be reached", "The node cannot connect to the registry for {0}.", "Check DNS, proxy and firewall from the node to the registry."),
    "pod-registry-rate-limit": ("Registry download limit reached", "The registry limits downloads: {0}.", "Log in to the registry, use a mirror, or wait."),
    "pod-unschedulable": ("No node can take the pod", "The scheduler found no fitting node: {0}", "Free or add resources, or correct the node selector, taint toleration or volume claim named in the message."),
    "pod-volume-not-mounted": ("Volume cannot be mounted", "The node cannot mount a volume of the pod: {0}", "Check the volume, claim and storage driver named in the message."),
    "pod-recovered": ("Pod is healthy again", "The pod restarted {0} time(s) but runs and is ready now.", "Do not change the deployment. Find out what was briefly unavailable if it happens again."),
    "pod-memory-limit-lowered": ("Memory limit was set too low", "The container is killed for using too much memory since its limit was lowered from {0} to {1}.", "Set the limit back to {0}, or to what the program really needs."),
    "pod-memory-leak": ("Memory grows until the pod is killed", "The memory limit did not change, but the program's memory keeps climbing ({0} to {1}) until it is killed.", "Go back to the previous version and have the developers look for a memory leak. A higher limit only delays it."),
    "pod-out-of-memory": ("Pod ran out of memory", "The container was killed for using more memory than its limit{0}.", "Compare its memory use over time with the limit: steady but too high needs a higher limit, always growing is a leak."),
    "pod-startup-probe-too-short": ("Startup probe gives too little time", "Kubernetes restarts the container because it did not answer the startup probe in time.", "Raise failureThreshold or periodSeconds of the startupProbe above the program's real start time."),
    "pod-liveness-probe-kills": ("Liveness probe restarts the pod", "Kubernetes restarts the container because the liveness probe fails, often before the program has started.", "Raise initialDelaySeconds of the livenessProbe or add a startupProbe; check the path and port if it never answers."),
    "pod-dependency-down": ("A service it needs is down", "The program is not at fault: {0}, which it needs, has no running pod or refuses connections.", "Bring {0} back first; this pod then recovers by itself."),
    "pod-readiness-path-wrong": ("Readiness probe asks for a wrong address", "The program runs, but the readiness probe path {0} answers 404.", "Correct httpGet.path of the readinessProbe."),
    "pod-command-not-found": ("Start command does not exist", "The container cannot start its command: {0}", "Correct command/args in the deployment, or the image."),
    "pod-app-crash": ("The program itself crashes", "The program stops with its own error: {0}", "Go back to the previous version if this began with a rollout, and give the developers this error."),
}
_POD_OUTPUT = re.compile(r"CrashLoopBackOff|ImagePullBackOff|ErrImagePull|CreateContainerConfigError|CreateContainerError|OOMKilled|FailedScheduling|FailedMount"
                         r"|Back-off restarting failed container|(?:Startup|Liveness|Readiness) probe failed|Restart Count:|failed (?:startup|liveness) probe")
_UNIT = {"": 1, "k": 1e3, "m": 1e6, "g": 1e9, "ki": 2 ** 10, "mi": 2 ** 20, "gi": 2 ** 30}


def _bytes(text: str) -> float:
    m = re.fullmatch(r"([\d.]+)\s*([KMG]?i?)", text.strip(), re.I)
    return float(m.group(1)) * _UNIT.get(m.group(2).lower(), 1) if m else 0.0


def _line(text: str, pattern: str):
    """(match, its whole line) of the LAST occurrence: kubectl prints the newest events and logs last."""
    found = list(re.finditer(pattern, text, re.M))
    if not found:
        return None, ""
    m = found[-1]
    end = text.find("\n", m.end())
    return m, re.sub(r"\s+", " ", text[text.rfind("\n", 0, m.start()) + 1:end if end >= 0 else None]).strip()[:300]


def _change(text: str, field: str):
    """(before, after) when a rollout diff line for this field is in the evidence."""
    m, line = _line(text, rf"{field}\S*:\s*(\S+)\s*->\s*(\S+)")
    return (m.group(1), m.group(2), line) if m else None


def _versions(text: str) -> str:
    """The REVISION/IMAGE/MEMORY table of ReplicaSets that the backend collects, as "field: before -> after" lines."""
    m = re.search(r"(?m)^REVISION[ \t]+OWNER[ \t]+IMAGE[ \t]+MEMORY[ \t]*\n((?:\d+[ \t]+\S+[ \t]+\S+[ \t]+\S+[ \t]*\n?)+)", text)
    if not m:
        return ""
    rows = sorted((r.split() for r in m.group(1).strip().splitlines()), key=lambda r: int(r[0]))
    pod = re.search(r"(?m)^(?:Name|Pod):\s+(\S+)", text)
    if pod:
        rows = [r for r in rows if pod.group(1).startswith(r[1] + "-")]
    if len(rows) < 2 or rows[-1][1] != rows[-2][1]:
        return ""
    old, new = rows[-2], rows[-1]
    names = (("spec.image", 2), ("resources.limits.memory", 3))
    return "\n" + "\n".join(f"{n}: {old[i]} -> {new[i]}" for n, i in names if old[i] != new[i])


def _growing(text: str):
    """(low, high) when the newest pod's memory climbs again and again under an unchanged limit; needs samples over time."""
    blocks = re.split(r"(?m)^pod ", text)[1:]
    rows = [re.findall(r"(?m)^\s*[+-]\d+m\d+s\s+([\d.]+[KMG]i|-)\s+([\d.]+[KMG]i|-)", b) for b in blocks]
    limits = {limit for r in rows for _, limit in r if limit != "-"}
    used = [_bytes(x) for x, _ in rows[-1] if x != "-"] if rows else []
    if len(used) >= 3 and len(limits) <= 1 and max(used) >= 1.5 * min(used):
        return f"{min(used) / 2 ** 20:.0f}Mi", f"{max(used) / 2 ** 20:.0f}Mi"
    return None


def read(evidence) -> dict | None:
    """{"id", "values", "proof"} or None when the output is not about a pod or proves nothing."""
    items = [(str(e.get("command") or ""), f"{e.get('stdout') or ''}\n{e.get('stderr') or ''}") for e in evidence or [] if isinstance(e, dict)]
    text = "\n".join(t for _, t in items)
    if not _POD_OUTPUT.search(text):
        return None
    text += _versions(text)

    def found(cause, proof, *values):
        return {"id": cause, "proof": [p for p in proof if p], "values": values}

    # 1. The kubelet names the missing object itself.
    for kind in ("configmap", "secret"):
        m, line = _line(text, rf"(?i)couldn't find key (\S+) in {kind} (\S+)")
        if m:
            return found(f"pod-{kind}-key-missing", [line], m.group(1), m.group(2))
        m, line = _line(text, rf'(?i)\b{kind} "([^"]+)" not found')
        if m:
            return found("pod-volume-not-mounted" if "MountVolume" in line and "references" in line else f"pod-{kind}-missing", [line], m.group(1))

    # 2. The image: what the registry answered, and which part of the reference changed.
    m, line = _line(text, r'(?i)(?:failed to pull image|back-off pulling image) "([^"]+)".*')
    if m:
        image = m.group(1)
        why, proof = _line(text, r"(?i).*(?:failed to (?:pull|resolve)|error response from daemon).*")
        why = why.group(0).lower() if why else line.lower()
        if re.search(r"toomanyrequests|rate limit", why):
            return found("pod-registry-rate-limit", [proof], image)
        if re.search(r"no such host|i/o timeout|connection refused|deadline exceeded|no route to host|tls:|x509", why):
            return found("pod-registry-unreachable", [proof], image)
        moved = _change(text, r"\.image")
        if moved:
            before, after = (re.match(r"(.+?)(?::([^/:]+))?$", x.split("@")[0]).groups() for x in moved[:2])
            if before[0] != after[0]:
                return found("pod-image-name-wrong", [proof or line, moved[2]], image)
            if before[1] != after[1]:
                return found("pod-image-tag-missing", [proof or line, moved[2]], image)
        if re.search(r"manifest unknown|: not found|manifest for .* not found", why):
            return found("pod-image-tag-missing", [proof], image)
        if re.search(r"unauthorized|authentication required|no basic auth|403 forbidden", why):
            return found("pod-image-login", [proof], image)
        return found("pod-image-not-found", [proof or line], image)

    # 3. It never reached a node, or the node cannot prepare it.
    m, line = _line(text, r"FailedScheduling\b.*?(\d+/\d+ nodes are available.*)")
    if m:
        return found("pod-unschedulable", [line], m.group(1)[:200])
    m, line = _line(text, r"FailedMount\b.*?((?:MountVolume|Unable to attach).*)")
    if m:
        return found("pod-volume-not-mounted", [line], m.group(1)[:200])
    m, line = _line(text, r"(exec: .*(?:not found|no such file or directory|permission denied).*)")
    if m:
        return found("pod-command-not-found", [line], m.group(1)[:200])

    # 4. Everything is ready now: the trouble is over.
    ready = [x.lower() for x in re.findall(r"(?m)^\s+Ready:\s+(\w+)\s*$", text)]
    restarts = [int(x) for x in re.findall(r"Restart Count:\s*(\d+)", text)]
    if ready and set(ready) == {"true"} and sum(restarts) and not re.search(r"(?i)reason[=:]\s*CrashLoopBackOff|OOMKilled", text):
        return found("pod-recovered", [_line(text, r"^\s+Ready:\s+[Tt]rue")[1], _line(text, r"Restart Count:")[1]], sum(restarts))

    # 5. Killed by the system: memory, then probes.
    m, line = _line(text, r"OOMKilled")
    if m:
        limit = _change(text, r"limits\.memory")
        if limit and _bytes(limit[1]) < _bytes(limit[0]):
            return found("pod-memory-limit-lowered", [line, limit[2]], limit[0], limit[1])
        grown = _growing(text)
        if grown:
            return found("pod-memory-leak", [line, f"memory climbs from {grown[0]} to {grown[1]} under the same limit"], *grown)
        size = re.search(r"(?s)Limits:.{0,80}?memory:\s*(\S+)", text)
        return found("pod-out-of-memory", [line], f" of {size.group(1)}" if size else "")
    down = _dependency(items, text)
    for probe, cause in (("startup", "pod-startup-probe-too-short"), ("liveness", "pod-liveness-probe-kills")):
        m, line = _line(text, rf"failed {probe} probe, will be restarted")
        if m and not (down and probe == "liveness"):
            return found(cause, [line, (_change(text, f"{probe}Probe") or ("", "", ""))[2]])

    # 6. The program ran: did something it needs fail, or did it fail itself?
    if down:
        return found("pod-dependency-down", down[1], down[0])
    m, line = _line(text, r"Readiness probe failed: HTTP probe failed with statuscode: 404")
    if m:
        path, asked = _line(text, r'Readiness probe failed: Get "https?://[^/"]+(/[^"]*)"')
        moved = _change(text, r"readinessProbe\.httpGet\.path")
        return found("pod-readiness-path-wrong", [line, moved[2] if moved else asked], moved[1] if moved else path.group(1) if path else "of the probe")
    if re.search(r"CrashLoopBackOff|Back-off restarting failed container", text):
        m, line = _line(text, r"^\s*(?:panic: .+|fatal error: .+|Exception in thread .+|[\w.]*(?:Error|Exception)\b: .+)")
        if m:
            return found("pod-app-crash", [line], line[:160])
    return None


def _dependency(items: list, text: str):
    """(name, proof): a service without ready pods that the program's own log complains about, or that keeps it unready."""
    empty = {}
    for _, out in items:
        for m in re.finditer(r"(?m)^(?:[a-z0-9-]+[ \t]+)?([a-z0-9][a-z0-9.-]*)[ \t]+<none>[ \t]+\d+[smhd]\S*[ \t]*$", out):
            if re.search(r"ENDPOINTS", out):
                empty[m.group(1)] = m.group(0).strip()
    # Text or JSON logs: the address may stand before or after the error.
    logs = []
    for line in text.splitlines():
        if re.search(r"(?i)refused|timed? ?out|unreachable|no such host|check failed|reset by peer|unavailable", line) and not re.search(r"(?i)probe (failed|errored)", line):
            for name in re.findall(r"(?<![\w./-])([a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*):\d{2,5}\b", line):
                logs.append((name, re.sub(r"\s+", " ", line).strip()[:300]))
    for name, line in reversed(logs):
        if name.split(".")[0] in empty:
            return name, [line, f"endpoints: {empty[name.split('.')[0]]}"]
    if empty and "HTTP probe failed with statuscode: 503" in text:
        name = next(iter(empty))
        return name, [_line(text, "HTTP probe failed with statuscode: 503")[1], f"endpoints: {empty[name]}"]
    checked = any("ENDPOINTS" in out for _, out in items)
    return (logs[-1][0], [logs[-1][1]]) if logs and not checked else None


def answer(finding: dict) -> dict:
    """The finding in the form diagnose() returns."""
    title, cause, todo = (t.format(*finding["values"]) for t in CAUSES[finding["id"]])
    signals = [f"evidence: {p}" for p in finding["proof"]]
    return {
        "root_cause": cause,
        "explanation": f'{title}. Read from the pod: ' + "; ".join(finding["proof"]) + ".",
        "remediation_plan": [{"action": "manual_review", "description": todo, "command": None, "rollback": None}],
        "confidence": 0.9, "risk_level": "high", "matched_knowledge": [title], "matched_ids": [finding["id"]], "matched_id": finding["id"],
        "scores": [0.9], "signals": signals, "planner": "pod-reader", "planner_note": "advice only", "abstained": False, "case_matches": [],
    }
