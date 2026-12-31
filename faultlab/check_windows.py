#!/usr/bin/env python3
"""
Checks every Windows command KubeForge ships against the commands, parameters and .NET members that
exist on real Windows Servers. Nothing is executed: the commands are parsed in one offline container.

Dictionary: the compatibility profiles of PSScriptAnalyzer (see powershell.Dockerfile), recorded on
Windows Server 2016 and 2019 with Windows PowerShell 5.1. There is no profile for Server 2022.

    python3 check_windows.py              # everything; writes results/windows.json; exit 1 on problems
    python3 check_windows.py --selftest   # proves that right and wrong commands get the right answer

It cannot prove that a fix works: missing mandatory parameters, values (service, feature, WMI class, registry names), properties of
returned objects, arguments of programs and commands built at run time are not checked.
"""
import argparse
import json
import re
import subprocess
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent
IMAGE = "kf-faultlab:powershell"
DOCS = "https://learn.microsoft.com/"
SOURCES = (  # folders and files that hold Windows commands
    REPO / "ai-service/kb/v1",
    REPO / "backend/scripts/windows",
    REPO / "backend/src/services/evidenceCatalog.ts",
    REPO / "backend/src/services/failureInvestigator.ts",  # the evidence that is really run over WinRM
)

# Real commands that the profiles cannot know, each confirmed in the linked documentation.
# "params" lists the confirmed parameters: any other one is still reported. None = a program, arguments unchecked.
_WEB = {"why": "module WebAdministration, installed with IIS (Web-Scripting-Tools)"}
_WEB_DOC = DOCS + "powershell/module/webadministration/"
CONFIRMED = {
    "get-website": {**_WEB, "doc": _WEB_DOC + "get-website", "params": ["Name"]},
    "new-website": {**_WEB, "doc": _WEB_DOC + "new-website",
                    "params": ["ApplicationPool", "Force", "HostHeader", "Id", "IPAddress", "Name", "PhysicalPath", "Port", "Ssl", "SslFlags"]},
    "start-website": {**_WEB, "doc": _WEB_DOC + "start-website", "params": ["Name", "Passthru"]},
    "remove-website": {**_WEB, "doc": _WEB_DOC + "remove-website", "params": ["Name", "WhatIf", "Confirm"]},
    "get-webbinding": {**_WEB, "doc": _WEB_DOC + "get-webbinding", "params": ["HostHeader", "IPAddress", "Name", "Port", "Protocol"]},
    "new-webbinding": {**_WEB, "doc": _WEB_DOC + "new-webbinding",
                       "params": ["Force", "HostHeader", "IPAddress", "Name", "Port", "Protocol", "SslFlags"]},
    "install-addsforest": {
        "why": "module ADDSDeployment, installed with the role AD-Domain-Services", "doc": DOCS + "powershell/module/addsdeployment/install-addsforest",
        "params": ["CreateDnsDelegation", "DatabasePath", "DnsDelegationCredential", "DomainMode", "DomainName", "DomainNetbiosName", "Force",
                   "ForestMode", "InstallDns", "LogPath", "NoDnsOnNetwork", "NoRebootOnCompletion", "SafeModeAdministratorPassword",
                   "SkipAutoConfigureDns", "SkipPreChecks", "SysvolPath", "WhatIf", "Confirm"]},
    # A function of the console session itself, so it belongs to no recorded module.
    "clear-host": {"why": "function built into the console", "doc": DOCS + "powershell/module/microsoft.powershell.core/clear-host?view=powershell-5.1", "params": []},
    # Programs KubeForge installs or requires; not part of Windows.
    "docker": {"why": "program: Docker", "doc": "https://docs.docker.com/reference/cli/docker/", "params": None},
    "java": {"why": "program: JDK", "doc": "https://docs.oracle.com/en/java/javase/21/docs/specs/man/java.html", "params": None},
    ".\\service.bat": {"why": "part of Apache Tomcat", "doc": "https://tomcat.apache.org/tomcat-10.1-doc/windows-service-howto.html", "params": None},
    # Real program, but Windows Server ships it only from 2025 on.
    "winget": {"why": "program: App Installer, NOT on Server 2016/2019/2022 by default", "doc": DOCS + "windows/package-manager/winget/", "params": None},
}

