local core = require("apisix.core")
local lrucache = require("resty.lrucache")

local plugin_name = "scope-enforcement"
local _M = { version = 0.1, priority = 2900, name = plugin_name }
local requirements_cache = lrucache.new(200)
local privilege_domain_cache = lrucache.new(200)
local function_subdomain_cache = lrucache.new(200)
-- Reuses the same plan-capability resolution path as entitlement checks (design D2):
-- caches the resolved per-tenant requests/minute ceiling keyed by plan id.
local plan_rate_limit_cache = lrucache.new(200)

local schema = {
  type = "object",
  properties = {
    required_scopes = { type = "array", items = { type = "string" } },
    required_entitlements = { type = "array", items = { type = "string" } },
    workspace_scoped = { type = "boolean", default = true },
    -- Static per-route requests/minute floor from the qosProfile YAML; used as the
    -- fallback when the per-tenant plan quota cannot be resolved (D3) and as the
    -- grace-period floor (limitCeiling: max_of_plan_and_static, D-risk mitigation).
    static_requests_per_minute = { type = "integer", minimum = 0 },
    -- The plan quota metric key carrying the per-tenant requests/minute ceiling.
    rate_limit_metric_key = { type = "string", default = "tenant.api_requests_per_minute.max" }
  }
}

_M.schema = schema

local function split_scopes(scope_claim)
  if type(scope_claim) == "table" then return scope_claim end
  local scopes = {}
  if type(scope_claim) ~= "string" then return scopes end
  for token in string.gmatch(scope_claim, "%S+") do table.insert(scopes, token) end
  return scopes
end

local function normalize_string_array(items)
  if type(items) == "table" then return items end
  if type(items) == "string" then return { items } end
  return {}
end

local function get_claims(ctx)
  local claims = (ctx.var and ctx.var.jwt_claims) or ctx.jwt_auth_payload or ctx.authenticated_consumer and ctx.authenticated_consumer.claims
  if not claims then return nil end
  local realm_roles = normalize_string_array(claims.realm_access and claims.realm_access.roles)
  local service_account = claims.actor_type == "service_account" or claims.actor_type == "workspace_service_account"
    or (type(claims.preferred_username) == "string" and claims.preferred_username:match("^service%-account%-") ~= nil)
    or (type(claims.sub) == "string" and claims.sub:match("^service%-account%-") ~= nil)
  for _, role in ipairs(realm_roles) do
    if role == "workspace_service_account" then service_account = true end
  end
  return {
    service_account = service_account,
    scopes = split_scopes(claims.scope or claims.scp or {}),
    workspace_id = claims.workspace_id,
    tenant_id = claims.tenant_id,
    plan_id = claims.plan_id,
    role = claims.role,
    realm_roles = realm_roles,
    actor_id = claims.sub or claims.client_id or "anonymous",
    actor_type = claims.actor_type or "user",
    privilege_domain = claims.privilege_domain,
    function_subdomains = normalize_string_array(claims.function_privileges or claims.function_subdomains)
  }
end

local function array_to_set(items)
  local set = {}
  for _, item in ipairs(items or {}) do set[item] = true end
  return set
end

local function missing_items(have_items, need_items)
  local set = array_to_set(have_items)
  local missing = {}
  for _, item in ipairs(need_items or {}) do if not set[item] then table.insert(missing, item) end end
  return missing
end

local function extract_workspace_id(ctx)
  local uri = (ctx.var and ctx.var.uri) or ""
  return string.match(uri, "/workspaces/([^/]+)")
end

local function deny(ctx, status, code, detail)
  core.response.set_header("Content-Type", "application/json")
  return status, {
    status = status,
    code = code,
    message = detail and detail.message or code,
    detail = detail or {},
    requestId = (ctx.var and ctx.var.request_id) or "",
    correlationId = (ctx.var and (ctx.var.http_x_correlation_id or ctx.var.request_id)) or "",
    timestamp = os.date("!%Y-%m-%dT%H:%M:%SZ"),
    resource = (ctx.var and ctx.var.uri) or ""
  }
end

