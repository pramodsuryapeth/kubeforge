import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AI_MODELS,
  CNI_OPTIONS,
  KERBEROS_HOST_ROLES,
  KUBERNETES_HOST_ROLES,
  PROVISIONING_METHODS,
  describeCniSupport,
  rolesForType,
} from '../src/config/options.ts';

test('the shipped AI choice stays stable for every project form', (): void => {
  const expected: string[] = ['KubeForge AI'];
  assert.deepEqual(AI_MODELS, expected);
});

test('host roles are selected by project type', (): void => {
  assert.deepEqual(rolesForType('kerberos'), KERBEROS_HOST_ROLES);
  assert.deepEqual(rolesForType('kubernetes'), KUBERNETES_HOST_ROLES);
  assert.equal(rolesForType('software'), null);
  assert.deepEqual(KERBEROS_HOST_ROLES, ['Worker', 'DC']);
  assert.deepEqual(KUBERNETES_HOST_ROLES, ['Control Plane', 'Worker']);
});

test('provisioning methods and CNI choices keep their documented values', (): void => {
  assert.deepEqual(PROVISIONING_METHODS, ['RKE2', 'kubeadm', 'Kubespray']);
  assert.deepEqual(CNI_OPTIONS, ['Calico', 'Cilium', 'Flannel', 'Weave', 'Canal']);
  for (const method of PROVISIONING_METHODS) {
    for (const cni of CNI_OPTIONS) {
      const description: string | null = describeCniSupport(method, cni);
      assert.ok(description, `${method} + ${cni} must expose an explicit effective adapter`);
    }
  }
  assert.equal(describeCniSupport('Unknown', 'Calico'), null);
});
