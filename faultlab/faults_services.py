"""
Account, sudo, sshd, nginx, redis, postgresql and /dev/null faults (see faults.py for the format).

The commands are plain POSIX sh and are read back from real tools (sshd -t, nginx -t,
visudo -cf) or real configuration, never from an assumed path. Fixes that edit files
keep a copy under /var/backups/kubeforge/<name>.<time>/ and undo themselves when the
tool still rejects the result.
"""
from faults import _entry, BACKUP

ALL = ("ubuntu", "debian", "rocky")


def _undoable(name):
    """Shell helpers for edits: `keep FILE` saves it once, `undo` puts every saved file back."""
    return (
        f"umask 022; {BACKUP} && B=/var/backups/kubeforge/{name}.$(date +%Y%m%d%H%M%S) && mkdir -p -m 0700 \"$B\" || exit 1; "
        "keep() { [ -e \"$B$1\" ] || { mkdir -p \"$B${1%/*}\" && cp -p \"$1\" \"$B$1\"; }; }; "
        "undo() { (cd \"$B\" && find . -type f -exec sh -c 'cp -p \"$1\" \"/$1\"' _ {} \\;); }; "
    )


def _rollback(name):
    """Puts back the files saved by the most recent run of an `_undoable` fix."""
    return (f"B=$(ls -dt /var/backups/kubeforge/{name}.*/ 2>/dev/null | head -1) && [ -n \"$B\" ] && cd \"$B\" && "
            "find . -type f -exec sh -c 'cp -p \"$1\" \"/$1\"' _ {} \\;")


SSHD = "S=$(command -v sshd || echo /usr/sbin/sshd); [ -x \"$S\" ] || exit 1; "
SSHD_READY = "mkdir -p /run/sshd && ssh-keygen -A"

# Every PostgreSQL data directory on the host: from its configuration, its units and the postgres home.
PG_DIRS = (
    "H=$(getent passwd postgres | cut -d: -f6); DIRS=$({ "
    "sed -nE \"s/^[[:space:]]*data_directory[[:space:]]*=?[[:space:]]*'([^']+)'.*/\\1/p\" /etc/postgresql/*/*/postgresql.conf; "
    "grep -rhoE 'PGDATA=[^\"[:space:]]+' /etc/systemd/system /usr/lib/systemd/system /lib/systemd/system /etc/sysconfig/pgsql | cut -d= -f2-; "
    "[ -n \"$H\" ] && [ \"$H\" != / ] && find \"$H/\" -maxdepth 3 -name PG_VERSION -printf '%h\\n'; } 2>/dev/null "
    "| while read -r d; do [ -f \"$d/PG_VERSION\" ] && [ -f \"$d/global/pg_control\" ] && realpath \"$d\"; done | sort -u); "
)
# True when any process works inside data directory $1. PostgreSQL processes always do, also orphaned
# ones and ones in a container. A postgres process that cannot be inspected counts as a user.
PG_IN_USE = (
    "in_use() { I=$(stat -Lc %d:%i \"$1\") || return 0; for p in /proc/[0-9]*; do "
    "c=$(stat -Lc %d:%i \"$p/cwd\" 2>/dev/null); [ \"$c\" = \"$I\" ] && return 0; "
    "[ -z \"$c\" ] && case \"$(cat \"$p/comm\" 2>/dev/null)\" in postgres*|postmaster*) return 0;; esac; done; return 1; }; "
)
PG_SETUP = (
    "mkdir -p /run/postgresql && chown postgres:postgres /run/postgresql && "
    "if [ -d /usr/lib/postgresql ]; then B=$(ls -d /usr/lib/postgresql/*/bin) && D=$(ls -d /var/lib/postgresql/*/main) && "
    "C=\"-c config_file=$(ls /etc/postgresql/*/main/postgresql.conf)\"; "
    "else B=/usr/bin; D=/var/lib/pgsql/data; C=; runuser -u postgres -- initdb -D $D >/dev/null 2>&1; fi && "
    "printf '#!/bin/sh\\ncd /\\nrunuser -u postgres -- timeout 5 %s/postgres -D %s %s\\n[ $? = 124 ]\\n' \"$B\" \"$D\" \"$C\" "
    "> /usr/local/bin/start-database && chmod 755 /usr/local/bin/start-database && echo $D > /root/pgdata"
)

