targetScope = 'resourceGroup'

param location string = resourceGroup().location
@description('Immutable GHCR image, including ghcr.io/ and digest.')
param image string
@description('Canonical HTTPS origin, without trailing slash.')
param origin string
param microsoftClientId string
@secure()
param microsoftClientSecret string
@secure()
param signingKey string
param allowedPrincipals string = ''
param tenantId string = 'personal'
param spaceId string = 'library'
param maintenanceEnabled bool = true
@description('Region of the backup storage account. Must differ from location. Override to keep data in a required geography.')
param backupLocation string = toLower(replace(location, ' ', '')) == 'eastus2' ? 'centralus' : 'eastus2'
param ghcrUser string = ''
@secure()
param ghcrToken string = ''
@description('First UTC day of billing month. Reuse the initial date on later deployments.')
param budgetStart string = utcNow('yyyy-MM-01T00:00:00Z')

var suffix = uniqueString(resourceGroup().id)
var roles = [
  'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
  '0a9a7e1f-b9d0-4cc4-a60d-0319b160aaa3'
]
var registries = empty(ghcrUser) ? [] : [
  {
    server: 'ghcr.io'
    username: ghcrUser
    passwordSecretRef: 'ghcr'
  }
]
var storageEnv = [
  {
    name: 'VELLUM_STORAGE_ACCOUNT'
    value: storage.name
  }
  {
    name: 'VELLUM_TENANT_ID'
    value: tenantId
  }
  {
    name: 'VELLUM_SPACE_ID'
    value: spaceId
  }
]
var resources = {
  cpu: json('0.5')
  memory: '1Gi'
}

