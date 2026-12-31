"""
Package manager and library faults (apt, dpkg, dnf, linker cache, CA bundle).

Same format and rules as faults.py, which loads this file. Each fix first checks
that its own cause is really present and exits non-zero when it is not.
"""
from faults import _entry, BACKUP

INSTALL = "apt-get install -y tree"
DNF_INSTALL = "dnf install -y tree"
APT = ("ubuntu", "debian")
RHEL = ("rocky",)
CONFIGURE = "DEBIAN_FRONTEND=noninteractive dpkg --force-confdef --force-confold --configure -a </dev/null"

# dnf files are edited in place. An old line stays as "#kubeforge: <line>" and a
# new line follows "#kubeforge-added", so this undoes exactly what a fix changed.
DNF_UNDO = "sed -i -e '/^#kubeforge-added$/{N;d}' -e 's/^#kubeforge: //' /etc/dnf/dnf.conf /etc/yum.repos.d/*.repo"
OWN_REPOS = "baseos|appstream|fedora|updates|amazonlinux"  # the distribution's own ids; never a vendor's

# Rebuilds a package's file list from what is still known about it: the undamaged
# lines, its checksums, its configuration files and their parent folders.
REPAIR_FILE_LISTS = (
    BACKUP + "/dpkg-info && cd /var/lib/dpkg/info && export LC_ALL=C && n=0 && for f in *.list; do "
    "[ -s \"$f\" ] || continue; "
    "if [ \"$(tail -c1 \"$f\" | od -An -tx1 | tr -d ' ')\" = 0a ]; then t=; grep -qavP '^/[^\\x00]*$' \"$f\" || continue; "
    "else t=$(tail -n1 \"$f\" | tr -d '\\000'); fi; "
    "cp -a \"$f\" /var/backups/kubeforge/dpkg-info/ || exit 1; b=${f%.list}; "
    # An incomplete last line is kept only when it is a real path no other package owns.
    "if [ -n \"$t\" ]; then { [ -e \"$t\" ] || [ -h \"$t\" ]; } && ! grep -qxF -- \"$t\" $(ls -- *.list | grep -vxF -- \"$f\") || t=; fi; "
    "{ echo /.; if [ \"$(tail -c1 \"$f\" | od -An -tx1 | tr -d ' ')\" = 0a ]; then cat \"$f\"; else sed '$d' \"$f\"; fi | grep -aP '^/[^\\x00]+$'; "
    "[ -z \"$t\" ] || echo \"$t\"; "
    "[ ! -f \"$b.md5sums\" ] || sed -nE 's|^[0-9a-f]{32}  |/|p' \"$b.md5sums\"; [ ! -f \"$b.conffiles\" ] || grep '^/' \"$b.conffiles\"; } "
    "| awk '{print; while(sub(/\\/[^\\/]*$/,\"\") && $0!=\"\") print}' | sort -u > \"$f.kubeforge\"; "
    "chmod 644 \"$f.kubeforge\" && mv -f -- \"$f.kubeforge\" \"$f\" && n=1; done; "
    "[ $n = 1 ] && dpkg-query -S /etc >/dev/null"
)

DROP_BAD_UPDATES = (
    BACKUP + "/dpkg-updates && n=0; "
    "while F=$(LC_ALL=C dpkg-query -W 2>&1 >/dev/null | grep -oE \"error: parsing file '/var/lib/dpkg/updates/[0-9]+\" | grep -oE '/var/.*' | head -n1); [ -n \"$F\" ]; do "
    "mv -- \"$F\" \"/var/backups/kubeforge/dpkg-updates/$(basename \"$F\").$(date +%s)\" || exit 1; n=1; done; "
    "[ $n = 1 ] && " + CONFIGURE
)