# Parameters a provider adds at run time (they depend on the path), so a profile may miss them.
DYNAMIC = {
    "Set-ItemProperty": ["Type"],  # registry paths: https://learn.microsoft.com/powershell/module/microsoft.powershell.management/set-itemproperty?view=powershell-5.1
}

# Values that Windows PowerShell 5.1 accepts where newer versions accept more.
_CONTENT = "ASCII BigEndianUnicode BigEndianUTF32 Byte Default OEM String Unicode Unknown UTF7 UTF8 UTF32".split()
VALUES = {  # "cmdlet -parameter": documented values
    "set-content -encoding": _CONTENT,  # .../microsoft.powershell.management/set-content?view=powershell-5.1
    "add-content -encoding": _CONTENT,
    "get-content -encoding": _CONTENT,
    "out-file -encoding": [v for v in _CONTENT if v not in ("Byte", "BigEndianUTF32")],  # .../microsoft.powershell.utility/out-file?view=powershell-5.1
    # https://learn.microsoft.com/dotnet/api/system.serviceprocess.servicestartmode ("AutomaticDelayedStart" is PowerShell 6+)
    "set-service -startuptype": ["Automatic", "Boot", "Disabled", "Manual", "System"],
    "new-service -startuptype": ["Automatic", "Boot", "Disabled", "Manual", "System"],
}

