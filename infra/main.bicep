// LossAtlas AI — Native Code-Deploy Azure Infrastructure (ZERO Docker)
// DO NOT DEPLOY WITHOUT EXPLICIT COST APPROVAL.
// Provisions:
//   - Azure App Service Plan (Linux B1 — native code/zip deploy, no containers)
//   - Web App 1: ASP.NET Core 10 API + bundled React SPA (DOTNETCORE|10.0)
//   - Web App 2: Python 3.12 FastAPI Internal Inference Service (PYTHON|3.12)
//   - Azure Database for PostgreSQL Flexible Server (Standard_B1ms, pgvector)
//   - Private Azure Storage Account + Blob container (allowBlobPublicAccess: false)
//   - Azure Key Vault (RBAC authorization) + Monthly Cost Budget Alert ($20)

targetScope = 'resourceGroup'

@description('Short lowercase prefix for globally unique resource names')
param namePrefix string = 'lossatlas'

@description('Azure region (e.g., centralindia or eastus)')
param location string = resourceGroup().location

@description('Environment label')
@allowed(['staging', 'production'])
param environmentName string = 'staging'

@secure()
@description('PostgreSQL administrator password (supply via Key Vault / CI secret, never commit)')
param postgresAdminPassword string

@secure()
@description('JWT signing key (>=32 random bytes)')
param jwtSigningKey string

@secure()
@description('Internal API <-> AI service token (>=16 random chars)')
param internalServiceToken string

@description('Notification email for monthly Azure budget alert')
param budgetAlertEmail string

@description('Monthly USD spend cap alert threshold')
param monthlyBudgetUsd int = 20

@description('Optional Microsoft Entra ID Tenant ID (enables Hybrid or EntraId SSO)')
param entraTenantId string = ''

@description('Optional Microsoft Entra ID Client ID')
param entraClientId string = ''

@description('Optional CORS origin override (defaults to API App Service HTTPS origin)')
param allowedOrigins string = ''

@description('Budget period start date (YYYY-MM-01)')
param budgetStartDate string = '2027-01-01'

var suffix = uniqueString(resourceGroup().id)
var planName = '${namePrefix}-${environmentName}-asp'
var apiAppName = '${namePrefix}-${environmentName}-api-${take(suffix, 6)}'
var aiAppName = '${namePrefix}-${environmentName}-ai-${take(suffix, 6)}'
var pgName = '${namePrefix}-${environmentName}-pg-${take(suffix, 6)}'
var stName = toLower(take('${namePrefix}${environmentName}${suffix}', 24))
var kvName = toLower(take('${namePrefix}-${environmentName}-kv-${take(suffix, 6)}', 24))

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: stName
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    allowBlobPublicAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }
}

resource blobSvc 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
}

resource pdfContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobSvc
  name: 'incident-pdfs'
  properties: { publicAccess: 'None' }
}

resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: kvName
  location: location
  properties: {
    tenantId: subscription().tenantId
    enableRbacAuthorization: true
    enableSoftDelete: true
    softDeleteRetentionInDays: 7
    sku: { family: 'A', name: 'standard' }
  }
}

resource secretJwt 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: keyVault
  name: 'jwt-signing-key'
  properties: { value: jwtSigningKey }
}

resource secretInternal 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: keyVault
  name: 'internal-service-token'
  properties: { value: internalServiceToken }
}

resource secretPgConn 'Microsoft.KeyVault/vaults/secrets@2023-07-01' = {
  parent: keyVault
  name: 'postgres-connection-string'
  properties: {
    value: 'postgresql://lossatlas_admin:${postgresAdminPassword}@${postgres.properties.fullyQualifiedDomainName}:5432/lossatlas?sslmode=require'
  }
}