RESTORE_STATUS = (
    BACKUP + " && D=/var/lib/dpkg && export LC_ALL=C && "
    "{ [ ! -s $D/status ] || dpkg-query -W 2>&1 >/dev/null | grep -q \"error: parsing file '$D/status'\"; } || exit 1; "
    # An empty or old copy parses too, so it must also know the packages that are on disk.
    "L=$(ls $D/info/*.list | wc -l); for s in $D/status-old /var/backups/dpkg.status.0; do [ -s $s ] || continue; "
    "T=$(mktemp -d) && mkdir $T/updates $T/info && cp $s $T/status && "
    "N=$(dpkg-query --admindir=$T -W -f '${Status}\\n' 2>/dev/null | grep -cvE ' (not-installed|config-files)$'); rm -rf \"$T\"; "
    "[ $((N*10)) -ge $((L*9)) ] || continue; "
    "{ [ ! -e $D/status ] || cp -a $D/status /var/backups/kubeforge/dpkg-status.damaged; } && cp -a $s $D/status.kubeforge && mv -f $D/status.kubeforge $D/status && "
    + CONFIGURE + " && dpkg-query -W >/dev/null; exit; done; exit 1"
)

REFRESH_LISTS = (
    "find /var/lib/apt/lists -mindepth 1 -maxdepth 1 ! -name lock ! -name partial ! -name auxfiles -exec rm -rf -- {} + ; "
    "rm -f /var/cache/apt/pkgcache.bin /var/cache/apt/srcpkgcache.bin; apt-get update; "
    "ls /var/lib/apt/lists/*Release >/dev/null && apt-get check"
)

CREATE_APT_DIRS = (
    "eval \"$(apt-config shell A Dir::Cache::Archives/d L Dir::State::lists/d)\" && [ -n \"$A\" ] && [ -n \"$L\" ] && "
    "{ [ ! -d \"${A}partial\" ] || [ ! -d \"${L}partial\" ]; } && mkdir -p \"$A\" \"$L\" && "
    "for d in \"${A}partial\" \"${L}partial\"; do [ -d \"$d\" ] || { mkdir -m 700 \"$d\" && { ! getent passwd _apt >/dev/null || chown _apt:root \"$d\"; }; } || exit 1; done"
)

NO_RELEASE = "sed -nE \"s/^E: The repository '(https?:[^ ]+) ([^ ]+) Release' (does not have|no longer has|does no longer have) a Release file.*/\\1 \\2/p\" | sort -u"
DISABLE_DEAD_REPO = (
    "B=/var/backups/kubeforge/apt-no-release; mkdir -p $B; R=$(LC_ALL=C apt-get update 2>&1 | " + NO_RELEASE + "); [ -n \"$R\" ] || exit 1; n=0; "
    "for f in /etc/apt/sources.list.d/*.list /etc/apt/sources.list.d/*.sources; do [ -f \"$f\" ] || continue; "
    "case \"${f##*/}\" in debian.sources|ubuntu.sources) continue;; esac; "
    "grep -v '^[[:space:]]*#' \"$f\" | grep -qiE '(debian|ubuntu|raspbian|raspberrypi)-archive-keyring|://([a-z0-9.-]+\\.)?(ubuntu\\.com|debian\\.org)[/:]' && continue; "
    "W=$(grep -v '^[[:space:]]*#' \"$f\" | tr '[:blank:]' '\\n' | sed 's|/*$||'); "
    "if printf '%s\\n' \"$R\" | { while read -r u s; do printf '%s\\n' \"$W\" | grep -qxF -- \"${u%/}\" && printf '%s\\n' \"$W\" | grep -qxF -- \"${s%/}\" && exit 0; done; exit 1; }; "
    "then mv -- \"$f\" $B/ && n=1; fi; done; "
    "[ $n = 1 ] && [ -z \"$(LC_ALL=C apt-get update 2>&1 | " + NO_RELEASE + ")\" ]"
)