PWSH = r"""
$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
$in=[Console]::In.ReadToEnd()|ConvertFrom-Json -AsHashtable
$base="$((Get-Module PSScriptAnalyzer -ListAvailable)[0].ModuleBase)/compatibility_profiles"
$ci=[StringComparer]::OrdinalIgnoreCase
function New-Map { ,[Collections.Generic.Dictionary[string,object]]::new($ci) }

# ---- dictionary, one per Windows Server version
$targets=foreach($name in $in.profiles){
  $j=Get-Content "$base/$name.json" -Raw|ConvertFrom-Json -AsHashtable
  $t=@{ label=$j.Platform.OperatingSystem.Name -replace '^Microsoft Windows | Datacenter$',''; cmds=New-Map; alias=New-Map; types=New-Map; common=$j.Runtime.Common }
  foreach($m in $j.Runtime.Modules.GetEnumerator()){ foreach($v in $m.Value.Values){
    foreach($kind in 'Cmdlets','Functions'){ if($v[$kind]){ foreach($c in $v[$kind].GetEnumerator()){
      if(!$t.cmds.ContainsKey($c.Key)){ $t.cmds[$c.Key]=[Collections.Generic.List[object]]::new() }
      $common=$kind -eq 'Cmdlets' -or $c.Value.CmdletBinding
      $t.cmds[$c.Key].Add(@{ p=$c.Value.Parameters; a=$c.Value.ParameterAliases; sets=$c.Value.ParameterSets; common=$common; loose=!$common; module=$m.Key })
    } } }
    if($v.Aliases){ foreach($a in $v.Aliases.GetEnumerator()){ $t.alias[$a.Key]=$a.Value } }
  } }
  foreach($n in $j.Runtime.NativeCommands.Keys){ $t.cmds[$n]=$null; $t.cmds[($n -replace '\.(exe|com|cmd|bat)$','')]??=$null }
  foreach($n in $j.Runtime.Types.Assemblies.Values){ if($n.Types){ foreach($ns in $n.Types.GetEnumerator()){ foreach($ty in $ns.Value.GetEnumerator()){
    $t.types[$(if($ns.Key){"$($ns.Key)."})+$ty.Key]=$ty.Value } } } }
  foreach($a in $j.Runtime.Types.TypeAccelerators.GetEnumerator()){ if($t.types.ContainsKey($a.Value.Type)){ $t.types[$a.Key]=$t.types[$a.Value.Type] } }
  $t
}

$settings=@{ Rules=@{ PSUseCompatibleSyntax=@{Enable=$true;TargetVersions=@('5.1')}; PSUseCompatibleTypes=@{Enable=$true;TargetProfiles=@($in.profiles)} }
  IncludeRules=@('PSUseCompatibleSyntax','PSUseCompatibleTypes') }

function Find-Parameter($cmd,$common,$name){
  # Same rules as PowerShell: exact name or alias, else a prefix that means one parameter only.
  $all=New-Map
  foreach($src in @($cmd.p,$(if($cmd.common){$common.Parameters}))){ if($src){ foreach($k in $src.Keys){ $all[$k]=$k } } }
  foreach($src in @($cmd.a,$(if($cmd.common){$common.ParameterAliases}))){ if($src){ foreach($k in $src.Keys){ $all[$k]=$src[$k] } } }
  if($all.ContainsKey($name)){ return ,@($all[$name]) }
  ,@($all.Keys|Where-Object{ $_.StartsWith($name,'OrdinalIgnoreCase') }|ForEach-Object{ $all[$_] }|Sort-Object -Unique)
}
function Get-Function($ast){
  $map=New-Map
  if($ast){ foreach($f in $ast.FindAll({$args[0] -is [Management.Automation.Language.FunctionDefinitionAst]},$true)){
    $ps=@($f.Parameters)+@($f.Body.ParamBlock.Parameters)|Where-Object{$_}
    $attrs=@($f.Body.ParamBlock.Attributes)+@($ps.Attributes)|Where-Object{$_}
    $h=@{}; foreach($x in $ps){ $h[$x.Name.VariablePath.UserPath]=@{} }
    $advanced=[bool]($attrs|Where-Object{ $_.TypeName.Name -in 'CmdletBinding','Parameter' })
    $al=@{}; foreach($x in $ps){ foreach($at in $x.Attributes){ if($at.TypeName.Name -eq 'Alias'){ foreach($n in $at.PositionalArguments){ $al[$n.Value]=$x.Name.VariablePath.UserPath } } } }
    $map[$f.Name -replace '^(script|global|local|private):','']=@{ p=$h; a=$al; common=$advanced; function=$true }
  } }
  ,$map
}
function Get-Splat($root,$varName){
  # Keys of @args-style tables that are written literally in the same script.
  $assign=$root.FindAll({ $args[0] -is [Management.Automation.Language.AssignmentStatementAst] },$true)
  foreach($a in $assign){
    $l=$a.Left
    if($l -is [Management.Automation.Language.VariableExpressionAst] -and $l.VariablePath.UserPath -eq $varName){
      foreach($h in @($a.Right.Find({$args[0] -is [Management.Automation.Language.HashtableAst]},$false))){ foreach($kv in $h.KeyValuePairs){ if($kv.Item1.Value){ "$($kv.Item1.Value)" } } }
    } elseif($l -is [Management.Automation.Language.MemberExpressionAst] -and "$($l.Expression)" -eq "`$$varName"){ "$($l.Member)" -replace '^[''"]|[''"]$','' }
    elseif($l -is [Management.Automation.Language.IndexExpressionAst] -and "$($l.Target)" -eq "`$$varName"){ "$($l.Index)" -replace '^[''"]|[''"]$','' }
  }
}

# ---- one command text -> problems and what could not be checked
function Test-Text($text,$helper){
  $L=[Management.Automation.Language.Parser]; $tok=$null; $err=$null
  $ast=$L::ParseInput($text,[ref]$tok,[ref]$err)
  $problems=[Collections.Generic.List[object]]::new(); $unknown=[Collections.Generic.List[object]]::new(); $used=New-Map; $dynamic=[Collections.Generic.List[object]]::new()
  function Add-Problem($kind,$line,$what,$message){ if(!($problems|Where-Object{ $_.line -eq $line -and $_.what -eq $what })){ $problems.Add([ordered]@{kind=$kind;line=$line;what=$what;message=$message}) } }
  foreach($e in $err){ Add-Problem 'syntax error' $e.Extent.StartLineNumber "$($e.Extent.Text)" $e.Message }
  if($err.Count){ return @{ problems=@($problems); unknown=@(); used=@(); dynamic=@() } }
  $n=$null; $helperAst=if($helper){ $L::ParseInput($helper,[ref]$n,[ref]$n) }
  $fn=Get-Function $ast; foreach($f in (Get-Function $helperAst).GetEnumerator()){ if(!$fn.ContainsKey($f.Key)){ $fn[$f.Key]=$f.Value } }

  $calls=$ast.FindAll({$args[0] -is [Management.Automation.Language.CommandAst]},$true)
  # Names the text itself looks for with Get-Command before it uses them.
  $guarded=@($calls|Where-Object{ $_.GetCommandName() -in 'Get-Command','gcm' }|ForEach-Object{ $_.CommandElements|Select-Object -Skip 1|ForEach-Object{ $_.Elements??$_ }|ForEach-Object{ "$($_.Value)" -replace '\.exe$','' } })
  foreach($c in $calls){
    $name=$c.GetCommandName(); $line=$c.Extent.StartLineNumber
    if(!$name){ $dynamic.Add([ordered]@{line=$line;command="$($c.CommandElements[0])"}); continue }
    $name=$name -replace '^[\w.]+\\(?=\w+-\w+$)',''
    $used[$name]=$true
    $named=@($c.CommandElements|Where-Object{ $_ -is [Management.Automation.Language.CommandParameterAst] })
    $splat=@($c.CommandElements|Where-Object{ $_ -is [Management.Automation.Language.VariableExpressionAst] -and $_.Splatted })
    $names=@($named.ParameterName)+@($splat|ForEach-Object{ Get-Splat $ast $_.VariablePath.UserPath })|Where-Object{$_}|Select-Object -Unique
    if($fn.ContainsKey($name)){
      foreach($p in $names){ if((Find-Parameter $fn[$name] $targets[0].common $p).Count -ne 1){ Add-Problem 'unknown parameter' $line "$name -$p" "the script's own function $name has no parameter -$p" } }
      continue
    }
    $missing=@(); $bad=@{}; $real=$name
    foreach($t in $targets){
      $real=if($t.alias.ContainsKey($name)){ $t.alias[$name] }else{ $name }
      if(!$t.cmds.ContainsKey($real)){ $missing+=$t.label; continue }
      $variants=$t.cmds[$real]; if($null -eq $variants){ continue }
      # Several modules can ship one name: fine when one of them accepts all parameters.
      $best=$null
      foreach($v in $variants){
        $issues=@(); $limited=$false; $sets=@()
        foreach($p in $names){
          $hit=Find-Parameter $v $t.common $p
          if($hit.Count -eq 1){ $ps=$v.p[$hit[0]].ParameterSets
            if($ps -and !$ps.ContainsKey('__AllParameterSets')){ $sets=@(if($limited){ $sets|Where-Object{ $ps.ContainsKey($_) } }else{ $ps.Keys }); $limited=$true } }
          elseif($hit.Count -gt 1){ $issues+=,@('ambiguous parameter',"$real -$p","-$p can mean $($hit -join ', ')") }
          elseif(!$v.loose -and !(@($in.dynamic[$real]) -contains $p)){ $issues+=,@('unknown parameter',"$real -$p","$real has no parameter -$p") }
        }
        if(!$issues -and $limited -and !$sets.Count){ $issues+=,@('parameters do not fit together',"$real -$($names -join ' -')","no form of $real accepts these parameters together: -$($names -join ', -')") }
        if($null -eq $best -or $issues.Count -lt $best.Count){ $best=@($issues) }
        if(!$issues){ break }
      }
      foreach($i in $best){ if(!$bad[$i[1]]){ $bad[$i[1]]=@{ i=$i; on=@() } }; $bad[$i[1]].on+=$t.label }
    }
    foreach($b in $bad.Values){ Add-Problem $b.i[0] $line $b.i[1] "$($b.i[2]) ($($b.on -join ', '))" }
    # Present on some versions only and looked for first: the script handles the difference itself.
    if($missing -and $missing.Count -lt $targets.Count -and $guarded -contains ($name -replace '\.exe$','')){ $unknown.Add([ordered]@{line=$line;command=$name}); continue }
    if($missing){
      if($in.confirmed.Contains($name.ToLower())){
        $ok=$in.confirmed[$name.ToLower()]; $unknown.Add([ordered]@{line=$line;command=$name})
        if($null -ne $ok){ foreach($p in $names){ if($ok -notcontains $p -and !$targets[0].common.Parameters.Contains($p)){ Add-Problem 'unknown parameter' $line "$name -$p" "-$p is not in the confirmed list for $name" } } }
      } else { Add-Problem 'unknown command' $line $name "$name does not exist ($($missing -join ', '))" }
    }
    # values that 5.1 does not know
    for($x=1;$x -lt $c.CommandElements.Count;$x++){ $e=$c.CommandElements[$x]
      if($e -is [Management.Automation.Language.CommandParameterAst]){
        $arg=$e.Argument; if(!$arg -and $x+1 -lt $c.CommandElements.Count){ $arg=$c.CommandElements[$x+1] }
        $allowed=$in.values["$real -$($e.ParameterName)".ToLower()]
        if($allowed -and $arg -is [Management.Automation.Language.StringConstantExpressionAst] -and $allowed -notcontains $arg.Value){ Add-Problem 'unknown value' $line "-$($e.ParameterName) $($arg.Value)" "$real -$($e.ParameterName) does not accept '$($arg.Value)' in Windows PowerShell 5.1" }
      } }
  }

  # static .NET members: [Type]::Member must exist in the .NET Framework of every target
  foreach($m in $ast.FindAll({ $args[0] -is [Management.Automation.Language.MemberExpressionAst] -and $args[0].Static -and $args[0].Expression -is [Management.Automation.Language.TypeExpressionAst] },$true)){
    $tn=$m.Expression.TypeName; $tn=if($tn.IsGeneric){ "$($tn.TypeName.FullName)``$($tn.GenericArguments.Count)" }else{ $tn.FullName }; $mn=$m.Member.Value; $lack=@(); if(!$mn){ continue }
    foreach($t in $targets){
      $ty=if($t.types.ContainsKey($tn)){$t.types[$tn]}elseif($t.types.ContainsKey("System.$tn")){$t.types["System.$tn"]}
      if(!$ty){ if(!($unknown|Where-Object{ $_.command -eq "[$tn]" })){ $unknown.Add([ordered]@{line=$m.Extent.StartLineNumber;command="[$tn]"}) }; continue }
      if($mn -eq 'new'){ continue }
      $have=@($ty.Static.Methods.Keys)+@($ty.Static.Properties.Keys)+@($ty.Static.Fields.Keys)+@($ty.Static.Events.Keys)
      if($ty.IsEnum -or $have -contains $mn){ continue }
      $lack+=$t.label
    }
    if($lack){ Add-Problem 'unknown .NET member' $m.Extent.StartLineNumber "[$tn]::$mn" "[$tn] has no static member $mn ($($lack -join ', '))" }
  }
  # PSScriptAnalyzer's own rules for 5.1 syntax, types and members. Its command rule is not used: it
  # says nothing about a command that is in no profile at all and rejects valid shortened parameters.
  foreach($d in (Invoke-ScriptAnalyzer -ScriptDefinition $text -Settings $settings)){
    $seen=$problems|Where-Object{ $_.line -eq $d.Line }
    if($seen){ continue }
    $kind=if($d.RuleName -eq 'PSUseCompatibleSyntax'){'syntax error'}else{$d.RuleName}
    Add-Problem $kind $d.Line $d.Extent.Text $d.Message
  }
  @{ problems=@($problems); unknown=@($unknown); used=@($used.Keys); dynamic=@($dynamic) }
}

$out=[ordered]@{ targets=@($targets.label); items=[ordered]@{} }
foreach($i in $in.items){ $out.items[$i.id]=Test-Text $i.text $i.helper }
$out|ConvertTo-Json -Depth 8 -Compress
"""

