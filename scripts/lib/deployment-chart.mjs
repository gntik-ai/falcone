import { existsSync, readFileSync } from 'node:fs';

import { deepMerge, readDeploymentTopology } from './deployment-topology.mjs';
import { readDomainModel } from './domain-model.mjs';
import { readYaml } from './quality-gates.mjs';

export const ROOT_CHART_PATH = '../falcone-charts/charts/in-falcone/Chart.yaml';
export const ROOT_VALUES_PATH = '../falcone-charts/charts/in-falcone/values.yaml';
export const ROOT_SCHEMA_PATH = '../falcone-charts/charts/in-falcone/values.schema.json';
export const WRAPPER_CHART_PATH = '../falcone-charts/charts/in-falcone/charts/component-wrapper/Chart.yaml';
export const WRAPPER_SCHEMA_PATH = '../falcone-charts/charts/in-falcone/charts/component-wrapper/values.schema.json';
export const OPTIONAL_LOADBALANCER_VALUES_PATH = '../falcone-charts/charts/in-falcone/values/platform-kubernetes-loadbalancer.yaml';
export const REQUIRED_COMPONENT_ALIASES = [
  'apisix',
  'keycloak',
  'postgresql',
  'postgresqlVector',
  'documentdb',
  'ferretdb',
  'kafka',
  'observability',
  'controlPlane',
  'controlPlaneExecutor',
  'webConsole',
  'workflowWorker'
];
export const CORE_SERVICE_ALIASES = [
  'bootstrap',
  'apisix',
  'keycloak',
  'postgresql',
  'postgresqlVector',
  'documentdb',
  'ferretdb',
  'kafka',
  'seaweedfs',
  'grafana',
  'observability',
  'controlPlane',
  'controlPlaneExecutor',
  'webConsole',
  'workflowWorker',
  'eso',
  'openbao',
  'mcp'
];
export const REQUIRED_VALUE_LAYERS = ['common', 'environment', 'customer', 'platform', 'airgap', 'localOverride'];
export const RECOMMENDED_DEPLOYMENT_PROFILES = ['all-in-one', 'standard', 'ha'];
export const SUPPORTED_TLS_MODES = ['clusterManaged', 'external'];
export const SUPPORTED_LOADBALANCER_PORT_KEYS = ['api', 'console', 'identity', 'realtime'];
export const EXPECTED_SUPPORTED_PREVIOUS_VERSIONS = ['0.2.0', '0.3.0', '0.3.1'];
export const REQUIRED_BOOTSTRAP_TEMPLATES = [
  '../falcone-charts/charts/in-falcone/templates/bootstrap-rbac.yaml',
  '../falcone-charts/charts/in-falcone/templates/bootstrap-payload-configmap.yaml',
  '../falcone-charts/charts/in-falcone/templates/bootstrap-script-configmap.yaml',
  '../falcone-charts/charts/in-falcone/templates/bootstrap-job.yaml',
  '../falcone-charts/charts/in-falcone/templates/bootstrap-apisix-admin-service.yaml'
];
const REQUIRED_BOOTSTRAP_SECRET_STRATEGIES = ['kubernetesSecret', 'env', 'externalRef'];
const REQUIRED_BOOTSTRAP_ONE_SHOT_RESOURCES = ['superadmin', 'platform_realm', 'governance_catalog', 'internal_namespaces'];
const REQUIRED_BOOTSTRAP_RECONCILE_RESOURCES = ['apisix_routes', 'bootstrap_payload_config'];
const REQUIRED_APISIX_ROUTE_PREFIXES = {
  'control-plane': '/control-plane/*',
  identity: '/realms/*',
  realtime: '/realtime/*',
  console: '/*',
  health: '/health'
};
const REQUIRED_PUBLIC_API_ROUTE_NAMES = [
  'public-api-platform',
  'public-api-tenants',
  'public-api-workspaces',
  'public-api-auth',
  'public-api-postgres',
  'public-api-mongo',
  'public-api-events',
  'public-api-functions',
  'public-api-storage',
  'public-api-metrics',
  'public-api-websockets'
];
const REQUIRED_PASSTHROUGH_ROUTE_NAMES = ['native-keycloak-admin'];

export function readRootChart() {
  return readYaml(ROOT_CHART_PATH);
}

export function readRootValues() {
  return readYaml(ROOT_VALUES_PATH);
}

export function readWrapperChart() {
  return readYaml(WRAPPER_CHART_PATH);
}

export function readProfileValues(profileId) {
  return readYaml(`../falcone-charts/charts/in-falcone/values/profiles/${profileId}.yaml`);
}

function readText(filePath) {
  return readFileSync(filePath, 'utf8');
}

function normalizeDependencies(chart) {
  return chart?.dependencies ?? [];
}