KEY_DIRS = "/etc/apt/keyrings /etc/apt/trusted.gpg.d /usr/share/keyrings"
UNREADABLE_KEYS = (
    "find " + KEY_DIRS + " -maxdepth 1 \\( -type d ! -perm -o=rx -o -type f \\( -name '*.gpg' -o -name '*.asc' \\) ! -perm -o=r \\) 2>/dev/null"
)

DISABLE_EXCLUDE = (
    # dnf's own log names the packages of the last refused command.
    "P=$(awk '/ Command: /{n=1} /filtered out by exclude filtering/{if(n)p=\"\";n=0;s=$0;"
    "if(!sub(/.*for argument: /,\"\",s)){sub(/^.*package /,\"\",s);sub(/ .*/,\"\",s)};p=p\" \"s} END{print p}' /var/log/dnf.log) && [ -n \"$P\" ] || exit 1; "
    + BACKUP + "/dnf-exclude; n=0; T=$(mktemp); for f in /etc/dnf/dnf.conf /etc/yum.repos.d/*.repo; do [ -f \"$f\" ] || continue; "
    "awk -v P=\"$P\" 'BEGIN{np=split(P,p,\" \")} "
    "function hit(t, r,j){r=t;gsub(/[.+^$(){}|]/,\"\\\\\\\\&\",r);gsub(/\\*/,\".*\",r);gsub(/\\?/,\".\",r);"
    "for(j=1;j<=np;j++)if(p[j]~(\"^(\" r \")(-[0-9].*)?$\"))return 1;return 0} "
    "function flush( v,m,a,i,keep,h){if(b==\"\")return;v=b;sub(/^[^=]*=/,\"\",v);gsub(/[,\\n\\t]/,\" \",v);m=split(v,a,\" \");keep=\"\";h=0;"
    "for(i=1;i<=m;i++){if(hit(a[i]))h=1;else keep=keep\" \"a[i]}"
    "if(h){gsub(/\\n/,\"\\n#kubeforge: \",b);b=\"#kubeforge: \" b;if(keep!=\"\")b=b\"\\n#kubeforge-added\\nexcludepkgs=\" substr(keep,2)};print b;b=\"\"} "
    "/^(exclude|excludepkgs)[ \\t]*=/{flush();b=$0;next} b!=\"\"&&/^[ \\t]+[^ \\t]/{b=b\"\\n\"$0;next} {flush();print} END{flush()}' \"$f\" > \"$T\" || exit 1; "
    "[ \"$(cat \"$T\")\" = \"$(cat \"$f\")\" ] || { cp -a \"$f\" /var/backups/kubeforge/dnf-exclude/ && cat \"$T\" > \"$f\" && n=1; }; done; rm -f \"$T\"; [ $n = 1 ]"
)

ENABLED = "dnf -q repolist --enabled 2>/dev/null"
RESTORED = "/var/backups/kubeforge/dnf-repos/restored-files"
ENABLE_REPOS = (
    f"[ -z \"$({ENABLED})\" ] || exit 1; {BACKUP}/dnf-repos; : > {RESTORED}; cd /etc/yum.repos.d || exit 1; "
    # A repository no active file defines: bring back the newest renamed or moved copy.
    f"for id in {OWN_REPOS.replace('|', ' ')}; do grep -qsE \"^\\[$id\\]\" ./*.repo && continue; "
    "c=$({ find . -mindepth 2 -maxdepth 2 -type f -print0; find . -maxdepth 1 -type f ! -name '*.repo' -print0; } "
    "| xargs -0r grep -lZE \"^\\[$id\\]\" | xargs -0r ls -t | head -n1); [ -n \"$c\" ] || continue; "
    "t=/etc/yum.repos.d/$(basename \"$c\" | sed 's/\\.repo.*//').repo; [ -s \"$t\" ] || { cp -a \"$c\" \"$t\" && echo \"$t\" >> " + RESTORED + "; }; done; "
    "T=$(mktemp); for f in ./*.repo; do [ -f \"$f\" ] || continue; "
    f"awk '/^\\[/{{s=($0~/^\\[({OWN_REPOS})\\]/)}} s&&/^enabled[ \\t]*=/&&tolower($0)!~/=[ \\t]*(1|true|yes|on)[ \\t]*$/"
    "{print \"#kubeforge: \" $0 \"\\n#kubeforge-added\\nenabled=1\";next} {print}' \"$f\" > \"$T\" || exit 1; "
    "[ \"$(cat \"$T\")\" = \"$(cat \"$f\")\" ] || { cp -a \"$f\" /var/backups/kubeforge/dnf-repos/ && cat \"$T\" > \"$f\"; }; done; rm -f \"$T\"; "
    f"{ENABLED} | grep -qE '^({OWN_REPOS}) '"
)