PROFILES = (  # build 14393 = Windows Server 2016, build 17763 = Windows Server 2019
    "win-8_x64_10.0.14393.0_5.1.14393.2791_x64_4.0.30319.42000_framework",
    "win-8_x64_10.0.17763.0_5.1.17763.316_x64_4.0.30319.42000_framework",
)


# ---- collecting the commands

COMMAND_KEYS = {"command", "rollback", "probe", "evidence", "evidence_commands", "verify", "check", "commands"}


def _commands(node, path="", key=""):
    """Every string stored under a command field, at any depth: new schema fields need no change here."""
    if isinstance(node, str):
        if key in COMMAND_KEYS and node.strip():
            yield path, node
    elif isinstance(node, dict):
        for k, v in node.items():
            yield from _commands(v, f"{path}.{k}" if path else k, k)
    elif isinstance(node, list):
        for i, v in enumerate(node):
            yield from _commands(v, f"{path}[{i}]", key)


def _platforms(entry):
    value = entry.get("os") or entry.get("platforms") or entry.get("platform") or "linux"
    return {str(v).lower() for v in ([value] if isinstance(value, str) else value)}


LINUX_ONLY = re.compile(r"/dev/null|\|\| true\b")


def from_knowledge_base(root):
    """(commands, Linux commands of entries that cover both systems)."""
    commands, shared, platforms = {}, {}, {}
    files = [(p, json.loads(p.read_text(encoding="utf-8"))) for p in sorted(root.glob("**/*.json"))]
    records = [(p, r) for p, d in files for r in (d if isinstance(d, list) else d.get("entries") or d.get("procedures") or [])]
    for _, r in records:
        if r.get("title"):
            platforms[r["id"]] = _platforms(r)
    for path, r in records:
        # A procedure has no "os" of its own: it belongs to the entry with the same id.
        systems = _platforms(r) if r.get("os") else platforms.get(r["id"], {"linux"})
        if "windows" in systems:
            for where, text in _commands(r):
                target = shared if "linux" in systems and LINUX_ONLY.search(text) else commands
                target[f"{path.relative_to(root)}:{r['id']}:{where}"] = text
    return commands, shared