function expectedLayerFile(layerName) {
  const mapping = {
    common: 'values.yaml',
    environment: 'values/dev.yaml',
    customer: 'values/customer-reference.yaml',
    platform: 'values/platform-kubernetes.yaml',
    airgap: 'values/airgap.yaml',
    localOverride: 'values/local.example.yaml'
  };

  return mapping[layerName];
}

function profilePath(profileId) {
  return `../falcone-charts/charts/in-falcone/values/profiles/${profileId}.yaml`;
}

export function resolveImageRepository(repository, globalRegistry = '') {
  const normalizedRegistry = String(globalRegistry ?? '').replace(/\/+$/, '');
  if (!normalizedRegistry) return repository;
  if (repository === normalizedRegistry || repository.startsWith(`${normalizedRegistry}/`)) {
    return repository;
  }

  const segments = String(repository).split('/');
  const first = segments[0] ?? '';
  const hasExplicitRegistry = first.includes('.') || first.includes(':') || first === 'localhost';
  const repositoryPath = hasExplicitRegistry && segments.length > 1 ? segments.slice(1).join('/') : repository;
  return `${normalizedRegistry}/${repositoryPath}`;
}

export function resolveComponentImage(values, alias) {
  const image = values?.[alias]?.image ?? {};
  const repository = resolveImageRepository(image.repository, values?.global?.imageRegistry);
  if (image.digest) {
    return `${repository}@${image.digest}`;
  }
  return `${repository}:${image.tag}`;
}

export function compareVersions(left, right) {
  const toParts = (value) =>
    String(value ?? '')
      .split(/[.-]/)
      .slice(0, 3)
      .map((part) => Number.parseInt(part, 10) || 0);

  const leftParts = toParts(left);
  const rightParts = toParts(right);

  for (let index = 0; index < 3; index += 1) {
    if (leftParts[index] > rightParts[index]) return 1;
    if (leftParts[index] < rightParts[index]) return -1;
  }

  return 0;
}

export function collectUpgradeValidationViolations(
  chart = readRootChart(),
  values = readRootValues(),
  { releaseIsUpgrade = false, currentVersion = values?.deployment?.upgrade?.currentVersion } = {}
) {
  const violations = [];
  const upgrade = values?.deployment?.upgrade ?? {};

  if (!releaseIsUpgrade || !upgrade.allowInPlace) {
    return violations;
  }

  if (typeof currentVersion !== 'string' || currentVersion.length === 0) {
    violations.push('deployment.upgrade.currentVersion is required for in-place upgrades.');
    return violations;
  }

  if ((upgrade.supportedPreviousVersions ?? []).length > 0 && !(upgrade.supportedPreviousVersions ?? []).includes(currentVersion)) {
    violations.push(`deployment.upgrade.currentVersion ${currentVersion} is not listed in supportedPreviousVersions.`);
  }

  if (!upgrade.allowDowngrade && compareVersions(currentVersion, chart?.appVersion) > 0) {
    violations.push(`deployment.upgrade.currentVersion ${currentVersion} is newer than target chart appVersion ${chart?.appVersion}.`);
  }

  return violations;
}