local function resolve_requirements(conf, ctx)
  if conf.required_scopes and #conf.required_scopes > 0 then return conf end
  local cache_key = ((ctx.var and ctx.var.request_method) or "GET") .. ":" .. ((ctx.var and ctx.var.uri) or "")
  local cached = requirements_cache:get(cache_key)
  if cached then return cached end
  return nil
end

local function emit_denial_event(_, payload)
  local http = require("resty.http")
  local client = http.new()
  client:set_timeout(200)
  client:request_uri(os.getenv("SCOPE_ENFORCEMENT_SIDECAR_URL") or "http://127.0.0.1:19092/denials", { method = "POST", body = core.json.encode(payload), headers = { ["Content-Type"] = "application/json" } })
end

local function emit_privilege_domain_denied_event(_, payload)
  emit_denial_event(nil, payload)
end

local function emit_function_privilege_denied_event(_, payload)
  emit_denial_event(nil, payload)
end

local function env_bool(name, default)
  local value = os.getenv(name)
  if value == nil then return default end
  return tostring(value) == "true"
end

local function cache_ttl_seconds()
  return tonumber(os.getenv("PRIVILEGE_DOMAIN_CACHE_TTL_SECONDS") or "60") or 60
end

local function function_cache_ttl_seconds()
  return tonumber(os.getenv("FUNCTION_PRIVILEGE_CACHE_TTL_SECONDS") or "60") or 60
end

function _M.fetch_endpoint_privilege_domain(_, _)
  return nil
end

function _M.fetch_endpoint_function_subdomain(_, _)
  return nil
end

function _M.invalidate_privilege_domain_cache()
  privilege_domain_cache:flush_all()
end

function _M.invalidate_function_subdomain_cache()
  function_subdomain_cache:flush_all()
end

function _M.resolve_required_domain(method, path)
  local cache_key = method .. ":" .. path
  local cached = privilege_domain_cache:get(cache_key)
  if cached then return cached, true end
  local required_domain = _M.fetch_endpoint_privilege_domain(method, path)
  if required_domain then privilege_domain_cache:set(cache_key, required_domain, cache_ttl_seconds()) end
  return required_domain, false
end

function _M.resolve_required_function_subdomain(method, path)
  local cache_key = method .. ":" .. path
  local cached = function_subdomain_cache:get(cache_key)
  if cached then return cached, true end
  local required_subdomain = _M.fetch_endpoint_function_subdomain(method, path)
  if required_subdomain then function_subdomain_cache:set(cache_key, required_subdomain, function_cache_ttl_seconds()) end
  return required_subdomain, false
end

function _M.evaluate_privilege_domain(ctx, claims)
  local method = ctx.var.request_method
  local path = ctx.var.uri
  local credential_domain = (ctx.var and ctx.var.http_x_api_key_domain) or (claims and claims.privilege_domain) or "none"
  local required_domain = nil
  local _, cache_hit = nil, false
  required_domain, cache_hit = _M.resolve_required_domain(method, path)
  local enforcement_enabled = env_bool("PRIVILEGE_DOMAIN_ENFORCEMENT_ENABLED", false)

  if claims.role == "platform_admin" then
    core.request.set_header(ctx, "X-Privilege-Domain", "platform_admin")
    return nil, { bypassed = true, cache_hit = cache_hit }
  end

  if required_domain == nil then
    if enforcement_enabled then
      return core.response.exit(403, {
        error = "CONFIG_ERROR",
        requiredDomain = nil,
        credentialDomain = credential_domain
      })
    end
    core.request.set_header(ctx, "X-Privilege-Domain", credential_domain)
    return nil, { bypassed = false, cache_hit = cache_hit }
  end

  if credential_domain ~= required_domain then
    ngx.timer.at(0, emit_privilege_domain_denied_event, {
      eventType = "privilege_domain_denied",
      tenantId = claims.tenant_id,
      workspaceId = claims.workspace_id,
      actorId = claims.actor_id,
      actorType = claims.actor_type,
      credentialDomain = credential_domain,
      requiredDomain = required_domain,
      httpMethod = method,
      requestPath = path,
      correlationId = (ctx.var.http_x_correlation_id or ctx.var.request_id),
      occurredAt = os.date("!%Y-%m-%dT%H:%M:%SZ")
    })
    if enforcement_enabled then
      return core.response.exit(403, {
        error = "PRIVILEGE_DOMAIN_MISMATCH",
        requiredDomain = required_domain,
        credentialDomain = credential_domain
      })
    end
  end

  core.request.set_header(ctx, "X-Privilege-Domain", credential_domain)
  return nil, { bypassed = false, cache_hit = cache_hit }