def from_faults():
    sys.path.insert(0, str(HERE))
    import faults
    return {f"faults.py:{e['id']}:{where}": text for e, _ in faults.WINDOWS for where, text in _commands(e)}


def from_scripts(folder):
    """Whole scripts, plus the text of a sibling script they load (its functions are then known)."""
    texts = {p.name: p.read_text(encoding="utf-8-sig") for p in sorted(folder.glob("*.ps1"))}
    helpers = {n: "\n".join(t for other, t in texts.items() if other != n and other in text) for n, text in texts.items()}
    return {f"{folder.name}/{n}": t for n, t in texts.items()}, {f"{folder.name}/{n}": h for n, h in helpers.items() if h}


_ARRAY = re.compile(r"(?:\b(windowsEvidence|evidence|commands):|\b(DEFAULT_WINDOWS_EVIDENCE) =) \[")
_TOKEN = re.compile(r"""//[^\n]*|/\*.*?\*/|(['"])((?:\\.|(?!\1)[^\\\n])*)\1|(\])|([`$])|[^'"\]`$/]+|/""", re.S)
_CMDLET = re.compile(r"\b[A-Z][a-z]+-[A-Z][A-Za-z]+\b")


def from_typescript(path):
    """Plain string lists only. A template string in a list stops with an error instead of being skipped silently."""
    text, found = path.read_text(encoding="utf-8"), {}
    for match in _ARRAY.finditer(text):
        items, pos = [], match.end()
        while True:
            token = _TOKEN.match(text, pos)
            if not token or token[4]:
                raise ValueError(f"{path.name}: cannot read the list at line {text.count(chr(10), 0, match.start()) + 1}")
            pos = token.end()
            if token[3]:
                break
            if token[1]:
                items.append((text.count("\n", 0, token.start()) + 1, re.sub(r"\\(.)", lambda m: {"n": "\n", "t": "\t"}.get(m[1], m[1]), token[2])))
        block = text[text.rfind("\n  {", 0, match.start()) + 1:match.start()]
        windows = match[2] or match[1] == "windowsEvidence" or re.search(r"\bos: 'windows'", block) or any(_CMDLET.search(t) for _, t in items)
        if windows:
            found.update({f"{path.name}:{line}" + (f":{n}" if sum(l == line for l, _ in items) > 1 else ""): t for n, (line, t) in enumerate(items)})
    return found