function collectBootstrapValueViolations(values, topology, domainModel, violations) {
  const bootstrap = values?.bootstrap;
  if (!bootstrap) {
    violations.push('Root values must define bootstrap.');
    return;
  }

  if (Object.prototype.hasOwnProperty.call(bootstrap, 'enabled')) {
    violations.push('bootstrap.enabled is no longer supported because bootstrap is core.');
  }

  if (!bootstrap?.job?.image?.repository) {
    violations.push('bootstrap.job.image.repository must be defined.');
  }

  if (!bootstrap?.job?.image?.tag) {
    violations.push('bootstrap.job.image.tag must be defined.');
  }

  if (bootstrap?.lock?.name === bootstrap?.markers?.name) {
    violations.push('bootstrap.lock.name and bootstrap.markers.name must be different resources.');
  }

  const supportedStrategies = bootstrap?.secretResolution?.supportedStrategies ?? [];
  if (JSON.stringify(supportedStrategies) !== JSON.stringify(REQUIRED_BOOTSTRAP_SECRET_STRATEGIES)) {
    violations.push(
      `bootstrap.secretResolution.supportedStrategies must equal ${REQUIRED_BOOTSTRAP_SECRET_STRATEGIES.join(', ')}.`
    );
  }

  if (
    JSON.stringify(topology?.bootstrap_policy?.supported_secret_strategies ?? []) !==
    JSON.stringify(REQUIRED_BOOTSTRAP_SECRET_STRATEGIES)
  ) {
    violations.push('Deployment topology bootstrap_policy.supported_secret_strategies must align with chart bootstrap support.');
  }

  const secretSources = bootstrap?.secretResolution?.sources ?? {};
  if (Object.keys(secretSources).length === 0) {
    violations.push('bootstrap.secretResolution.sources must not be empty.');
  }

  for (const [name, source] of Object.entries(secretSources)) {
    if (!REQUIRED_BOOTSTRAP_SECRET_STRATEGIES.includes(source?.strategy)) {
      violations.push(`bootstrap secret source ${name} must use a supported strategy.`);
    }

    if (typeof source?.envVarName !== 'string' || source.envVarName.length === 0) {
      violations.push(`bootstrap secret source ${name} must define envVarName.`);
    }

    if ('value' in (source ?? {})) {
      violations.push(`bootstrap secret source ${name} must not inline raw values.`);
    }

    if (source?.strategy === 'kubernetesSecret') {
      if (!source?.existingSecret?.name || !source?.existingSecret?.key) {
        violations.push(`bootstrap secret source ${name} must define existingSecret.name and existingSecret.key.`);
      }
    }

    if (source?.strategy === 'externalRef') {
      if (!source?.externalRef?.provider || !source?.externalRef?.reference) {
        violations.push(`bootstrap secret source ${name} must define externalRef.provider and externalRef.reference.`);
      }
    }
  }

  for (const alias of ['keycloak', 'apisix']) {
    if (!values?.[alias]) {
      violations.push(`bootstrap baseline requires ${alias} core values to be present.`);
    }
  }

  const governanceCatalog = bootstrap?.oneShot?.governanceCatalog ?? {};
  const domainCatalog = domainModel?.governance_catalogs ?? {};
  if (JSON.stringify(governanceCatalog.plans ?? []) !== JSON.stringify(domainCatalog.plans ?? [])) {
    violations.push('bootstrap.oneShot.governanceCatalog.plans must mirror the canonical domain-model governance catalog.');
  }

  if (JSON.stringify(governanceCatalog.quotaPolicies ?? []) !== JSON.stringify(domainCatalog.quota_policies ?? [])) {
    violations.push(
      'bootstrap.oneShot.governanceCatalog.quotaPolicies must mirror the canonical domain-model quota policy catalog.'
    );
  }

  if (JSON.stringify(governanceCatalog.deploymentProfiles ?? []) !== JSON.stringify(domainCatalog.deployment_profiles ?? [])) {
    violations.push(
      'bootstrap.oneShot.governanceCatalog.deploymentProfiles must mirror the canonical domain-model deployment profile catalog.'
    );
  }

  const internalNamespaces = bootstrap?.oneShot?.internalNamespaces ?? {};
  if (!Array.isArray(internalNamespaces?.openwhisk) || internalNamespaces.openwhisk.length === 0) {
    violations.push('bootstrap.oneShot.internalNamespaces.openwhisk must define at least one namespace.');
  }

  if (!Array.isArray(internalNamespaces?.storage?.buckets) || internalNamespaces.storage.buckets.length === 0) {
    violations.push('bootstrap.oneShot.internalNamespaces.storage.buckets must define at least one bucket prefix set.');
  }

  const keycloakBootstrap = bootstrap?.oneShot?.keycloak ?? {};
  if (!Array.isArray(keycloakBootstrap?.realmRoles) || keycloakBootstrap.realmRoles.length < 4) {
    violations.push('bootstrap.oneShot.keycloak.realmRoles must define the platform and tenant/workspace role baseline.');
  }

  for (const role of ['tenant_owner', 'tenant_developer', 'tenant_viewer', 'workspace_owner', 'workspace_viewer', 'workspace_service_account']) {
    if (!(keycloakBootstrap?.realmRoles ?? []).includes(role)) {
      violations.push(`bootstrap.oneShot.keycloak.realmRoles must include ${role}.`);
    }
  }

  const keycloakClientScopes = keycloakBootstrap?.clientScopes ?? [];
  const requiredClientScopeNames = ['tenant-context', 'workspace-context', 'plan-context', 'workspace-roles'];
  for (const scopeName of requiredClientScopeNames) {
    if (!keycloakClientScopes.some((scope) => scope?.name === scopeName)) {
      violations.push(`bootstrap.oneShot.keycloak.clientScopes must include ${scopeName}.`);
    }
  }

  const keycloakClients = keycloakBootstrap?.clients ?? [];
  for (const clientId of ['in-falcone-gateway', 'in-falcone-console']) {
    if (!keycloakClients.some((client) => client?.clientId === clientId)) {
      violations.push(`bootstrap.oneShot.keycloak.clients must include ${clientId}.`);
    }
  }

  const keycloakRealmLogin = keycloakBootstrap?.realm?.login ?? {};
  if (keycloakRealmLogin.registrationAllowed !== true) {
    violations.push('bootstrap.oneShot.keycloak.realm.login.registrationAllowed must remain true for console self-service signup.');
  }
  if (keycloakRealmLogin.verifyEmail !== true) {
    violations.push('bootstrap.oneShot.keycloak.realm.login.verifyEmail must remain true for activation-aware signup.');
  }
  if (keycloakRealmLogin.resetPasswordAllowed !== true) {
    violations.push('bootstrap.oneShot.keycloak.realm.login.resetPasswordAllowed must remain true for password recovery.');
  }

  const consoleClient = keycloakClients.find((client) => client?.clientId === 'in-falcone-console') ?? {};
  if (consoleClient.directAccessGrantsEnabled !== true) {
    violations.push('bootstrap.oneShot.keycloak.clients[in-falcone-console].directAccessGrantsEnabled must remain true for console login flows.');
  }

  const webConsoleAuth = values?.webConsole?.auth ?? {};
  for (const field of ['issuerUrl', 'realm', 'clientId', 'loginPath', 'signupPath', 'pendingActivationPath', 'suspendedPath', 'credentialsExpiredPath', 'passwordRecoveryPath']) {
    if (typeof webConsoleAuth?.[field] !== 'string' || webConsoleAuth[field].length === 0) {
      violations.push(`webConsole.auth.${field} must be defined.`);
    }
  }

  const policy = webConsoleAuth?.autoSignupPolicy ?? {};
  if (!['disabled', 'approval_required', 'auto_activate'].includes(policy?.globalMode)) {
    violations.push('webConsole.auth.autoSignupPolicy.globalMode must use a supported mode.');
  }

  for (const environment of ['dev', 'sandbox', 'staging', 'prod']) {
    if (!['disabled', 'approval_required', 'auto_activate'].includes(policy?.environmentModes?.[environment])) {
      violations.push(`webConsole.auth.autoSignupPolicy.environmentModes.${environment} must use a supported mode.`);
    }
  }

  for (const plan of domainCatalog.plans ?? []) {
    if (!['disabled', 'approval_required', 'auto_activate'].includes(policy?.planModes?.[plan.slug])) {
      violations.push(`webConsole.auth.autoSignupPolicy.planModes.${plan.slug} must use a supported mode.`);
    }
  }

  for (const statusKey of ['pending_activation', 'account_suspended', 'credentials_expired']) {
    if (typeof webConsoleAuth?.statusMessages?.[statusKey] !== 'string' || webConsoleAuth.statusMessages[statusKey].length === 0) {
      violations.push(`webConsole.auth.statusMessages.${statusKey} must be defined.`);
    }
  }

  const expirationPolicies = webConsoleAuth?.expirationPolicies ?? {};
  for (const field of ['defaultTtl', 'maxTtl']) {
    if (typeof expirationPolicies?.invitations?.[field] !== 'string' || expirationPolicies.invitations[field].length === 0) {
      violations.push(`webConsole.auth.expirationPolicies.invitations.${field} must be defined.`);
    }
  }
  if (typeof expirationPolicies?.invitations?.allowOverride !== 'boolean') {
    violations.push('webConsole.auth.expirationPolicies.invitations.allowOverride must be boolean.');
  }
  for (const field of ['passwordMaxAge', 'gracePeriod', 'recoveryTokenTtl']) {
    if (typeof expirationPolicies?.humanCredentials?.[field] !== 'string' || expirationPolicies.humanCredentials[field].length === 0) {
      violations.push(`webConsole.auth.expirationPolicies.humanCredentials.${field} must be defined.`);
    }
  }
  for (const field of ['defaultTtl', 'maxTtl', 'rotateBefore']) {
    if (typeof expirationPolicies?.serviceCredentials?.[field] !== 'string' || expirationPolicies.serviceCredentials[field].length === 0) {
      violations.push(`webConsole.auth.expirationPolicies.serviceCredentials.${field} must be defined.`);
    }
  }
  for (const field of ['maxLifetime', 'idleTimeout', 'refreshTokenMaxAge']) {
    if (typeof expirationPolicies?.sessions?.[field] !== 'string' || expirationPolicies.sessions[field].length === 0) {
      violations.push(`webConsole.auth.expirationPolicies.sessions.${field} must be defined.`);
    }
  }

  if (!keycloakBootstrap?.tenantRealmTemplate?.realmIdPattern) {
    violations.push('bootstrap.oneShot.keycloak.tenantRealmTemplate.realmIdPattern must be defined.');
  }

  if (!keycloakBootstrap?.tenantRealmTemplate?.workspaceClientTemplate?.clientIdPattern) {
    violations.push('bootstrap.oneShot.keycloak.tenantRealmTemplate.workspaceClientTemplate.clientIdPattern must be defined.');
  }

  if (!keycloakBootstrap?.tenantRealmTemplate?.serviceAccountTemplate?.credentialRefPattern) {
    violations.push('bootstrap.oneShot.keycloak.tenantRealmTemplate.serviceAccountTemplate.credentialRefPattern must be defined.');
  }

  if (!values?.gatewayPolicy?.oidc?.enabled) {
    violations.push('gatewayPolicy.oidc.enabled must remain true in root values.');
  }

  const routeIds = new Set();
  const routes = bootstrap?.reconcile?.apisix?.routes ?? [];
  const routeNames = new Set(routes.map((route) => route.name));
  for (const routeName of [...Object.keys(REQUIRED_APISIX_ROUTE_PREFIXES), ...REQUIRED_PUBLIC_API_ROUTE_NAMES, ...REQUIRED_PASSTHROUGH_ROUTE_NAMES]) {
    if (!routeNames.has(routeName)) {
      violations.push(`bootstrap.reconcile.apisix.routes must include ${routeName}.`);
    }
  }

  for (const route of routes) {
    if (routeIds.has(route.routeId)) {
      violations.push(`bootstrap APISIX route ${route.routeId} must be unique.`);
    }
    routeIds.add(route.routeId);

    if (route.name in REQUIRED_APISIX_ROUTE_PREFIXES && REQUIRED_APISIX_ROUTE_PREFIXES[route.name] !== route.uri) {
      violations.push(`bootstrap APISIX route ${route.name} must use uri ${REQUIRED_APISIX_ROUTE_PREFIXES[route.name]}.`);
    }

    if (!REQUIRED_COMPONENT_ALIASES.includes(route?.upstream?.component)) {
      violations.push(`bootstrap APISIX route ${route.name} references unknown upstream component ${String(route?.upstream?.component)}.`);
    }

    if (route?.upstream?.component === 'keycloak') {
      const rewrite = route.plugins?.['proxy-rewrite'];
      const paths = [
        route.uri,
        ...(route.uris ?? []),
        rewrite?.uri,
        ...(rewrite?.regex_uri ?? []).filter((_, index) => index % 2 === 1)
      ];
      if (paths.some((path) => /^\/auth(?:\/|$)/.test(path))) {
        violations.push(`bootstrap APISIX route ${route.name} must not match or rewrite to the legacy Keycloak /auth prefix.`);
      }
    }
  }

  if (!bootstrap?.reconcile?.apisix?.adminService?.enabled) {
    violations.push('bootstrap.reconcile.apisix.adminService.enabled must remain true for bootstrap route reconciliation.');
  }

  if ((topology?.bootstrap_policy?.one_shot_resources ?? []).join(',') !== REQUIRED_BOOTSTRAP_ONE_SHOT_RESOURCES.join(',')) {
    violations.push('Deployment topology bootstrap_policy.one_shot_resources must align with the chart one-shot bootstrap contract.');
  }

  if ((topology?.bootstrap_policy?.reconcile_each_upgrade ?? []).join(',') !== REQUIRED_BOOTSTRAP_RECONCILE_RESOURCES.join(',')) {
    violations.push(
      'Deployment topology bootstrap_policy.reconcile_each_upgrade must align with the chart bootstrap reconciliation contract.'
    );
  }
}