RHEL_BUNDLE = "/etc/pki/tls/certs/ca-bundle.crt"
RHEL_EXTRACTED = "/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem"
REBUILD_RHEL_BUNDLE = (
    f"B={RHEL_BUNDLE}; E={RHEL_EXTRACTED}; update-ca-trust extract && grep -q 'BEGIN CERTIFICATE' $E || exit 1; "
    # The path is normally a link. A file with certificates in it was put there on purpose.
    f"if ! grep -qs 'BEGIN CERTIFICATE' $B; then {BACKUP} && {{ [ ! -e $B ] && [ ! -h $B ] || mv -f $B /var/backups/kubeforge/ca-bundle.crt.damaged; }} && ln -s $E $B; fi; "
    "grep -q 'BEGIN CERTIFICATE' $B"
)

# Two sources apt has not read yet: one uses a key in trusted.gpg.d, one names a key file.
KEYRING_SOURCES = (
    ". /etc/os-release; if [ \"$ID\" = ubuntu ]; then U=http://archive.ubuntu.com/ubuntu; S=$VERSION_CODENAME-proposed; S2=jammy-backports; "
    "else U=http://deb.debian.org/debian; S=$VERSION_CODENAME-proposed-updates; S2=$VERSION_CODENAME-backports; fi; "
    "cp /usr/share/keyrings/$ID-archive-keyring.gpg /etc/apt/keyrings/vendor.gpg && "
    "echo \"deb $U $S main\" > /etc/apt/sources.list.d/plain.list && echo \"deb [signed-by=/etc/apt/keyrings/vendor.gpg] $U $S2 main\" > /etc/apt/sources.list.d/vendor.list"
)