def collect():
    commands, helpers, shared = {}, {}, {}
    for source in SOURCES:
        if source.suffix == ".ts":
            commands.update(from_typescript(source))
        elif source.name == "windows":
            found, extra = from_scripts(source)
            commands.update(found)
            helpers.update(extra)
        else:
            found, shared = from_knowledge_base(source)
            commands.update(found)
    commands.update(from_faults())
    return commands, helpers, shared


# ---- checking

def analyse(commands, helpers=None):
    """Raw result of the container: {"targets": [...], "items": {id: {problems, unknown, used, dynamic}}}."""
    helpers = helpers or {}
    # The backend fills {{NAME}} with a checked value before it runs a command.
    commands = {k: re.sub(r"\{\{(\w+)\}\}", r"KF_\1", t) for k, t in commands.items()}
    data = {
        "profiles": list(PROFILES), "dynamic": DYNAMIC, "values": VALUES,
        "confirmed": {k.lower(): v["params"] for k, v in CONFIRMED.items()},
        "items": [{"id": k, "text": t, "helper": helpers.get(k)} for k, t in commands.items()],
    }
    p = subprocess.run(["docker", "run", "--rm", "-i", "-e", "NO_COLOR=1", "--network", "none", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
                        IMAGE, "pwsh", "-NoProfile", "-NonInteractive", "-Command", PWSH],
                       input=json.dumps(data), capture_output=True, text=True, timeout=300)
    if p.returncode or p.stderr.strip() or not p.stdout.strip():
        hint = f"; build it: docker build -t {IMAGE} -f {HERE}/powershell.Dockerfile {HERE}" if "No such image" in p.stderr or "Unable to find" in p.stderr else ""
        raise RuntimeError(f"Windows check did not run: {(p.stderr or p.stdout).strip()[-1500:]}{hint}")
    result = json.loads(p.stdout[p.stdout.index("{"):])
    if set(result["items"]) != set(commands):
        raise RuntimeError("Windows check did not answer for every command")
    return result