resource postgres 'Microsoft.DBforPostgreSQL/flexibleServers@2024-08-01' = {
  name: pgName
  location: location
  sku: {
    name: 'Standard_B1ms'
    tier: 'Burstable'
  }
  properties: {
    version: '16'
    administratorLogin: 'lossatlas_admin'
    administratorLoginPassword: postgresAdminPassword
    storage: { storageSizeGB: 32 }
    backup: {
      backupRetentionDays: 7
      geoRedundantBackup: 'Disabled'
    }
    highAvailability: { mode: 'Disabled' }
  }
}

resource pgVectorConfig 'Microsoft.DBforPostgreSQL/flexibleServers/configurations@2024-08-01' = {
  parent: postgres
  name: 'azure.extensions'
  properties: {
    value: 'VECTOR,PG_TRGM,PGCRYPTO'
    source: 'user-override'
  }
}

resource pgDb 'Microsoft.DBforPostgreSQL/flexibleServers/databases@2024-08-01' = {
  parent: postgres
  name: 'lossatlas'
  properties: {
    charset: 'UTF8'
    collation: 'en_US.utf8'
  }
}

resource pgAllowAzure 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules@2024-08-01' = {
  parent: postgres
  name: 'AllowAzureServices'
  properties: {
    startIpAddress: '0.0.0.0'
    endIpAddress: '0.0.0.0'
  }
}

resource appPlan 'Microsoft.Web/serverfarms@2023-12-01' = {
  name: planName
  location: location
  kind: 'linux'
  sku: {
    name: 'B1'
    tier: 'Basic'
  }
  properties: {
    reserved: true
  }
}

resource aiApp 'Microsoft.Web/sites@2023-12-01' = {
  name: aiAppName
  location: location
  kind: 'app,linux'
  identity: { type: 'SystemAssigned' }
  properties: {
    serverFarmId: appPlan.id
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: 'PYTHON|3.12'
      alwaysOn: true
      ftpsState: 'Disabled'
      minTlsVersion: '1.2'
      http20Enabled: true
      appCommandLine: 'python -m app.cloud_runner'
      healthCheckPath: '/internal/health/ready'
      appSettings: [
        { name: 'SCM_DO_BUILD_DURING_DEPLOYMENT', value: 'true' }
        { name: 'LOSSATLAS_ENV', value: 'production' }
        { name: 'INTERNAL_SERVICE_TOKEN', value: '@Microsoft.KeyVault(SecretUri=${secretInternal.properties.secretUriWithVersion})' }
        { name: 'STORAGE_PROVIDER', value: 'azure_blob' }
        { name: 'AZURE_STORAGE_ACCOUNT_URL', value: storage.properties.primaryEndpoints.blob }
        { name: 'AZURE_BLOB_CONTAINER', value: 'incident-pdfs' }
        { name: 'DATABASE_URL', value: '@Microsoft.KeyVault(SecretUri=${secretPgConn.properties.secretUriWithVersion})' }
      ]
    }
  }
}

