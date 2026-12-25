package.loaded["apisix.core"] = {
  response = { set_header = function() end, exit = function(status, _, body) return { status = status, body = body } end },
  request = { set_header = function() end },
  table = { clone = function(value) return value end }
}
package.loaded["resty.lrucache"] = { new = function() return { get = function() end, set = function() end } end }
ngx = { timer = { at = function() end } }

local here = debug.getinfo(1, "S").source:match("@(.*/)") or "./"
local plugin = dofile(here .. "../../plugins/scope-enforcement.lua")
plugin.evaluate_privilege_domain = function() end
plugin.evaluate_function_subdomain = function() end
plugin.resolve_tenant_rate_limit = function() return 100 end
local conf = { required_scopes = { "mcp:read" }, workspace_scoped = true }

local function request(role, actor_type)
  return {
    var = { uri = "/v1/workspaces/other/mcp", request_method = "GET" },
    jwt_auth_payload = {
      scope = "mcp:read", workspace_id = "bound", tenant_id = "tenant",
      role = "workspace_developer", realm_access = { roles = { role, "workspace_developer" } },
      actor_type = actor_type
    }
  }
end

describe("scope-enforcement workspace binding", function()
  for _, role in ipairs({ "tenant_owner", "tenant_admin" }) do
    it("retains organization scope for a human " .. role, function()
      assert.is_nil(plugin.access(conf, request(role, "user")))
    end)
    it("keeps a service account with " .. role .. " workspace-bound", function()
      local result = plugin.access(conf, request(role, "service_account"))
      assert.equals(403, result.status)
      assert.equals("WORKSPACE_SCOPE_MISMATCH", result.body.code)
    end)
  end
  it("retains human platform administrator scope", function()
    local ctx = request("workspace_admin", "user")
    ctx.jwt_auth_payload.role = "platform_admin"
    assert.is_nil(plugin.access(conf, ctx))
  end)
  for _, actor_type in ipairs({ "superadmin", "internal" }) do
    it("retains platform administrator scope for " .. actor_type, function()
      local ctx = request("workspace_admin", actor_type)
      ctx.jwt_auth_payload.role = "platform_admin"
      assert.is_nil(plugin.access(conf, ctx))
    end)
  end
  it("supports human tenant tokens without an explicit actor type", function()
    assert.is_nil(plugin.access(conf, request("tenant_admin", nil)))
  end)
  it("keeps service accounts bound even with a platform role", function()
    local ctx = request("tenant_admin", "service_account")
    ctx.jwt_auth_payload.role = "platform_admin"
    assert.equals(403, plugin.access(conf, ctx).status)
  end)
  for _, marker in ipairs({ "preferred_username", "sub", "realm_role" }) do
    it("keeps service accounts identified by " .. marker .. " bound without actor type", function()
      local ctx = request("tenant_admin", nil)
      if marker == "realm_role" then
        table.insert(ctx.jwt_auth_payload.realm_access.roles, "workspace_service_account")
      else
        ctx.jwt_auth_payload[marker] = "service-account-client"
      end
      assert.equals(403, plugin.access(conf, ctx).status)
    end)
  end
  it("supports human tenant actor types", function()
    assert.is_nil(plugin.access(conf, request("tenant_admin", "tenant_admin")))
  end)
  it("keeps workspace-only users bound", function()
    local result = plugin.access(conf, request("workspace_admin", "user"))
    assert.equals(403, result.status)
    assert.equals("WORKSPACE_SCOPE_MISMATCH", result.body.code)
  end)
  it("does not trust a tenant role outside verified realm roles", function()
    local ctx = request("workspace_admin", "user")
    ctx.jwt_auth_payload.role = "tenant_admin"
    assert.equals(403, plugin.access(conf, ctx).status)
  end)
  it("still requires endpoint scopes for tenant administrators", function()
    local ctx = request("tenant_admin", "user")
    ctx.jwt_auth_payload.scope = ""
    assert.equals(403, plugin.access(conf, ctx).status)
  end)
end)