def _messages(item):
    return [f"line {p['line']}: {p['kind']}: {p['message']}" for p in item["problems"]]


def check(commands: dict[str, str]) -> dict[str, list[str]]:
    """id -> problems (an empty list means none found). For lab.py."""
    if not commands:
        return {}
    items = analyse(commands)["items"]
    return {key: _messages(items[key]) for key in commands}


SELFTEST = {  # id: (command, kind of problem that must be reported, or None)
    "correct command": ("Get-Service -Name W3SVC -ErrorAction SilentlyContinue | Select-Object Name,Status", None),
    "correct alias and short parameter": ("gsv -Na W3SVC | ? Status -eq 'Running' | select -exp Name", None),
    "correct program": ("sc.exe query msiserver; netsh http show servicestate", None),
    "correct function of the script": ("function Say([string]$Text){ Write-Host $Text }; Say -Text hi", None),
    "confirmed command": ("Install-ADDSForest -DomainName a.b -InstallDns -Force", None),
    "wrong command": ("Get-Servise -Name W3SVC", "unknown command"),
    "newer .NET property is not a command": ("[Environment]::MachineName", None),
    "PowerShell 7 command": ("Get-Service | ConvertTo-Json | Test-Json", "unknown command"),
    "Linux command": ("tail -n 5 C:\\x.log", "unknown command"),
    "wrong parameter": ("Get-Service -ServiceNam W3SVC -Computer x -Colour red", "unknown parameter"),
    "PowerShell 7 parameter": ("ConvertFrom-Json -InputObject '{}' -AsHashtable", "unknown parameter"),
    "wrong parameter in a splatted table": ("$a=@{Name='W3SVC';Colour='red'}; Get-Service @a", "unknown parameter"),
    "wrong parameter of an own function": ("function Say { param([Parameter()][string]$Text) $Text }; Say -Txt hi", "unknown parameter"),
    "wrong parameter of a confirmed command": ("Install-ADDSForest -DomainFqdn a.b", "unknown parameter"),
    "parameters that exclude each other": ("Get-Process -Name a -Id 1", "parameters do not fit together"),
    "ambiguous parameter": ("Get-Process -I 1", "ambiguous parameter"),
    "PowerShell 7 value": ("Set-Content -Path a -Value b -Encoding utf8NoBOM", "unknown value"),
    "newer .NET method": ("[Convert]::ToHexString([byte[]](1,2))", "unknown .NET member"),
    "only on newer servers": ("ssh a@b true", "unknown command"),
    "only on newer servers, looked for first": ("if(!(Get-Command ssh.exe -EA 0)){ throw 'no ssh' }; ssh a@b true", None),
    "nested table is not a parameter": ("$p=@{Uri='http://a';Headers=@{Authorization='x'}}; Invoke-WebRequest @p", None),
    "placeholder filled by the backend": ("Start-Service -Name {{value}}", None),
    "syntax error": ("if($a){ Get-Service", "syntax error"),
    "PowerShell 7 syntax ||": ("Get-Service || Write-Host no", "syntax error"),
    "PowerShell 7 syntax ??": ("$a = $b ?? 1", "syntax error"),
    "PowerShell 7 syntax ? :": ("$a = $b ? 1 : 2", "syntax error"),
}