LINUX = [
    {
        "os": APT,
        "trigger": INSTALL,
        "inject": "cd /var/lib/dpkg/info && truncate -s -1 libjq1:amd64.list && truncate -s 60 curl.list",
        "entry": _entry(
            "lnx-dpkg-files-list-damaged", "dpkg stops: a package's file list is damaged",
            ["is missing final newline", "files list file for package '<word>' contains empty filename"],
            "A file list in /var/lib/dpkg/info was cut off or filled with garbage, usually by a full disk or a power loss while dpkg was writing, so dpkg refuses every install.",
            "repair_dpkg_file_list", "Back up each damaged list and rebuild it from its undamaged lines and the package's own checksums and configuration file list. "
            "Reinstall the named package later to make the list complete.",
            REPAIR_FILE_LISTS, "medium", ["dpkg-query -S /etc 2>&1 | tail -3", "ls -l /var/lib/dpkg/info/*.list | sort -k5n | head -5", "df -h /var/lib/dpkg"]),
    },
    {
        "os": APT,
        # apt itself only says "dpkg was interrupted"; the command it asks for shows the real cause.
        "trigger": "dpkg --configure -a && " + INSTALL,
        "inject": "printf 'garbage\\n' > /var/lib/dpkg/updates/0000 && head -c 300 /dev/zero > /var/lib/dpkg/updates/0001",
        "entry": _entry(
            "lnx-dpkg-updates-corrupt", "dpkg stops: a damaged file in /var/lib/dpkg/updates",
            ["error: parsing file '/var/lib/dpkg/updates/<n>' near line", "/var/lib/dpkg/updates/<n>"],
            "dpkg was interrupted (power loss, full disk) and left an unreadable journal file in /var/lib/dpkg/updates. dpkg reads that folder first, so even 'dpkg --configure -a' fails.",
            "set_aside_damaged_dpkg_journal", "Move only the journal files dpkg cannot read to the backup folder, then let dpkg finish the interrupted work.",
            DROP_BAD_UPDATES, "medium", ["ls -l /var/lib/dpkg/updates/", "dpkg --audit 2>&1 | head -10"]),
    },
    {
        "os": APT,
        "trigger": INSTALL,
        "inject": "echo garbage >> /var/lib/dpkg/status",
        "entry": _entry(
            "lnx-dpkg-status-corrupt", "dpkg's package database (/var/lib/dpkg/status) is damaged",
            ["error: parsing file '/var/lib/dpkg/status' near line", "unable to parse package file /var/lib/dpkg/status", "problem with mergelist /var/lib/dpkg/status", "encountered a section with no package: header"],
            "/var/lib/dpkg/status, the list of installed packages, was cut off or overwritten, usually by a full disk or a power loss, so neither apt nor dpkg can work.",
            "restore_dpkg_status", "Restore dpkg's previous copy (status-old, else the daily backup), only if it can be read and knows the packages on disk. "
            "The damaged file is kept. Changes made after that copy are forgotten, so check recent installs.",
            RESTORE_STATUS, "high", ["ls -l /var/lib/dpkg/status /var/lib/dpkg/status-old /var/backups/", "dpkg --audit 2>&1 | head -10", "df -h /var/lib/dpkg"],
            rollback="cp -a /var/backups/kubeforge/dpkg-status.damaged /var/lib/dpkg/status"),
    },
    {
        "os": APT,
        "trigger": INSTALL,
        "inject": "cd /var/lib/apt/lists && for f in *_Packages*; do rm \"$f\"; printf 'garbage\\n\\nmore\\n' > \"${f%.lz4}\"; done",
        "entry": _entry(
            "lnx-apt-lists-corrupt", "apt's downloaded package lists are damaged",
            ["unable to parse package file /var/lib/apt/lists/", "problem with mergelist /var/lib/apt/lists/", "encountered a section with no package: header",
             "lz4f: /var/lib/apt/lists/", "splitting up /var/lib/apt/lists/"],
            "Index files in /var/lib/apt/lists are cut off or hold something else (interrupted download, full disk, a login page of a proxy). apt-get update keeps files it thinks are current, so it does not repair them.",
            "redownload_apt_lists", "Delete the downloaded index files, which apt can always fetch again, and download them fresh.",
            REFRESH_LISTS, "low", ["apt-get check 2>&1 | tail -5", "ls -l /var/lib/apt/lists | head -20", "df -h /var/lib/apt"]),
    },
    {
        "os": APT,
        "setup": "mkdir -p /srv/apt/lists/partial /srv/apt/archives/partial && cp -a /var/lib/apt/lists/. /srv/apt/lists/ && "
                 "printf 'Dir::State::lists \"/srv/apt/lists\";\\nDir::Cache::Archives \"/srv/apt/archives\";\\n' > /etc/apt/apt.conf.d/99moved",
        "trigger": "apt-get update && " + INSTALL,
        "inject": "rm -rf /srv/apt",
        "entry": _entry(
            "lnx-apt-directory-missing", "A folder apt needs does not exist",
            ["list directory <path> is missing", "archives directory <path> is missing"],
            "The folder for apt's package lists or downloaded packages (or its 'partial' subfolder) was deleted, for example by a disk cleanup, and apt could not create it again.",
            "create_apt_directories", "Create the folders apt is configured to use, with apt's normal owner and mode. Stops when a folder is a link to a place that is gone.",
            CREATE_APT_DIRS, "low", ["apt-config shell A Dir::Cache::Archives/d L Dir::State::lists/d", "ls -ld /var/lib/apt/lists /var/lib/apt/lists/partial /var/cache/apt/archives /var/cache/apt/archives/partial"]),
    },
    {
        "os": APT,
        "trigger": "apt-get update",
        "inject": "mkdir -p /srv/empty && { setsid python3 -m http.server 8099 --bind 127.0.0.1 --directory /srv/empty >/dev/null 2>&1 & } ; sleep 2; "
                  ". /etc/os-release; echo \"deb http://127.0.0.1:8099/vendor/ $VERSION_CODENAME main\" > /etc/apt/sources.list.d/vendor.list; "
                  "printf 'Types: deb\\nURIs: http://127.0.0.1:8099/other\\nSuites: stable\\nComponents: main\\n' > /etc/apt/sources.list.d/other.sources",
        "entry": _entry(
            "lnx-apt-extra-repo-no-release", "An added apt repository has nothing for this release",
            [f"the repository '{scheme}:<path> <word> release' {verb} a release file" for scheme in ("http", "https") for verb in ("does not have", "no longer has")],
            "An extra repository (vendor or PPA) in /etc/apt/sources.list.d does not offer packages for this distribution release, or was shut down, so apt-get update fails.",
            "disable_extra_repository", "Move only the extra source files whose address and release apt names in this error to the backup folder. The distribution's own sources are never touched. "
            "Software from that repository gets no updates until a correct source is added.",
            DISABLE_DEAD_REPO, "high", ["cat /etc/os-release", "grep -rnE '^[[:space:]]*(deb|URIs|Suites)' /etc/apt/sources.list /etc/apt/sources.list.d/ | head -30"],
            rollback="mv -n -t /etc/apt/sources.list.d -- /var/backups/kubeforge/apt-no-release/*"),
    },
    {
        "os": APT,
        "setup": KEYRING_SOURCES,
        "trigger": "apt-get update",
        "inject": "chmod 600 /etc/apt/trusted.gpg.d/* /etc/apt/keyrings/vendor.gpg && chmod 700 /etc/apt/keyrings",
        "entry": _entry(
            "lnx-apt-keyring-unreadable", "apt cannot read a repository key file",
            ["are ignored as the file is not readable by user '_apt'", "the key(s) in the keyring <path> are ignored as the file is not readable"],
            "A repository key was saved with a strict umask or as a root-only file. apt checks signatures as user _apt, which cannot read it, so it reports the key as missing (NO_PUBKEY).",
            "make_apt_keys_readable", "Make the public key files in apt's key folders readable. They hold no secrets. Stops when all are readable, because then the key is really missing.",
            f"F=$({UNREADABLE_KEYS}); [ -n \"$F\" ] && printf '%s\\n' \"$F\" | while IFS= read -r f; do chmod a+rX -- \"$f\" || exit 1; done",
            "low", ["ls -ld " + KEY_DIRS, "ls -l /etc/apt/keyrings /etc/apt/trusted.gpg.d"]),
    },
    {
        "os": APT + RHEL,
        "trigger": "jq -n 1",
        "inject": "mkdir -p /opt/jq/lib && mv $(ldconfig -p | awk '/libjq\\.so/{print $NF}' | head -n1 | xargs dirname)/libjq.so* /opt/jq/lib/ && echo /opt/jq/lib > /etc/ld.so.conf.d/jq.conf",
        "entry": _entry(
            "lnx-shared-library-cache-stale", "Program cannot find a shared library that is installed",
            ["error while loading shared libraries: <word>: cannot open shared object file", "error while loading shared libraries: <word>++.<word>: cannot open shared object file"],
            "The library's folder is listed in /etc/ld.so.conf.d, but the linker cache was not rebuilt after the library was added or moved, so programs do not find it.",
            "rebuild_linker_cache", "Rebuild the linker cache. Stops when that changes nothing, because then the library is not installed.",
            "A=$(ldconfig -p 2>/dev/null); ldconfig && [ \"$A\" != \"$(ldconfig -p)\" ]",
            "low", ["cat /etc/ld.so.conf /etc/ld.so.conf.d/*.conf", "ls -l /etc/ld.so.cache"]),
    },
    {
        "os": RHEL,
        "trigger": DNF_INSTALL,
        "inject": "printf 'excludepkgs=kernel*,\\n  tree\\n' >> /etc/dnf/dnf.conf && sed -i '/^\\[baseos\\]/a exclude=tre? zsh' /etc/yum.repos.d/rocky.repo",
        "entry": _entry(
            "lnx-dnf-package-excluded", "Package is blocked by an exclude line in the dnf configuration",
            ["filtered out by exclude filtering"],
            "An exclude (excludepkgs) line in /etc/dnf/dnf.conf or in a file in /etc/yum.repos.d hides the package from dnf.",
            "remove_package_from_exclude", "Take only the refused packages, as named in dnf's log, off the exclude lines; other excluded packages stay excluded. "
            "Such a line is often deliberate (the Kubernetes repository uses it to stop accidental upgrades): then install once with --disableexcludes=all instead.",
            DISABLE_EXCLUDE, "high", ["grep -nE '^(exclude|excludepkgs|includepkgs)' /etc/dnf/dnf.conf /etc/yum.repos.d/*.repo", "grep 'exclude filtering' /var/log/dnf.log | tail -5"],
            rollback=DNF_UNDO),
    },
    {
        "os": RHEL,
        "trigger": DNF_INSTALL,
        "inject": "cd /etc/yum.repos.d && sed -i 's/^enabled=1/enabled=0/' *.repo && mv rocky.repo rocky.repo.bak",
        "entry": _entry(
            "lnx-dnf-no-enabled-repos", "dnf has no enabled repositories",
            ["there are no enabled repositories in", "there are no enabled repos"],
            "Every repository in /etc/yum.repos.d is disabled, or the .repo files were renamed or moved away, so dnf has nowhere to get packages from.",
            "enable_distribution_repos", "Bring back a renamed file of the distribution's own repositories if needed and enable only those (BaseOS and AppStream, or Fedora's). Vendor repositories stay as they are. "
            "On an offline host this can be deliberate. RHEL needs subscription-manager instead.",
            ENABLE_REPOS, "high", ["ls -l /etc/yum.repos.d/", "grep -nE '^(\\[|enabled)' /etc/yum.repos.d/*.repo | head -40"],
            rollback=f"while IFS= read -r f; do mv -f -- \"$f\" /var/backups/kubeforge/dnf-repos/; done < {RESTORED}; for f in /etc/yum.repos.d/*.repo; do [ ! -f \"$f\" ] || "
                     "sed -i -e '/^#kubeforge-added$/{N;d}' -e 's/^#kubeforge: //' \"$f\"; done"),
    },
    {
        "os": RHEL,
        "trigger": "curl -sS -o /dev/null https://dl.rockylinux.org/",
        "inject": f": > {RHEL_EXTRACTED} && rm {RHEL_BUNDLE} && echo garbage > {RHEL_BUNDLE}",
        "entry": _entry(
            "lnx-ca-bundle-broken-rhel", "System CA certificate bundle is empty or damaged (RHEL family)",
            ["error setting certificate file: /etc/pki/tls/certs/ca-bundle.crt", "curl error (77): problem with the ssl ca cert"],
            "/etc/pki/tls/certs/ca-bundle.crt is empty, missing or damaged, so no HTTPS certificate can be checked and dnf cannot download.",
            "rebuild_ca_trust", "Rebuild the CA bundle with update-ca-trust and restore its link. A replaced file that still holds certificates is left alone.",
            REBUILD_RHEL_BUNDLE, "low", [f"ls -lL {RHEL_BUNDLE} {RHEL_EXTRACTED}", f"ls -l {RHEL_BUNDLE}"]),
    },
]