LINUX = [
    {
        "os": ALL,
        "trigger": "useradd labuser && userdel labuser",
        "inject": ": > /etc/passwd.lock; : > /etc/gshadow.lock",
        "entry": _entry(
            "lnx-account-file-locked", "User or group cannot be created: a stale lock file blocks the account files",
            ["cannot lock /etc/<word>; try again later", "existing lock file /etc/<word> without a pid",
             "existing lock file /etc/<word> with an invalid pid", "lock file /etc/<word> already used by pid <n>"],
            "A useradd, usermod or passwd run was interrupted and left /etc/passwd.lock, group.lock, shadow.lock or gshadow.lock behind, so every later account change is refused.",
            "move_stale_account_lock",
            "Wait up to a minute for a running account tool. Then move the leftover lock files to the backup folder. Stops when an account tool is still running or the process that wrote the lock is still alive.",
            BACKUP + " || exit 1; busy() { cat /proc/[0-9]*/comm 2>/dev/null | grep -qxE "
            "'(user|group)(add|del|mod|mems)|(add|del)(user|group)|(ch)?g?passwd|newusers|chage|chfn|chsh|vipw|vigr|(pw|grp)ck|(pw|grp)(un)?conv|systemd-sysuser|systemd-homed'; }; "
            "W=; n=0; while busy; do W=1; n=$((n+1)); [ $n -le 30 ] || exit 1; sleep 2; done; "
            "for f in passwd group shadow gshadow subuid subgid; do L=/etc/$f.lock; [ -e \"$L\" ] || continue; "
            "P=$(head -c 20 \"$L\" | tr -dc 0-9); if [ -n \"$P\" ] && [ -d \"/proc/$P\" ]; then "
            # The writer is older than its lock; a process that merely got the same number later is younger.
            "A=$(ps -o etimes= -p \"$P\" | tr -d ' ') && [ -n \"$A\" ] || exit 1; "
            "[ $(($(date +%s) - A)) -gt $(($(stat -c %Y \"$L\") + 1)) ] || exit 1; fi; "
            "busy && exit 1; mv --backup=numbered -- \"$L\" /var/backups/kubeforge/ || exit 1; W=1; done; [ -n \"$W\" ]",
            "medium", ["ls -l /etc/*.lock", "ps -eo pid,lstart,comm | grep -E 'user|group|passwd|vipw'"]),
    },
    {
        "os": ALL,
        "trigger": "sudo -n true",
        "inject": "chmod 666 /etc/sudoers",
        "entry": _entry(
            "lnx-sudoers-permissions", "sudo refuses to work: /etc/sudoers has the wrong mode or owner",
            ["/etc/sudoers is world writable", "/etc/sudoers is group writable", "/etc/sudoers is owned by uid <n>, should be 0",
             "/etc/sudoers is owned by gid <n>, should be 0", "/etc/sudoers is mode <n>, should be 0440",
             "/etc/sudoers: bad permissions, should be mode 0440", "/etc/sudoers: wrong owner (uid, gid) should be (0, 0)"],
            "The mode or owner of /etc/sudoers was changed, often by a recursive chmod or chown on /etc. sudo does not trust a file others could have edited.",
            "restore_sudoers_mode",
            "Read the rules in /etc/sudoers first, because others may have been able to change them. Then restore owner root and mode 0440. Needs a root login, because sudo itself does not work.",
            "[ -f /etc/sudoers ] && chown root:root /etc/sudoers && chmod 0440 /etc/sudoers",
            "high", ["stat -c '%a %U:%G %y' /etc/sudoers", "grep -vE '^[[:space:]]*(#|$)' /etc/sudoers"]),
    },
    {
        "os": ALL,
        "trigger": "visudo -c",
        "inject": "echo 'deploy ALL=(ALL NOPASSWD ALL' > /etc/sudoers.d/deploy && chmod 440 /etc/sudoers.d/deploy",
        "entry": _entry(
            "lnx-sudoers-syntax", "A file in /etc/sudoers.d has a syntax error",
            ["/etc/sudoers.d/<word>:<n>:<n>: syntax error", "/etc/sudoers.d/<word>: syntax error near line <n>",
             "parse error in /etc/sudoers.d/<word> near line <n>"],
            "A file in /etc/sudoers.d was written without visudo and has a line sudo cannot read. Old sudo versions then refuse every command, newer ones ignore the line.",
            "disable_broken_sudoers_file",
            "Move only the files visudo rejects to the backup folder. Every rule in such a file stops working, so make sure nobody needs it for access. Stops when the error is in /etc/sudoers itself.",
            BACKUP + " && mkdir -p -m 0700 /var/backups/kubeforge/sudoers.d || exit 1; N=0; "
            "for d in $(sed -nE 's/^[#@]includedir[[:space:]]+(\\/[^[:space:]]+).*/\\1/p' /etc/sudoers); do for f in \"$d\"/*; do "
            # sudo itself skips names with a dot or a trailing ~
            "[ -f \"$f\" ] || continue; case \"${f##*/}\" in *.*|*~) continue;; esac; "
            "visudo -cf \"$f\" >/dev/null 2>&1 && continue; mv --backup=numbered -- \"$f\" /var/backups/kubeforge/sudoers.d/ || exit 1; N=1; done; done; [ $N = 1 ] || visudo -c >/dev/null 2>&1",
            "high", ["visudo -c", "ls -l /etc/sudoers.d"],
            rollback="mv -n -t /etc/sudoers.d -- /var/backups/kubeforge/sudoers.d/*"),
    },
    {
        "os": ALL,
        "setup": SSHD_READY,
        "trigger": "/usr/sbin/sshd -t",
        "inject": "mkdir /root/k && mv /etc/ssh/ssh_host_* /root/k/",
        "entry": _entry(
            "lnx-sshd-hostkeys-missing", "sshd cannot start: the server has no SSH host keys",
            ["no hostkeys available -- exiting", "could not load host key: <path>"],
            "The host key files in /etc/ssh do not exist, usually because the machine was cloned from a cleaned image or they were never generated.",
            "generate_ssh_host_keys",
            "Generate the missing default host keys; existing keys are kept. Clients that knew the old keys will see a changed-key warning. Stops when sshd still finds no key.",
            SSHD + "ssh-keygen -A && ! \"$S\" -t 2>&1 | grep -qi 'no hostkeys available'",
            "medium", ["ls -l /etc/ssh", "grep -rniE '^[[:space:]]*hostkey' /etc/ssh/sshd_config /etc/ssh/sshd_config.d"]),
    },
    {
        "os": ALL,
        "setup": SSHD_READY,
        "trigger": "/usr/sbin/sshd -t",
        "inject": "chmod 644 /etc/ssh/ssh_host_*_key",
        "entry": _entry(
            "lnx-sshd-hostkeys-permissions", "sshd ignores its host keys: the private key files are readable by others",
            ["permissions <n> for '/etc/ssh/<word>' are too open", "unable to load host key \"/etc/ssh/<word>\": bad permissions"],
            "The private host key files are readable by other users, often after a recursive chmod or a copy, so sshd refuses to use them.",
            "restrict_host_key_mode",
            "Set mode 0600 on exactly the host key files sshd names. If other people use this machine, replace the keys later, because they could have been read.",
            SSHD + "too_open() { \"$S\" -t 2>&1 | tr -d '\\r' | sed -nE \"s/^Permissions [0-9]+ for '(\\/.*)' are too open.*/\\1/p\"; }; "
            "too_open | while read -r f; do chmod 0600 \"$f\" || exit 1; done && [ -z \"$(too_open)\" ] && ! \"$S\" -t 2>&1 | grep -qi 'no hostkeys available'",
            "low", ["ls -l /etc/ssh"]),
    },
    {
        "os": ALL,
        "setup": SSHD_READY,
        "trigger": "/usr/sbin/sshd -t",
        "inject": "rmdir /run/sshd; [ ! -d /usr/share/empty.sshd ] || rmdir /usr/share/empty.sshd",
        "entry": _entry(
            "lnx-sshd-privsep-dir-missing", "sshd cannot start: its privilege separation directory is missing",
            ["missing privilege separation directory: <path>", "missing privilege separation directory"],
            "sshd needs an empty directory owned by root (/run/sshd on Debian and Ubuntu). /run is emptied at boot, and only the ssh service creates the directory again, so sshd started in another way fails.",
            "create_sshd_privsep_dir", "Create the directory sshd names, owned by root with mode 0755.",
            SSHD + "D=$(\"$S\" -t 2>&1 | tr -d '\\r' | sed -nE 's/^Missing privilege separation directory: (\\/[^[:space:]]+).*/\\1/p' | head -1); "
            "case \"$D\" in *..*) exit 1;; /run/*|/var/*|/usr/share/*) install -d -m 0755 -o root -g root \"$D\" || exit 1;; ?*) exit 1;; esac; "
            "! \"$S\" -t 2>&1 | grep -qi 'privilege separation'",
            "low", ["ls -ld /run/sshd"]),
    },
    {
        "os": ALL,
        "setup": SSHD_READY,
        "trigger": "/usr/sbin/sshd -t",
        "inject": "printf 'PermitRootLogn no\\nUsePrivilegeSep yes\\n' >> /etc/ssh/sshd_config && echo 'MaxAuthTry 3' > /etc/ssh/sshd_config.d/10-lab.conf",
        "entry": _entry(
            "lnx-sshd-bad-option", "sshd cannot start: unknown option in its configuration",
            ["bad configuration option: <word>", "terminating, <n> bad configuration options"],
            "sshd_config has a misspelled option or one this sshd version does not know, so sshd refuses the whole configuration.",
            "comment_out_bad_sshd_options",
            "Comment out exactly the lines sshd names, with a backup. Everything is put back if sshd still rejects the configuration, or if the line looks like the head of a block. "
            "Check whether a line was a misspelled security setting that must be written correctly.",
            _undoable("sshd-bad-option") + SSHD +
            "[ -d /run/sshd ] || mkdir -m 0755 /run/sshd; T=$(printf '\\t'); n=0; "
            "while X=$(\"$S\" -t 2>&1 | tr -d '\\r' | sed -nE \"s/^(\\/.*): line ([0-9]+): Bad configuration option: .*/\\2$T\\1/p\" | head -1); [ -n \"$X\" ]; do "
            "n=$((n+1)); L=${X%%\"$T\"*}; F=${X#*\"$T\"}; "
            # An indented line after an unindented bad one: probably a misspelled Match, whose block would become global.
            "if [ $n -gt 50 ] || ! awk -v l=\"$L\" 'NR==l{b=/^[[:space:]]/} NR>l&&NF&&!/^[[:space:]]*#/{r=(!b&&/^[[:space:]]/);exit} END{exit r}' \"$F\" "
            "|| ! keep \"$F\" || ! sed -i --follow-symlinks \"${L}s/^/# disabled by kubeforge: /\" \"$F\"; then undo; exit 1; fi; done; "
            "\"$S\" -t || { undo; exit 1; }",
            "high", ["grep -rnE '^[[:space:]]*[^#[:space:]]' /etc/ssh/sshd_config /etc/ssh/sshd_config.d"],
            rollback=_rollback("sshd-bad-option")),
    },
    {
        "os": ALL,
        "setup": "mkdir -p /var/log/nginx/shop && printf 'server { listen 8085; access_log /var/log/nginx/shop/access.log; }\\n' > /etc/nginx/conf.d/shop.conf",
        "trigger": "nginx -t",
        "inject": "mv /var/log/nginx /root/oldlogs",
        "entry": _entry(
            "lnx-nginx-log-dir-missing", "nginx cannot start: its log folder does not exist",
            ["open() \"/var/log<path>\" failed (2: no such file or directory)"],
            "A folder for nginx's error_log or access_log is missing, for example after /var/log was cleaned or is a fresh mount. nginx creates log files but never folders.",
            "create_nginx_log_dir", "Create the missing log folders nginx names, only below /var/log.",
            "umask 022; n=0; while F=$(nginx -t 2>&1 | sed -nE 's/.*\\[emerg\\].* open\\(\\) \"(\\/var\\/log\\/[^\"]+)\" failed \\(2:.*/\\1/p' | head -1); [ -n \"$F\" ]; do "
            "n=$((n+1)); D=${F%/*}; [ $n -le 50 ] && [ ! -d \"$D\" ] || exit 1; case \"$F\" in *..*) exit 1;; esac; mkdir -p \"$D\" || exit 1; "
            "if command -v restorecon >/dev/null; then restorecon -R \"$D\"; fi; done; nginx -t",
            "low", ["ls -ld /var/log /var/log/nginx", "grep -rnE '^[[:space:]]*(error|access)_log' /etc/nginx"]),
    },
    {
        "os": ALL,
        "trigger": "nginx -t",
        "inject": "for n in a b; do printf 'server {\\n  listen 8086 default_server;\\n  listen [::]:8086 default_server;\\n  server_name %s.example.com;\\n}\\n' $n > /etc/nginx/conf.d/$n.conf; done",
        "entry": _entry(
            "lnx-nginx-duplicate-default-server", "nginx cannot start: two sites are the default server for the same port",
            ["a duplicate default server for <ip>:<port> in <path>", "a duplicate default server for"],
            "Two server blocks have default_server on the same address and port, often the packaged default site and a new one. nginx allows only one.",
            "drop_duplicate_default_server",
            "Remove the word default_server from the later listen lines nginx names, with a backup. The site read first stays the default. Everything is put back if nginx still rejects the configuration.",
            _undoable("nginx-default-server") +
            "T=$(printf '\\t'); n=0; while X=$(nginx -t 2>&1 | sed -nE \"s/.* a duplicate default server for .* in (\\/.*):([0-9]+)\\$/\\2$T\\1/p\" | head -1); [ -n \"$X\" ]; do "
            "n=$((n+1)); L=${X%%\"$T\"*}; F=$(realpath \"${X#*\"$T\"}\"); "
            "if [ $n -gt 50 ] || ! sed -n \"${L}p\" \"$F\" | grep -qE '[[:space:]]default(_server)?[[:space:];]' || ! keep \"$F\" "
            "|| ! sed -i -E \"${L}s/[[:space:]]+default(_server)?([[:space:];])/\\2/\" \"$F\"; then undo; exit 1; fi; done; "
            "nginx -t || { undo; exit 1; }",
            "high", ["grep -rnE 'listen.*default' /etc/nginx"],
            rollback=_rollback("nginx-default-server")),
    },
    {
        "os": ALL,
        "trigger": "nginx -t",
        "inject": "L=$(printf 'a%.0s' $(seq 60)); for n in x y; do printf 'server { listen 8087; server_name %s.%s.example.com; }\\n' $n $L; done > /etc/nginx/conf.d/long.conf",
        "entry": _entry(
            "lnx-nginx-server-names-hash", "nginx cannot start: a server name is too long for its name table",
            ["could not build server_names_hash", "you should increase server_names_hash_bucket_size: <n>"],
            "A server_name is longer than server_names_hash_bucket_size allows (often 32 or 64 bytes), so nginx cannot build its table of names.",
            "raise_server_names_hash_bucket",
            "Double server_names_hash_bucket_size until nginx accepts the configuration (at most 1024): in the file that already sets it, otherwise in a small new file in conf.d. Everything is put back if that does not help.",
            _undoable("nginx-names-hash") +
            "bad() { nginx -t 2>&1 | grep -q 'could not build server_names_hash'; }; bad || { nginx -t; exit; }; "
            "C=$(nginx -V 2>&1 | sed -nE 's/.*--conf-path=([^ ]+).*/\\1/p'); C=$(dirname \"${C:-/etc/nginx/nginx.conf}\"); "
            "K='^([[:space:]]*server_names_hash_bucket_size[[:space:]]+)([0-9]+)'; "
            # Only files nginx loads by convention; sites-available alone is not loaded.
            "F=$(grep -RlE \"$K\" \"$C\" 2>/dev/null | grep -v '/sites-available/' | grep -E '\\.conf$|/sites-enabled/' | head -1); [ -z \"$F\" ] || F=$(realpath \"$F\"); N=; "
            "if [ -n \"$F\" ]; then V=$(sed -nE \"s/$K.*/\\2/p\" \"$F\" | head -1); keep \"$F\" || exit 1; "
            "else V=64; F=\"$C/conf.d/00-kubeforge-server-names-hash.conf\"; N=1; [ -d \"$C/conf.d\" ] || exit 1; echo 'server_names_hash_bucket_size 64;' > \"$F\"; fi; "
            "while bad && [ \"$V\" -lt 1024 ]; do V=$((V*2)); sed -i -E \"s/$K/\\1$V/\" \"$F\"; done; "
            "nginx -t || { undo; [ -z \"$N\" ] || rm -f \"$F\"; exit 1; }",
            "medium", ["grep -rn server_names_hash /etc/nginx"],
            rollback="rm -f /etc/nginx/conf.d/00-kubeforge-server-names-hash.conf; " + _rollback("nginx-names-hash")),
    },
    {
        "os": ALL,
        # Older Redis reports this only in its log, so let it log to the terminal.
        "setup": "sed -i 's|^logfile .*|logfile \"\"|' /etc/redis/redis.conf",
        "trigger": "runuser -u redis -- timeout 3 redis-server /etc/redis/redis.conf --daemonize no; [ $? = 124 ]",
        "inject": "sed -i 's|^dir .*|dir /var/lib/redis/cache-a|' /etc/redis/redis.conf",
        "entry": _entry(
            "lnx-redis-data-dir-missing", "Redis cannot start: its data directory does not exist",
            [">>> 'dir <path>'\nno such file or directory", "can't chdir to '<path>': no such file or directory"],
            "The folder named by 'dir' in the Redis configuration is missing, so Redis stops before it can load or save data.",
            "create_redis_data_dir",
            "Create the folder the configuration names, for the user who owns the configuration file. Stops when the folder belongs to a disk that is not mounted, because Redis would then start empty.",
            "umask 022; MOUNTS=$({ awk '!/^[[:space:]]*#/ && $2 ~ /^\\/./ {print $2}' /etc/fstab; sed -n 's/^Where=//p' /etc/systemd/system/*.mount; } 2>/dev/null); "
            "R=1; for c in $(find /etc -maxdepth 4 -path '*redis*' -name '*.conf' 2>/dev/null); do "
            "D=$(sed -nE 's/^[[:space:]]*dir[[:space:]]+(.*[^[:space:]])[[:space:]]*$/\\1/p' \"$c\" | tail -1 | tr -d \"\\\"'\"); "
            "case \"$D\" in *..*) continue;; /*) ;; *) continue;; esac; [ -d \"$D\" ] && continue; "
            "for m in $MOUNTS; do case \"$D/\" in \"${m%/}\"/*) mountpoint -q \"$m\" || { echo \"$m is not mounted\" >&2; exit 1; };; esac; done; "
            "U=$(stat -Lc %U \"$c\"); case \"$U\" in root|UNKNOWN) U=redis;; esac; G=$(id -gn \"$U\") || exit 1; "
            "install -d -m 0750 -o \"$U\" -g \"$G\" \"$D\" || exit 1; if command -v restorecon >/dev/null; then restorecon -R \"$D\"; fi; R=0; done; exit $R",
            "high", ["grep -rnE '^[[:space:]]*dir[[:space:]]' /etc/redis /etc/redis.conf", "cat /etc/fstab"]),
    },
    {
        "os": ALL,
        "setup": PG_SETUP,
        "trigger": "start-database",
        "inject": "chmod 755 $(cat /root/pgdata)",
        "entry": _entry(
            "lnx-postgres-data-dir-permissions", "PostgreSQL cannot start: its data directory is open to other users",
            ["data directory \"<path>\" has invalid permissions", "data directory \"<path>\" has group or world access",
             "permissions should be u=rwx (0700)"],
            "The mode of the PostgreSQL data directory was widened, often by a recursive chmod or a restore. PostgreSQL only starts when other users have no access.",
            "restrict_postgres_data_dir", "Set mode 0700 on the stopped data directories whose mode PostgreSQL rejects. Files inside and running servers are not touched.",
            PG_DIRS + PG_IN_USE + "[ -n \"$DIRS\" ] || exit 1; printf '%s\\n' \"$DIRS\" | { R=1; while read -r d; do "
            "M=$(stat -c %a \"$d\"); V=$(cat \"$d/PG_VERSION\"); K=027; [ \"${V%%.*}\" -ge 11 ] || K=077; "
            "[ $((0$M & $K)) -ne 0 ] || continue; in_use \"$d\" && continue; chmod 0700 \"$d\" || exit 1; R=0; done; exit $R; }",
            "medium", ["ls -ld /var/lib/postgresql/*/* /var/lib/pgsql/data /var/lib/pgsql/*/data"]),
    },
    {
        "os": ALL,
        "setup": PG_SETUP,
        "trigger": "start-database",
        "inject": "cd / && D=$(cat /root/pgdata) && { setsid setpriv --reuid=postgres --regid=postgres --clear-groups sleep 800 >/dev/null 2>&1 & P=$!; } && sleep 1 && "
                  "printf '%s\\n%s\\n1700000000\\n5432\\n/var/run/postgresql\\nlocalhost\\n' $P $D > $D/postmaster.pid && chown postgres:postgres $D/postmaster.pid && chmod 600 $D/postmaster.pid",
        "entry": _entry(
            "lnx-postgres-stale-pid", "PostgreSQL cannot start: postmaster.pid is left over from a crash",
            ["lock file \"postmaster.pid\" already exists", "is another postmaster (pid <n>) running in data directory"],
            "PostgreSQL did not stop cleanly and its old process number now belongs to another program, so the leftover postmaster.pid looks like a running server.",
            "move_stale_postmaster_pid",
            "Move postmaster.pid to the backup folder, only when its process is not PostgreSQL and no process at all works in the data directory. "
            "Two servers on one data directory destroy it: approve only if no other machine or container uses the same storage. If the server is simply running already, nothing is changed.",
            "[ \"$(id -u)\" = 0 ] || exit 1; " + BACKUP + " || exit 1; " + PG_DIRS + PG_IN_USE +
            "[ -n \"$DIRS\" ] || exit 1; printf '%s\\n' \"$DIRS\" | { R=1; while read -r d; do f=\"$d/postmaster.pid\"; [ -f \"$f\" ] || continue; "
            "P=$(head -1 \"$f\" | tr -d '[:space:]'); case \"$P\" in ''|*[!0-9]*) continue;; esac; "
            # PostgreSQL removes the file by itself when the process is gone.
            "[ -d \"/proc/$P\" ] || continue; case \"$(cat \"/proc/$P/comm\") $(readlink \"/proc/$P/exe\")\" in *postgres*|*postmaster*) continue;; esac; "
            "in_use \"$d\" && continue; [ \"$(head -1 \"$f\" | tr -d '[:space:]')\" = \"$P\" ] || continue; "
            "mv --backup=numbered -- \"$f\" /var/backups/kubeforge/ || exit 1; R=0; done; exit $R; }",
            "high", ["ps -eo pid,user,lstart,args | grep -E 'postgres|postmaster'", "head -1 /var/lib/postgresql/*/*/postmaster.pid /var/lib/pgsql/data/postmaster.pid"]),
    },
    {
        "os": ALL,
        "trigger": "runuser -u nobody -- bash -c 'echo test > /dev/null'",
        "inject": "rm -f /dev/null && echo 'some output' > /dev/null && chmod 644 /dev/null",
        "entry": _entry(
            "lnx-dev-null-broken", "/dev/null is broken: wrong permissions or an ordinary file",
            ["/dev/null: permission denied", "permission denied: '/dev/null'"],
            "/dev/null lost its 0666 mode, or a program running as root replaced it with an ordinary file, so other users cannot write to it.",
            "restore_dev_null", "Restore the mode of /dev/null. If it is not the real device, copy what is there to the backup folder and put the device back in one step.",
            BACKUP + " || exit 1; if [ -c /dev/null ] && [ ! -L /dev/null ] && [ \"$(stat -c %t:%T /dev/null)\" = 1:3 ]; then :; else "
            "[ ! -d /dev/null ] || exit 1; if [ -e /dev/null ] || [ -L /dev/null ]; then cp -a --backup=numbered /dev/null /var/backups/kubeforge/dev-null || exit 1; fi; "
            "mknod -m 0666 /dev/null.kubeforge c 1 3 && mv -fT /dev/null.kubeforge /dev/null || { rm -f /dev/null.kubeforge; exit 1; }; fi; "
            "chown root:root /dev/null && chmod 0666 /dev/null && { [ ! -x /usr/sbin/restorecon ] || /usr/sbin/restorecon /dev/null; }",
            "low", ["ls -l /dev/null", "stat -c '%F %a %U:%G' /dev/null"]),
    },
]