// Azure allows five notification rules per budget. Both monitor the same
// monthly RG spend. Neither grants spending authority or stops resources.
resource budgets 'Microsoft.Consumption/budgets@2024-08-01' = [for kind in ['Actual', 'Forecasted']: {
  name: 'vellum-${toLower(kind)}'
  properties: {
    category: 'Cost'
    amount: 20
    timeGrain: 'Monthly'
    timePeriod: {
      startDate: budgetStart
      endDate: dateTimeAdd(budgetStart, 'P10Y')
    }
    notifications: toObject([25, 50, 75, 100], threshold => '${kind}${threshold}', threshold => {
      enabled: true
      threshold: threshold
      thresholdType: kind
      operator: 'GreaterThanOrEqualTo'
      contactEmails: [
        'azure@mason-allen.com'
      ]
    })
  }
}]

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: 'vellum${suffix}'
  location: location
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: {
    supportsHttpsTrafficOnly: true
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    defaultToOAuthAuthentication: true
  }
}
resource blobs 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {
    isVersioningEnabled: true
    deleteRetentionPolicy: {
      enabled: true
      days: 7
    }
    containerDeleteRetentionPolicy: {
      enabled: true
      days: 7
    }
  }
}
resource container 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: blobs
  name: 'vellum'
  properties: { publicAccess: 'None' }
}
resource tables 'Microsoft.Storage/storageAccounts/tableServices@2023-05-01' = {
  parent: storage
  name: 'default'
  properties: {}
}
resource table 'Microsoft.Storage/storageAccounts/tableServices/tables@2023-05-01' = [for name in ['vellumspace', 'vellumtokens', 'vellumidentities']: {
  parent: tables
  name: name
}]
// A second copy of the row backups and source files, in another region.
resource backupStorage 'Microsoft.Storage/storageAccounts@2023-05-01' = {
  name: 'vellumbak${suffix}'
  location: backupLocation
  kind: 'StorageV2'
  sku: { name: 'Standard_LRS' }
  properties: {
    accessTier: 'Cool'
    supportsHttpsTrafficOnly: true
    minimumTlsVersion: 'TLS1_2'
    allowBlobPublicAccess: false
    allowSharedKeyAccess: false
    defaultToOAuthAuthentication: true
  }
}
resource backupBlobs 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = {
  parent: backupStorage
  name: 'default'
  properties: {
    isVersioningEnabled: true
    deleteRetentionPolicy: {
      enabled: true
      days: 30
    }
    containerDeleteRetentionPolicy: {
      enabled: true
      days: 30
    }
  }
}
resource backupContainer 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = {
  parent: backupBlobs
  name: 'vellum'
  properties: { publicAccess: 'None' }
}
// No built-in role can add blobs without also deleting them. The add action
// creates new blobs only. Overwriting needs the write action, also left out.
resource backupRole 'Microsoft.Authorization/roleDefinitions@2022-04-01' = {
  name: guid(resourceGroup().id, 'vellum-backup-add-only')
  properties: {
    roleName: 'Vellum backup add-only ${suffix}'
    description: 'Read blobs and add new ones. Cannot overwrite or delete.'
    type: 'CustomRole'
    assignableScopes: [resourceGroup().id]
    permissions: [
      {
        actions: []
        notActions: []
        dataActions: [
          'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/read'
          'Microsoft.Storage/storageAccounts/blobServices/containers/blobs/add/action'
        ]
        notDataActions: []
      }
    ]
  }
}
resource logs 'Microsoft.OperationalInsights/workspaces@2023-09-01' = {
  name: 'vellum-logs-${suffix}'
  location: location
  properties: {
    sku: { name: 'PerGB2018' }
    retentionInDays: 30
    workspaceCapping: { dailyQuotaGb: json('0.1') }
  }
}
resource environment 'Microsoft.App/managedEnvironments@2024-03-01' = {
  name: 'vellum-env-${suffix}'
  location: location
  properties: {
    appLogsConfiguration: {
      destination: 'log-analytics'
      logAnalyticsConfiguration: {
        customerId: logs.properties.customerId
        sharedKey: logs.listKeys().primarySharedKey
      }
    }
    workloadProfiles: [
      {
        name: 'Consumption'
        workloadProfileType: 'Consumption'
      }
    ]
  }
}
resource app 'Microsoft.App/containerApps@2024-03-01' = {
  name: 'vellum'
  location: location
  identity: { type: 'SystemAssigned' }
  properties: {
    environmentId: environment.id
    workloadProfileName: 'Consumption'
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: {
        external: true
        targetPort: 8080
        allowInsecure: false
        transport: 'auto'
      }
      registries: registries
      secrets: concat([
        { name: 'signing-key', value: signingKey }
        { name: 'microsoft-secret', value: microsoftClientSecret }
      ], empty(ghcrUser) ? [] : [{ name: 'ghcr', value: ghcrToken }])
    }
    template: {
      scale: { minReplicas: 0, maxReplicas: 3 }
      containers: [
        {
          name: 'vellum'
          image: image
          resources: resources
          env: concat(storageEnv, [
            { name: 'VELLUM_ORIGIN', value: origin }
            { name: 'VELLUM_ALLOWED_PRINCIPALS', value: allowedPrincipals }
            { name: 'VELLUM_MICROSOFT_CLIENT_ID', value: microsoftClientId }
            { name: 'VELLUM_MICROSOFT_CLIENT_SECRET', secretRef: 'microsoft-secret' }
            { name: 'VELLUM_SIGNING_KEY', secretRef: 'signing-key' }
          ])
        }
      ]
    }
  }
}
resource appRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for role in roles: {
  scope: storage
  name: guid(storage.id, app.id, role)
  properties: {
    principalType: 'ServicePrincipal'
    principalId: app.identity.principalId
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', role)
  }
}]
resource maintenance 'Microsoft.App/jobs@2024-03-01' = if (maintenanceEnabled) {
  name: 'vellum-maintenance'
  location: location
  identity: { type: 'SystemAssigned' }
  properties: {
    environmentId: environment.id
    workloadProfileName: 'Consumption'
    configuration: {
      triggerType: 'Schedule'
      scheduleTriggerConfig: {
        cronExpression: '15 4 * * *'
        parallelism: 1
        replicaCompletionCount: 1
      }
      replicaTimeout: 1800
      replicaRetryLimit: 1
      registries: registries
      secrets: empty(ghcrUser) ? [] : [{ name: 'ghcr', value: ghcrToken }]
    }
    template: {
      containers: [
        {
          name: 'maintenance'
          image: image
          resources: resources
          command: ['node', 'infra/maintenance.mjs']
          env: concat(storageEnv, [
            { name: 'VELLUM_BACKUP_STORAGE_ACCOUNT', value: backupStorage.name }
          ])
        }
      ]
    }
  }
}
resource jobRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for role in roles: if (maintenanceEnabled) {
  scope: storage
  name: guid(storage.id, maintenance.id, role)
  properties: {
    principalType: 'ServicePrincipal'
    principalId: maintenance!.identity.principalId
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', role)
  }
}]
// The job's only access to the backup account. The app has none.
resource jobBackupRole 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (maintenanceEnabled) {
  scope: backupContainer
  name: guid(backupContainer.id, maintenance.id, backupRole.id)
  properties: {
    principalType: 'ServicePrincipal'
    principalId: maintenance!.identity.principalId
    roleDefinitionId: backupRole.id
  }
}
output host string = app.properties.configuration.ingress.fqdn
output backupAccount string = backupStorage.name