end

function _M.evaluate_function_subdomain(ctx, claims)
  local method = ctx.var.request_method
  local path = ctx.var.uri
  local required_subdomain = _M.resolve_required_function_subdomain(method, path)
  local enforcement_enabled = env_bool("FUNCTION_PRIVILEGE_ENFORCEMENT_ENABLED", false)
  if not required_subdomain then return nil end

  local presented = normalize_string_array((ctx.var and ctx.var.http_x_api_key_function_privileges) or (claims and claims.function_subdomains) or {})
  local presented_set = array_to_set(presented)
  if presented_set[required_subdomain] then
    core.request.set_header(ctx, "X-Function-Privilege-Subdomain", required_subdomain)
    return nil
  end

  local target_function_id = string.match(path, "/actions/([^/]+)") or string.match(path, "/functions/([^/]+)")
  local attempted_operation = required_subdomain == "function_invocation" and "function_invoke" or ((method == "DELETE" and string.find(path, "trigger", 1, true) and "trigger_delete") or (string.find(path, "trigger", 1, true) and (method == "PUT" and "trigger_update" or "trigger_create")) or (method == "DELETE" and "function_delete") or (method == "PUT" and "function_update") or "function_deploy")

  ngx.timer.at(0, emit_function_privilege_denied_event, {
    eventType = "function_privilege_denied",
    tenantId = claims.tenant_id,
    workspaceId = claims.workspace_id,
    actorId = claims.actor_id,
    actorType = claims.actor_type,
    attemptedOperation = attempted_operation,
    requiredSubdomain = required_subdomain,
    presentedSubdomains = presented,
    topLevelDomain = (ctx.var and ctx.var.http_x_api_key_domain) or claims.privilege_domain,
    requestPath = path,
    httpMethod = method,
    targetFunctionId = target_function_id,
    correlationId = (ctx.var.http_x_correlation_id or ctx.var.request_id),
    deniedReason = "FUNCTION_PRIVILEGE_MISMATCH",
    sourceIp = ctx.var.remote_addr,
    occurredAt = os.date("!%Y-%m-%dT%H:%M:%SZ")
  })

  if enforcement_enabled then
    return core.response.exit(403, {
      code = "FUNCTION_PRIVILEGE_MISMATCH",
      requiredSubdomain = required_subdomain,
      presentedSubdomains = presented
    })
  end
  return nil
end

local function plan_rate_cache_ttl_seconds()
  return tonumber(os.getenv("SCOPE_ENFORCEMENT_PLAN_CACHE_TTL_SECONDS") or "30") or 30
end

