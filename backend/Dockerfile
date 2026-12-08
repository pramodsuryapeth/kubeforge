# KubeForge backend (Node/Express + TypeScript). Build context: ./backend
FROM node:24.23.0-alpine3.24
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
COPY vendor ./vendor
RUN npm ci --omit=dev && npm cache clean --force
# Kubespray provisioning runs ansible-playbook from the backend, not on the VMs.
# These are the non-ansible packages from Kubespray's requirements.txt; baking
# them in means a slow PyPI cannot break the first boot.
RUN apk add --no-cache ansible py3-jmespath py3-jsonschema py3-netaddr
COPY . .
RUN chown -R node:node /app
USER node
EXPOSE 5000
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=5 \
  CMD wget -qO- http://127.0.0.1:5000/api/health >/dev/null || exit 1
CMD ["node", "--experimental-strip-types", "server.ts"]