resource apiApp 'Microsoft.Web/sites@2023-12-01' = {
  name: apiAppName
  location: location
  kind: 'app,linux'
  identity: { type: 'SystemAssigned' }
  properties: {
    serverFarmId: appPlan.id
    httpsOnly: true
    siteConfig: {
      linuxFxVersion: 'DOTNETCORE|10.0'
      alwaysOn: true
      ftpsState: 'Disabled'
      minTlsVersion: '1.2'
      http20Enabled: true
      healthCheckPath: '/health/ready'
      appSettings: [
        { name: 'ASPNETCORE_ENVIRONMENT', value: 'Production' }
        { name: 'AllowedHosts', value: '${namePrefix}-${environmentName}-api-${take(suffix, 6)}.azurewebsites.net;localhost' }
        { name: 'Cors__AllowedOrigins__0', value: empty(allowedOrigins) ? 'https://${namePrefix}-${environmentName}-api-${take(suffix, 6)}.azurewebsites.net' : allowedOrigins }
        { name: 'Security__TrustForwardedHeaders', value: 'true' }
        { name: 'STORAGE_PROVIDER', value: 'azure_blob' }
        { name: 'AZURE_STORAGE_ACCOUNT_URL', value: storage.properties.primaryEndpoints.blob }
        { name: 'AZURE_BLOB_CONTAINER', value: 'incident-pdfs' }
        { name: 'DATABASE_URL', value: '@Microsoft.KeyVault(SecretUri=${secretPgConn.properties.secretUriWithVersion})' }
        { name: 'Jwt__SigningKey', value: '@Microsoft.KeyVault(SecretUri=${secretJwt.properties.secretUriWithVersion})' }
        { name: 'Jwt__Issuer', value: 'https://lossatlas.local' }
        { name: 'Jwt__Audience', value: 'lossatlas-api' }
        { name: 'AiService__BaseUrl', value: 'https://${aiApp.properties.defaultHostName}' }
        { name: 'AiService__InternalToken', value: '@Microsoft.KeyVault(SecretUri=${secretInternal.properties.secretUriWithVersion})' }
        { name: 'Auth__Mode', value: empty(entraTenantId) ? 'Local' : 'Hybrid' }
        { name: 'Auth__EntraId__TenantId', value: entraTenantId }
        { name: 'Auth__EntraId__ClientId', value: entraClientId }
        { name: 'Storage__Provider', value: 'AzureBlob' }
        { name: 'Storage__AccountUrl', value: storage.properties.primaryEndpoints.blob }
        { name: 'Storage__ContainerName', value: 'incident-pdfs' }
        { name: 'Migrations__Path', value: '/home/site/wwwroot/migrations' }
        { name: 'Seed__DemoUsers', value: 'false' }
      ]
    }
  }
}

// Least-privilege Managed Identity RBAC: Storage Blob Data Contributor (zero storage keys in App Settings)
var blobContributorRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', 'ba92f5b4-2d11-453d-a403-e96b0029c9fe')

resource apiBlobRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, apiApp.id, blobContributorRoleId)
  scope: storage
  properties: {
    roleDefinitionId: blobContributorRoleId
    principalId: apiApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource aiBlobRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(storage.id, aiApp.id, blobContributorRoleId)
  scope: storage
  properties: {
    roleDefinitionId: blobContributorRoleId
    principalId: aiApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

// Least-privilege Managed Identity RBAC: Key Vault Secrets User (App Settings use SecretUri references)
var kvSecretsUserRoleId = subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '4633458b-17de-408a-b874-0445c86b696e')

resource apiKvRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(keyVault.id, apiApp.id, kvSecretsUserRoleId)
  scope: keyVault
  properties: {
    roleDefinitionId: kvSecretsUserRoleId
    principalId: apiApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource aiKvRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(keyVault.id, aiApp.id, kvSecretsUserRoleId)
  scope: keyVault
  properties: {
    roleDefinitionId: kvSecretsUserRoleId
    principalId: aiApp.identity.principalId
    principalType: 'ServicePrincipal'
  }
}

resource budget 'Microsoft.Consumption/budgets@2023-11-01' = {
  name: '${namePrefix}-${environmentName}-budget'
  properties: {
    category: 'Cost'
    amount: monthlyBudgetUsd
    timeGrain: 'Monthly'
    timePeriod: { startDate: budgetStartDate }
    notifications: {
      threshold80: {
        enabled: true
        operator: 'GreaterThan'
        threshold: 80
        contactEmails: [budgetAlertEmail]
      }
      threshold100: {
        enabled: true
        operator: 'GreaterThan'
        threshold: 100
        contactEmails: [budgetAlertEmail]
      }
    }
  }
}

output apiUrl string = 'https://${apiApp.properties.defaultHostName}'
output aiUrl string = 'https://${aiApp.properties.defaultHostName}'
output postgresHost string = postgres.properties.fullyQualifiedDomainName
output storageAccountName string = storage.name
output keyVaultName string = keyVault.name