def selftest():
    items, failed = analyse({k: v[0] for k, v in SELFTEST.items()})["items"], 0
    for name, (_, expected) in SELFTEST.items():
        kinds = {p["kind"] for p in items[name]["problems"]}
        good = kinds == ({expected} if expected else set())
        failed += not good
        print(f"{'pass' if good else 'FAIL'}  {name:42} expected {expected or 'OK'}; got {', '.join(_messages(items[name])) or 'OK'}")
    print(f"{len(SELFTEST) - failed} of {len(SELFTEST)} correct")
    return failed


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--selftest", action="store_true")
    if ap.parse_args().selftest:
        return 1 if selftest() else 0
    started = time.time()
    commands, helpers, shared = collect()
    result = analyse(commands, helpers)
    rows, outside, dynamic, names = [], {}, 0, set()
    for key, item in result["items"].items():
        rows.append({"id": key, "status": item["problems"][0]["kind"] if item["problems"] else "OK", "problems": item["problems"],
                     "not_in_dictionary": item["unknown"], "commands_used": sorted(item["used"], key=str.lower), "run_time_names": item["dynamic"]})
        dynamic += len(item["dynamic"])
        names |= {n.lower() for n in item["used"]}
        for u in item["unknown"]:
            outside.setdefault(u["command"].lower(), []).append(f"{key} line {u['line']}")
        for line in _messages(item) or ["OK"]:
            print(f"{'OK     ' if line == 'OK' else 'PROBLEM'} {key}{'' if line == 'OK' else '  ' + line}")
    print("\nNot in the dictionary (not errors):")
    for name, where in sorted(outside.items()):
        info = CONFIRMED.get(name) or {}
        print(f"  {name:32} {len(where):3}x  {info.get('why', 'exists on some of the versions; the text looks for it first' if not name.startswith('[') else 'type of a library that is loaded at run time')}  {info.get('doc', '')}")
    print("\nLinux commands in entries that also cover Windows (they cannot run on Windows):")
    for key, text in shared.items():
        print(f"  {key}  {text[:90]}")
    bad = [r for r in rows if r["problems"]]
    print(f"\n{len(rows)} texts, {len(names)} different commands in them; {len(rows) - len(bad)} OK, {len(bad)} with problems "
          f"({sum(len(r['problems']) for r in bad)} in total); {dynamic} names built at run time were not checked."
          f"\nChecked against: {', '.join(result['targets'])}, Windows PowerShell 5.1. Server 2022: no list available."
          f"\n{time.time() - started:.0f}s")
    out = HERE / "results/windows.json"
    out.parent.mkdir(exist_ok=True)
    out.write_text(json.dumps({
        "at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "targets": result["targets"], "powershell": "5.1",
        "texts": len(rows), "ok": len(rows) - len(bad), "with_problems": len(bad), "different_commands": len(names),
        "not_in_dictionary": outside, "linux_only": shared, "items": rows,
    }, indent=1) + "\n")
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