function collectBootstrapTemplateViolations(violations) {
  for (const path of REQUIRED_BOOTSTRAP_TEMPLATES) {
    if (!existsSync(path)) {
      violations.push(`Required bootstrap template ${path} is missing.`);
    }
  }

  if (violations.some((violation) => violation.includes('Required bootstrap template'))) {
    return;
  }

  const jobTemplate = readText('../falcone-charts/charts/in-falcone/templates/bootstrap-job.yaml');
  const scriptTemplate = readText('../falcone-charts/charts/in-falcone/templates/bootstrap-script-configmap.yaml');
  const payloadTemplate = readText('../falcone-charts/charts/in-falcone/templates/bootstrap-payload-configmap.yaml');
  const rbacTemplate = readText('../falcone-charts/charts/in-falcone/templates/bootstrap-rbac.yaml');
  const adminServiceTemplate = readText('../falcone-charts/charts/in-falcone/templates/bootstrap-apisix-admin-service.yaml');

  if (!jobTemplate.includes('helm.sh/hook: post-install,post-upgrade')) {
    violations.push('bootstrap job template must run as a post-install/post-upgrade Helm hook.');
  }

  if (!jobTemplate.includes('serviceAccountName: {{ include "in-falcone.bootstrapServiceAccountName" . }}')) {
    violations.push('bootstrap job template must use the dedicated bootstrap service account.');
  }

  if (!jobTemplate.includes('name: tmp') || !jobTemplate.includes('emptyDir: {}')) {
    violations.push('bootstrap job template must mount a writable /tmp volume for read-only root filesystems.');
  }

  for (const marker of ['create-only bootstrap phase', 'upgrade reconciliation phase', 'bootstrap marker already matches']) {
    if (!scriptTemplate.includes(marker)) {
      violations.push(`bootstrap script template must include ${marker}.`);
    }
  }

  for (const marker of [
    'ensure_keycloak_realm',
    'ensure_keycloak_role_from_file',
    'ensure_keycloak_client_scope',
    'ensure_keycloak_client',
    'ensure_keycloak_superadmin',
    'ensure_apisix_route',
    'acquire_lock'
  ]) {
    if (!scriptTemplate.includes(marker)) {
      violations.push(`bootstrap script template must implement ${marker}.`);
    }
  }

  for (const marker of [
    'tenant-realm-template.json',
    'client-scope-{{ .name }}.json',
    'client-{{ .clientId }}.json',
    'governance-plans.json',
    'governance-quota-policies.json',
    'internal-namespaces.json'
  ]) {
    if (!payloadTemplate.includes(marker)) {
      violations.push(`bootstrap payload template must include ${marker}.`);
    }
  }

  if (!rbacTemplate.includes('resources:\n      - configmaps')) {
    violations.push('bootstrap RBAC template must grant configmap access for markers and locks.');
  }

  if (!adminServiceTemplate.includes('targetPort: {{ .Values.bootstrap.reconcile.apisix.adminService.targetPort }}')) {
    violations.push('bootstrap APISIX admin service template must expose the configured admin targetPort.');
  }
}

