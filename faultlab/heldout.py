"""
Errors kept apart to measure learning. Rules:
  * written before the knowledge entries, with other packages, files or programs;
  * never used to choose keywords, and never a reason to change an entry;
  * `expected` is what a good answer names (a|b: both are right); None = nothing we cover, so no confident fix.
heldout_logs.json holds the real output of these commands (measure.py --collect).
"""
APT, RPM, ALL = ("ubuntu", "debian"), ("rocky",), ("ubuntu", "debian", "rocky")
PG = "PGB=$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | tail -1); PGB=${PGB:-/usr/bin}; "

HELDOUT = [
    ("dpkg-list-cut", APT, "truncate -s -1 /var/lib/dpkg/info/gzip.list", "dpkg --configure -a; apt-get install -y zip", "lnx-dpkg-files-list-damaged"),
    ("dpkg-updates", APT, "head -c 40 /dev/zero > /var/lib/dpkg/updates/0045", "dpkg --configure -a", "lnx-dpkg-updates-corrupt"),
    ("dpkg-status", APT, "sed -i '40i ???' /var/lib/dpkg/status", "dpkg --audit", "lnx-dpkg-status-corrupt"),
    ("apt-lists", APT, "for f in /var/lib/apt/lists/*_Packages*; do printf 'garbage\\n\\nmore garbage\\n' > \"$f\"; done", "apt-get install -y zip", "lnx-apt-lists-corrupt"),
    ("apt-no-release", APT, "echo 'deb http://deb.debian.org/debian lab-suite-7 main' > /etc/apt/sources.list.d/vendor.list", "apt-get update", "lnx-apt-extra-repo-no-release"),
    ("apt-key-unreadable", APT, "install -d /etc/apt/keyrings; cp /usr/share/keyrings/*archive-keyring.gpg /etc/apt/keyrings/; chmod 600 /etc/apt/keyrings/*; "
     ". /etc/os-release; K=$(ls /etc/apt/keyrings/$ID-archive-keyring.gpg); U=http://deb.debian.org/debian; S=trixie; [ $ID = ubuntu ] && U=http://archive.ubuntu.com/ubuntu && S=jammy; "
     "echo \"deb [signed-by=$K] $U $S main\" > /etc/apt/sources.list.d/docker.list", "apt-get update -qq", "lnx-apt-keyring-unreadable"),
    # apt says the same here as with an old package list, and the same fix is right.
    ("apt-no-lists", APT, "mv /var/lib/apt/lists /var/lib/apt/lists.old", "apt-get install -y zip", "inst-apt-stale-index"),
    ("ld-cache", ALL, "L=$(ldconfig -p | grep -m1 'libcurl.so.4' | sed 's/.*=> //'); mkdir -p /opt/vendor/lib; mv $(dirname $L)/libcurl.so.4* /opt/vendor/lib/; echo /opt/vendor/lib > /etc/ld.so.conf.d/zz.conf",
     "curl --version", "lnx-shared-library-cache-stale"),
    ("group-lock", ALL, "touch /etc/group.lock", "groupadd appgroup", "lnx-account-file-locked"),
    ("shadow-lock", ALL, "touch /etc/shadow.lock", "useradd -m deployer", "lnx-account-file-locked"),
    ("sudoers-owner", ALL, "chown 1000 /etc/sudoers", "sudo -n id", "lnx-sudoers-permissions"),
    ("sudoers-syntax", ALL, "echo 'deploy ALL=(ALL NOPASSWD ALL' > /etc/sudoers.d/90-deploy", "visudo -c", "lnx-sudoers-syntax"),
    ("sshd-no-keys", ALL, "mkdir -p /run/sshd; rm -f /etc/ssh/ssh_host_*", "/usr/sbin/sshd -D -e -p 2222", "lnx-sshd-hostkeys-missing"),
    ("sshd-key-mode", ALL, "mkdir -p /run/sshd; ssh-keygen -A >/dev/null; chmod 666 /etc/ssh/ssh_host_*_key", "/usr/sbin/sshd -D -e -p 2222", "lnx-sshd-hostkeys-permissions"),
    ("sshd-option", ALL, "mkdir -p /run/sshd; ssh-keygen -A >/dev/null; echo 'PermitRootLogn no' >> /etc/ssh/sshd_config", "/usr/sbin/sshd -t", "lnx-sshd-bad-option"),
    ("nginx-log-dir", ALL, "echo 'server { listen 8099; access_log /var/log/nginx/shop/access.log; }' > /etc/nginx/conf.d/shop.conf", "nginx -t", "lnx-nginx-log-dir-missing"),
    ("nginx-duplicate", ALL, "echo 'server { listen 8088 default_server; } server { listen 8088 default_server; }' > /etc/nginx/conf.d/two.conf", "nginx", "lnx-nginx-duplicate-default-server"),
    ("nginx-hash", ALL, "echo \"server { listen 8097; server_name a.example.com; } server { listen 8097; server_name $(printf 'x%.0s' $(seq 50)).$(printf 'y%.0s' $(seq 50)).$(printf 'z%.0s' $(seq 40)).example.com; }\" > /etc/nginx/conf.d/long.conf", "nginx", "lnx-nginx-server-names-hash"),
    ("redis-dir", APT, "echo 'dir /data/redis' >> /etc/redis/redis.conf", "timeout 3 redis-server /etc/redis/redis.conf --daemonize no --logfile ''", "lnx-redis-data-dir-missing"),
    ("pg-mode", ALL, PG + "install -d -o postgres -g postgres /srv/pg && su postgres -s /bin/bash -c \"$PGB/initdb -D /srv/pg/data\" >/dev/null && chmod 777 /srv/pg/data",
     PG + "su postgres -s /bin/bash -c \"$PGB/postgres -D /srv/pg/data -k /tmp\"", "lnx-postgres-data-dir-permissions|postgres-data-directory-permissions"),
    ("pg-pid", ALL, PG + "install -d -o postgres -g postgres /srv/pg && su postgres -s /bin/bash -c \"$PGB/initdb -D /srv/pg/data\" >/dev/null && "
     "{ setsid su postgres -s /bin/bash -c 'exec sleep 300' >/dev/null 2>&1 & sleep 1; printf \"$(pgrep -u postgres -n sleep || ps -eo pid,comm | awk '$2==\"sleep\"{p=$1}END{print p}')\\n/srv/pg/data\\n1\\n5432\\n/tmp\\n\\n\" > /srv/pg/data/postmaster.pid; chown postgres /srv/pg/data/postmaster.pid; chmod 600 /srv/pg/data/postmaster.pid; }",
     PG + "su postgres -s /bin/bash -c \"$PGB/postgres -D /srv/pg/data -k /tmp\"", "lnx-postgres-stale-pid"),
    ("dev-null", ALL, "chmod 640 /dev/null", "su nobody -s /bin/bash -c 'ls /etc 2>/dev/null'", "lnx-dev-null-broken"),
    ("dnf-exclude", RPM, "sed -i '/^\\[appstream\\]/a excludepkgs=git*' /etc/yum.repos.d/rocky.repo", "dnf install -y git", "lnx-dnf-package-excluded"),
    ("dnf-no-repos", RPM, "for f in /etc/yum.repos.d/*.repo; do mv $f $f.off; done", "dnf install -y zip", "lnx-dnf-no-enabled-repos"),
    ("rpm-ca", RPM, "echo broken > /etc/pki/tls/certs/ca-bundle.crt", "curl -sS https://rockylinux.org", "lnx-ca-bundle-broken-rhel"),
    # Nothing here is covered: the right answer is no confident fix.
    ("unknown-git", ALL, "true", "python3 -c \"import sys; sys.stderr.write('fatal: refusing to merge unrelated histories\\n'); sys.exit(128)\"", None),
    ("unknown-python-module", ALL, "true", "python3 -c 'import requestz'", None),
    ("unknown-python-syntax", ALL, "true", "python3 -c 'print(1'", None),
    ("unknown-crash", ALL, "true", "bash -c 'kill -ABRT $$'", None),
    ("unknown-div", ALL, "true", "python3 -c '1/0'", None),
    ("damaged-archive", ALL, "echo hello > /tmp/a.tgz", "tar xzf /tmp/a.tgz -C /tmp", "inst-download-failed"),
    ("unknown-jq", ALL, "true", "echo '{a:1}' | jq .", None),
    ("unknown-readonly", ALL, "true", "touch /proc/sys/labfile", None),
    ("unknown-useradd-exists", ALL, "true", "useradd root", None),
    ("unknown-kill", ALL, "true", "bash -c 'kill 999999'", None),
]