-- Live control-plane plan-quota lookup. Performs an HTTP GET against the
-- plan-quota source and returns the numeric per-tenant requests/minute ceiling
-- for (plan_id, metric_key), mirroring internal-contracts
-- resolveTenantEffectiveCapabilities. The endpoint is SCOPE_ENFORCEMENT_PLAN_QUOTA_URL
-- when set, else derived from SCOPE_ENFORCEMENT_SIDECAR_URL by swapping a trailing
-- "/denials" for "/plan-quota" (same sidecar used for denial events). The response
-- body is JSON carrying the ceiling under "requests_per_minute" (or "value"/"limit").
-- Returns nil on any failure (no plan id, non-200, parse error, missing/non-numeric
-- field, or transport error) so the caller falls back to the static YAML floor (D3).
-- Caching is the caller's responsibility (resolve_tenant_rate_limit / plan_rate_limit_cache).
function _M.fetch_plan_requests_per_minute(plan_id, metric_key)
  if not plan_id or not metric_key then
    return nil
  end

  local url = os.getenv("SCOPE_ENFORCEMENT_PLAN_QUOTA_URL")
  if not url then
    local base = os.getenv("SCOPE_ENFORCEMENT_SIDECAR_URL") or "http://127.0.0.1:19092/denials"
    local swapped, n = base:gsub("/denials$", "/plan-quota")
    url = (n > 0) and swapped or (base .. "/plan-quota")
  end

  local ok, value = pcall(function()
    local http = require("resty.http")
    local client = http.new()
    client:set_timeout(tonumber(os.getenv("SCOPE_ENFORCEMENT_PLAN_LOOKUP_TIMEOUT_MS") or "200") or 200)
    local res = client:request_uri(url, {
      method = "GET",
      query = { plan_id = plan_id, metric_key = metric_key },
      headers = { ["Accept"] = "application/json" }
    })
    if not res or res.status ~= 200 or not res.body then
      return nil
    end
    local decoded = core.json.decode(res.body)
    if type(decoded) ~= "table" then
      return nil
    end
    local ceiling = decoded.requests_per_minute or decoded.value or decoded.limit
    if type(ceiling) == "number" then
      return ceiling
    end
    if type(ceiling) == "string" then
      return tonumber(ceiling)
    end
    return nil
  end)

  if ok and type(value) == "number" then
    return value
  end
  return nil
end

-- Resolve the effective per-tenant requests/minute ceiling (design D2/D3):
--   max(plan_quota, static_floor) when a plan quota is resolvable, else the
--   static floor. The value is exposed as ctx.var.tenant_rate_limit_rpm so the
--   limit-count plugin (or downstream tooling) can partition the counter by the
--   per-tenant budget instead of a single global constant.
function _M.resolve_tenant_rate_limit(conf, claims)
  local static_floor = tonumber(conf and conf.static_requests_per_minute) or 0
  local plan_id = claims and claims.plan_id
  if not plan_id then
    return static_floor
  end

  local metric_key = (conf and conf.rate_limit_metric_key) or "tenant.api_requests_per_minute.max"
  local cache_key = plan_id .. ":" .. metric_key
  local plan_quota = plan_rate_limit_cache:get(cache_key)
  if plan_quota == nil then
    plan_quota = _M.fetch_plan_requests_per_minute(plan_id, metric_key)
    if plan_quota ~= nil then
      plan_rate_limit_cache:set(cache_key, plan_quota, plan_rate_cache_ttl_seconds())
    end
  end

  if type(plan_quota) ~= "number" then
    return static_floor
  end

  if plan_quota > static_floor then
    return plan_quota
  end
  return static_floor
end

function _M.check_schema(conf)
  return core.schema.check(schema, conf)
end