export function collectDeploymentChartViolations(
  chart = readRootChart(),
  values = readRootValues(),
  topology = readDeploymentTopology(),
  wrapperChart = readWrapperChart(),
  domainModel = readDomainModel()
) {
  const violations = [];

  // The pinned chart does not yet feed this value to the control-plane saga,
  // and kind mounts a canonical route table with this fixed audience (#980).
  if (values?.gateway?.mongoBearer?.tenantAudience !== 'falcone-data-api') {
    violations.push('gateway.mongoBearer.tenantAudience must remain falcone-data-api until the control-plane provisioner and kind routes consume the configured audience.');
  }

  if (chart?.apiVersion !== 'v2') {
    violations.push('Root deployment chart must use apiVersion v2.');
  }

  if (chart?.type !== 'application') {
    violations.push('Root deployment chart must be an application chart.');
  }

  if (wrapperChart?.name !== 'component-wrapper') {
    violations.push('Wrapper chart must be named component-wrapper.');
  }

  if (wrapperChart?.type !== 'application') {
    violations.push('Wrapper chart must be an application chart.');
  }

  const dependencies = normalizeDependencies(chart);
  const wrapperDependencies = dependencies.filter((dep) => dep.name === 'component-wrapper');
  if (wrapperDependencies.length !== REQUIRED_COMPONENT_ALIASES.length) {
    violations.push(`Root chart must declare ${REQUIRED_COMPONENT_ALIASES.length} aliased wrapper dependencies.`);
  }

  for (const alias of REQUIRED_COMPONENT_ALIASES) {
    const dependency = wrapperDependencies.find((entry) => entry.alias === alias);
    if (!dependency) {
      violations.push(`Missing wrapper dependency alias ${alias}.`);
      continue;
    }

    if (dependency.name !== 'component-wrapper') {
      violations.push(`Dependency ${alias} must point to the component-wrapper chart.`);
    }

    if (dependency.repository !== 'file://./charts/component-wrapper') {
      violations.push(`Dependency ${alias} must use the local wrapper repository file://./charts/component-wrapper.`);
    }

    if (alias === 'workflowWorker') {
      if (dependency.condition !== 'temporal.enabled') {
        violations.push('Dependency workflowWorker must declare the condition temporal.enabled.');
      }
    } else if ('condition' in dependency) {
      violations.push(`Dependency ${alias} must not declare a condition; platform services are core.`);
    }
  }

  if (typeof values?.temporal?.enabled !== 'boolean') {
    violations.push('temporal.enabled must be a boolean (true or false).');
  }

  for (const alias of CORE_SERVICE_ALIASES) {
    const block = values?.[alias];
    if (block && typeof block === 'object' && Object.prototype.hasOwnProperty.call(block, 'enabled')) {
      violations.push(`${alias}.enabled must not be present in root values; platform services are core.`);
    }
  }

  if (
    values?.controlPlane?.functionExecutor &&
    Object.prototype.hasOwnProperty.call(values.controlPlane.functionExecutor, 'enabled')
  ) {
    violations.push('controlPlane.functionExecutor.enabled must not be present; function executor RBAC is core.');
  }

  const temporalUI = values?.temporal?.ui;
  if (!temporalUI || typeof temporalUI !== 'object' || Array.isArray(temporalUI)) {
    violations.push('temporal.ui must be an object with boolean enabled and disableWriteActions settings.');
  } else {
    for (const key of ['enabled', 'disableWriteActions']) {
      if (typeof temporalUI[key] !== 'boolean') {
        violations.push(`temporal.ui.${key} must be a boolean (true or false).`);
      }
    }
  }

  if (typeof values?.temporal?.networkPolicy?.enabled !== 'boolean') {
    violations.push('temporal.networkPolicy.enabled must be a boolean (true or false).');
  }

  if (
    temporalUI?.enabled === true &&
    temporalUI.disableWriteActions === false &&
    values?.temporal?.networkPolicy?.enabled === false
  ) {
    violations.push('Temporal UI write actions require the UI to be NetworkPolicy-restricted: set temporal.networkPolicy.enabled=true or temporal.ui.disableWriteActions=true.');
  }

  for (const alias of REQUIRED_COMPONENT_ALIASES) {
    const component = values?.[alias];
    if (!component) {
      violations.push(`Root values must define component block ${alias}.`);
      continue;
    }

    if (component?.wrapper?.componentId == null || component.wrapper.componentId.length === 0) {
      violations.push(`Component ${alias} must define wrapper.componentId.`);
    }

    if (!component?.image?.repository) {
      violations.push(`Component ${alias} must define image.repository.`);
    }

    if (!component?.service?.portName) {
      violations.push(`Component ${alias} must define service.portName.`);
    }

    if (component?.persistence?.enabled && !component?.persistence?.existingClaim && !component?.persistence?.size) {
      violations.push(`Component ${alias} must define persistence.size when persistence is enabled without existingClaim.`);
    }

    const tokenRequiredAliases = new Set(['controlPlane', 'controlPlaneExecutor']);
    if (!tokenRequiredAliases.has(alias) && component?.serviceAccount?.automountToken !== false) {
      violations.push(`Component ${alias} must disable serviceAccount automountToken by default.`);
    }

    if (tokenRequiredAliases.has(alias) && component?.serviceAccount?.automountToken !== true) {
      violations.push(`Component ${alias} must enable serviceAccount automountToken for Kubernetes/OpenBao auth.`);
    }

    if (component?.securityContext?.runAsNonRoot !== true) {
      violations.push(`Component ${alias} must set securityContext.runAsNonRoot=true.`);
    }
  }

  const layerMap = values?.deployment?.valuesLayers ?? {};
  for (const layer of REQUIRED_VALUE_LAYERS) {
    if (!(layer in layerMap)) {
      violations.push(`deployment.valuesLayers must include ${layer}.`);
      continue;
    }

    const expected = expectedLayerFile(layer);
    if (layerMap[layer] !== expected) {
      violations.push(`deployment.valuesLayers.${layer} must point to ${expected}.`);
    }

    const absolutePath = `../falcone-charts/charts/in-falcone/${layerMap[layer]}`;
    if (!existsSync(absolutePath)) {
      violations.push(`Referenced values layer file ${absolutePath} does not exist.`);
    }
  }

  const inheritanceOrder = values?.config?.inheritanceOrder ?? [];
  const expectedInheritanceOrder = [...REQUIRED_VALUE_LAYERS, 'secretRefs'];
  if (JSON.stringify(inheritanceOrder) !== JSON.stringify(expectedInheritanceOrder)) {
    violations.push(`config.inheritanceOrder must equal ${expectedInheritanceOrder.join(' -> ')}.`);
  }

  if (values?.global?.airgap?.enabled && !values?.global?.privateRegistry?.registry) {
    violations.push('global.privateRegistry.registry must be set when global.airgap.enabled=true.');
  }

  if (values?.global?.privateRegistry?.enabled && (values?.global?.privateRegistry?.pullSecretNames ?? []).length === 0) {
    violations.push('global.privateRegistry.pullSecretNames must not be empty when the private registry is enabled.');
  }

  if (values?.publicSurface?.tls?.mode && !SUPPORTED_TLS_MODES.includes(values.publicSurface.tls.mode)) {
    violations.push(`publicSurface.tls.mode must be one of ${SUPPORTED_TLS_MODES.join(', ')}.`);
  }

  const loadBalancerPorts = values?.publicSurface?.loadBalancer?.ports ?? {};
  for (const surface of SUPPORTED_LOADBALANCER_PORT_KEYS) {
    if (typeof loadBalancerPorts[surface] !== 'number') {
      violations.push(`publicSurface.loadBalancer.ports.${surface} must be a numeric service port.`);
    }
  }

  const recommendedProfiles = values?.deployment?.recommendedProfiles ?? {};
  if (recommendedProfiles.default !== 'standard') {
    violations.push('deployment.recommendedProfiles.default must be standard.');
  }

  if (recommendedProfiles.pathPattern !== 'values/profiles/{profile}.yaml') {
    violations.push('deployment.recommendedProfiles.pathPattern must be values/profiles/{profile}.yaml.');
  }

  if (JSON.stringify(recommendedProfiles.supported ?? []) !== JSON.stringify(RECOMMENDED_DEPLOYMENT_PROFILES)) {
    violations.push('deployment.recommendedProfiles.supported must list all-in-one, standard, and ha in order.');
  }

  if (values?.deployment?.profile !== recommendedProfiles.default) {
    violations.push('Base values must use the default deployment.profile.');
  }

  for (const profileId of RECOMMENDED_DEPLOYMENT_PROFILES) {
    const absolutePath = profilePath(profileId);
    if (!existsSync(absolutePath)) {
      violations.push(`Recommended deployment profile overlay ${absolutePath} is missing.`);
      continue;
    }

    const profileValues = readProfileValues(profileId);
    if (profileValues?.deployment?.profile !== profileId) {
      violations.push(`Deployment profile overlay ${profileId} must set deployment.profile=${profileId}.`);
    }
  }

  const standardValues = deepMerge(structuredClone(values), readProfileValues('standard'));
  const allInOneValues = deepMerge(structuredClone(values), readProfileValues('all-in-one'));
  const haValues = deepMerge(structuredClone(values), readProfileValues('ha'));

  if (allInOneValues?.controlPlane?.replicas > standardValues?.controlPlane?.replicas) {
    violations.push('all-in-one profile must not scale controlPlane above standard.');
  }

  if (allInOneValues?.webConsole?.replicas > standardValues?.webConsole?.replicas) {
    violations.push('all-in-one profile must not scale webConsole above standard.');
  }

  if (haValues?.apisix?.replicas < standardValues?.apisix?.replicas) {
    violations.push('ha profile must scale apisix to at least the standard profile replica count.');
  }

  if (haValues?.controlPlane?.replicas < standardValues?.controlPlane?.replicas) {
    violations.push('ha profile must scale controlPlane to at least the standard profile replica count.');
  }

  if (haValues?.webConsole?.replicas < standardValues?.webConsole?.replicas) {
    violations.push('ha profile must scale webConsole to at least the standard profile replica count.');
  }

  if (!existsSync(OPTIONAL_LOADBALANCER_VALUES_PATH)) {
    violations.push(`Optional exposure overlay ${OPTIONAL_LOADBALANCER_VALUES_PATH} is missing.`);
  } else {
    const loadBalancerOverlay = readYaml(OPTIONAL_LOADBALANCER_VALUES_PATH);
    if (loadBalancerOverlay?.platform?.network?.exposureKind !== 'LoadBalancer') {
      violations.push('platform-kubernetes-loadbalancer overlay must set platform.network.exposureKind=LoadBalancer.');
    }
    if (loadBalancerOverlay?.publicSurface?.tls?.mode !== 'external') {
      violations.push('platform-kubernetes-loadbalancer overlay must set publicSurface.tls.mode=external.');
    }
  }

  const upgrade = values?.deployment?.upgrade ?? {};
  if (upgrade.allowInPlace !== true) {
    violations.push('deployment.upgrade.allowInPlace must be true.');
  }

  if (JSON.stringify(upgrade.supportedPreviousVersions ?? []) !== JSON.stringify(EXPECTED_SUPPORTED_PREVIOUS_VERSIONS)) {
    violations.push(`deployment.upgrade.supportedPreviousVersions must equal ${EXPECTED_SUPPORTED_PREVIOUS_VERSIONS.join(', ')}.`);
  }

  if (upgrade.allowDowngrade !== false) {
    violations.push('deployment.upgrade.allowDowngrade must be false by default.');
  }

  if (upgrade.strategy !== 'rolling') {
    violations.push('deployment.upgrade.strategy must be rolling.');
  }

  if ((topology?.configuration_policy?.helm_value_layers ?? []).join(',') !== REQUIRED_VALUE_LAYERS.join(',')) {
    violations.push('Deployment topology contract must expose the same Helm layer order as the chart.');
  }

  const contractAliases = topology?.packaging_guidance?.component_aliases ?? [];
  if (JSON.stringify(contractAliases) !== JSON.stringify(REQUIRED_COMPONENT_ALIASES)) {
    violations.push('Deployment topology packaging_guidance.component_aliases must align with the chart dependency aliases.');
  }

  if (JSON.stringify(topology?.packaging_guidance?.deployment_profiles ?? []) !== JSON.stringify(RECOMMENDED_DEPLOYMENT_PROFILES)) {
    violations.push('Deployment topology packaging_guidance.deployment_profiles must align with the chart deployment profiles.');
  }

  if (topology?.packaging_guidance?.profile_values_path !== '../falcone-charts/charts/in-falcone/values/profiles/{profile}.yaml') {
    violations.push('Deployment topology packaging_guidance.profile_values_path must point to ../falcone-charts/charts/in-falcone/values/profiles/{profile}.yaml.');
  }

  if (JSON.stringify(topology?.configuration_policy?.optional_helm_value_layers ?? []) !== JSON.stringify(['profile'])) {
    violations.push('Deployment topology configuration_policy.optional_helm_value_layers must equal [profile].');
  }

  for (const [surface, binding] of Object.entries(values?.publicSurface?.bindings ?? {})) {
    const component = values?.[binding.component];
    if (!binding.serviceName && !component) {
      violations.push(`Public surface ${surface} references missing component ${binding.component}.`);
    }
  }

  // Documentation packaging guides (README, architecture topology) are
  // intentionally absent in the code-only audit baseline; only the code/config
  // schema artifacts are required here.
  for (const path of [
    ROOT_SCHEMA_PATH,
    WRAPPER_SCHEMA_PATH
  ]) {
    if (!existsSync(path)) {
      violations.push(`Required deployment packaging artifact ${path} is missing.`);
    }
  }

  collectBootstrapValueViolations(values, topology, domainModel, violations);
  collectBootstrapTemplateViolations(violations);

  return violations;
}
