# Disposable fault-lab host: the software KubeForge installs plus a fresh package index, nothing from the laptop.
ARG BASE=ubuntu:24.04
FROM ${BASE}
RUN if command -v apt-get >/dev/null; then \
      apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        systemd systemd-sysv iproute2 curl jq ca-certificates python3 sudo openssh-server nginx redis-server postgresql && apt-get clean; \
    else \
      dnf install -y --setopt=install_weak_deps=False \
        systemd iproute procps-ng util-linux findutils jq ca-certificates python3 sudo openssh-server nginx redis postgresql-server; \
    fi
CMD ["/sbin/init"]