function _M.access(conf, ctx)
  local claims = get_claims(ctx)
  if not claims then
    return core.response.exit(401, deny(ctx, 401, "UNAUTHENTICATED", { message = "Authentication claims missing" }))
  end

  local req = resolve_requirements(conf, ctx)
  if not req then
    local payload = { denial_type = "CONFIG_ERROR", tenant_id = claims.tenant_id, actor_id = claims.actor_id, actor_type = claims.actor_type, http_method = ctx.var.request_method, request_path = ctx.var.uri, presented_scopes = claims.scopes, source_ip = ctx.var.remote_addr, correlation_id = ctx.var.http_x_correlation_id or ctx.var.request_id, denied_at = os.date("!%Y-%m-%dT%H:%M:%SZ") }
    ngx.timer.at(0, emit_denial_event, payload)
    return core.response.exit(403, deny(ctx, 403, "CONFIG_ERROR", { message = "Endpoint scope requirements not declared" }))
  end

  local missing_scopes = missing_items(claims.scopes, req.required_scopes or {})
  if #missing_scopes > 0 then
    ngx.timer.at(0, emit_denial_event, { denial_type = "SCOPE_INSUFFICIENT", tenant_id = claims.tenant_id, workspace_id = claims.workspace_id, actor_id = claims.actor_id, actor_type = claims.actor_type, http_method = ctx.var.request_method, request_path = ctx.var.uri, required_scopes = req.required_scopes or {}, presented_scopes = claims.scopes, missing_scopes = missing_scopes, source_ip = ctx.var.remote_addr, correlation_id = ctx.var.http_x_correlation_id or ctx.var.request_id, denied_at = os.date("!%Y-%m-%dT%H:%M:%SZ") })
    return core.response.exit(403, deny(ctx, 403, "SCOPE_INSUFFICIENT", { required_scopes = req.required_scopes or {}, presented_scopes = claims.scopes, missing_scopes = missing_scopes, message = "Token scopes do not satisfy the requirements for this resource." }))
  end

  -- Human tenant administrators retain organization scope; upstream checks tenant ownership.
  local human = not claims.service_account and (claims.actor_type == "user"
    or claims.actor_type == "tenant_owner" or claims.actor_type == "tenant_admin")
  local organization_scope = not claims.service_account and claims.role == "platform_admin"
  if human then
    for _, role in ipairs(claims.realm_roles) do
      if role == "tenant_owner" or role == "tenant_admin" then organization_scope = true end
    end
  end

  if req.workspace_scoped ~= false then
    local requested_workspace_id = extract_workspace_id(ctx)
    if requested_workspace_id and not organization_scope and claims.workspace_id and requested_workspace_id ~= claims.workspace_id then
      ngx.timer.at(0, emit_denial_event, { denial_type = "WORKSPACE_SCOPE_MISMATCH", tenant_id = claims.tenant_id, workspace_id = requested_workspace_id, actor_id = claims.actor_id, actor_type = claims.actor_type, http_method = ctx.var.request_method, request_path = ctx.var.uri, presented_scopes = claims.scopes, source_ip = ctx.var.remote_addr, correlation_id = ctx.var.http_x_correlation_id or ctx.var.request_id, denied_at = os.date("!%Y-%m-%dT%H:%M:%SZ") })
      return core.response.exit(403, deny(ctx, 403, "WORKSPACE_SCOPE_MISMATCH", { token_workspace_id = claims.workspace_id, requested_workspace_id = requested_workspace_id, message = "Token is not authorized for the requested workspace." }))
    end
  end

  local plan_entitlements = core.table.clone((ctx.scope_plan_entitlements or {}))
  local missing_entitlements = missing_items(plan_entitlements, req.required_entitlements or {})
  if #missing_entitlements > 0 then
    ngx.timer.at(0, emit_denial_event, { denial_type = "PLAN_ENTITLEMENT_DENIED", tenant_id = claims.tenant_id, workspace_id = claims.workspace_id, actor_id = claims.actor_id, actor_type = claims.actor_type, http_method = ctx.var.request_method, request_path = ctx.var.uri, required_scopes = req.required_scopes or {}, presented_scopes = claims.scopes, required_entitlement = missing_entitlements[1], current_plan_id = claims.plan_id, source_ip = ctx.var.remote_addr, correlation_id = ctx.var.http_x_correlation_id or ctx.var.request_id, denied_at = os.date("!%Y-%m-%dT%H:%M:%SZ") })
    return core.response.exit(403, deny(ctx, 403, "PLAN_ENTITLEMENT_DENIED", { required_entitlement = missing_entitlements[1], current_plan_id = claims.plan_id, message = "Your current plan does not include this capability." }))
  end

  local domain_result = _M.evaluate_privilege_domain(ctx, claims)
  if domain_result then return domain_result end

  local function_result = _M.evaluate_function_subdomain(ctx, claims)
  if function_result then return function_result end

  -- Expose the resolved per-tenant requests/minute ceiling for the limit-count
  -- plugin to consume; falls back to the static YAML constant when the plan
  -- quota is unresolvable (design D2/D3).
  local tenant_rate_limit = _M.resolve_tenant_rate_limit(conf, claims)
  if ctx.var then
    ctx.var.tenant_rate_limit_rpm = tenant_rate_limit
  end

  core.request.set_header(ctx, "X-Enforcement-Verified", "true")
  core.request.set_header(ctx, "X-Verified-Tenant-Id", claims.tenant_id or "")
  core.request.set_header(ctx, "X-Verified-Workspace-Id", claims.workspace_id or "")
end

return _M
