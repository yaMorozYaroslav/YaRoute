import { VmAdminTotp } from './vm-admin-totp';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Pool } from 'pg';
import { VmWorkspaceJobs } from './vm-workspace-jobs';
import { VmPairings } from './vm-pairings';
import { VmDiagnosticJobs } from './vm-diagnostic-jobs';
import { VmPairingRetention } from './vm-pairing-retention';
import { VmStagingAccess } from './vm-staging-access';
import { VmMaintenanceApprovals } from './vm-maintenance-approvals';

@Injectable()
export class VmPairingsService implements OnModuleInit, OnModuleDestroy {
  private pool?: Pool;
  private retention?: VmPairingRetention;
  private pairings?: VmPairings;
  private workspace?: VmWorkspaceJobs;
  private diagnostics?: VmDiagnosticJobs;
  private maintenance?: VmMaintenanceApprovals;
  private access = VmStagingAccess.parse();

  async onModuleInit() {
    if (process.env.NYX_VM_PAIRING_PREVIEW !== 'true') return;
    this.access = VmStagingAccess.parse(process.env.NYX_VM_STAGING_OAUTH_OWNERS);
    // Misconfiguration must not expose the feature or disable unrelated tools.
    if (!this.access.enabled) return;
    if (process.env.NYX_DEPLOYMENT_MODE !== 'public' ||
        process.env.NYX_PUBLIC_CONNECTORS_ENABLED !== 'true' ||
        process.env.HEROKU_APP_NAME !== 'dev-nest-nyx' || !process.env.DATABASE_URL) {
      throw new Error('VM_PAIRING_PREVIEW_ISOLATION_REQUIRED');
    }
    this.pool = new Pool({connectionString:process.env.DATABASE_URL,max:3});
    const diagnosticEnabled = process.env.NYX_VM_DIAGNOSTICS_PREVIEW === 'true';
    const pairings = new VmPairings(this.pool,this.access,diagnosticEnabled);
    await pairings.initialize();
    if (diagnosticEnabled) {
      const diagnostics = new VmDiagnosticJobs(this.pool,this.access);
      await diagnostics.initialize();
      this.diagnostics = diagnostics;
    }
    if (process.env.NYX_VM_MAINTENANCE_PREVIEW === 'true') {
      const factorKey=process.env.NYX_VM_ADMIN_TOTP_PREVIEW==='true' ? process.env.NYX_VM_ADMIN_TOTP_KEY : undefined;
      if (process.env.NYX_VM_ADMIN_TOTP_PREVIEW==='true' && !/^[0-9a-f]{64}$/.test(factorKey??''))
        throw new Error('VM_ADMIN_TOTP_SETTINGS_INVALID');
      const factors=factorKey ? new VmAdminTotp(this.pool,this.access,factorKey) : undefined;
      if (factors) await factors.initialize();
      const maintenance = new VmMaintenanceApprovals(this.pool,this.access,process.env.NYX_VM_DOCKER_START_PREVIEW === 'true',
        process.env.NYX_VM_NAMED_START_PREVIEW === 'true',factors);
      await maintenance.initialize();
      this.maintenance = maintenance;
    }
    if (process.env.NYX_VM_WORKSPACE_PREVIEW === 'true') {
      const workspace=new VmWorkspaceJobs(this.pool,this.access);
      await workspace.initialize();
      this.workspace=workspace;
    }
    await pairings.revokeRemovedStagingOwners();
    const retention = new VmPairingRetention(this.pool,new Logger(VmPairingRetention.name));
    await retention.initialize();
    this.pairings = pairings;
    this.retention = retention;
    retention.start();
  }
  enabled() { return this.pairings !== undefined; }
  enabledFor(owner?: string) { return this.enabled() && this.access.permits(owner); }
  vmPairings() {
    if (!this.pairings) throw new Error('VM_PAIRING_PREVIEW_UNAVAILABLE');
    return this.pairings;
  }
  workspaceEnabled() { return this.workspace!==undefined; }
  vmWorkspace() {
    if (!this.workspace) throw new Error('VM_WORKSPACE_PREVIEW_UNAVAILABLE');
    return this.workspace;
  }
  diagnosticsEnabled() { return this.diagnostics !== undefined; }
  vmDiagnostics() {
    if (!this.diagnostics) throw new Error('VM_DIAGNOSTICS_PREVIEW_UNAVAILABLE');
    return this.diagnostics;
  }
  maintenanceEnabled() { return this.maintenance !== undefined; }
  vmMaintenance() {
    if (!this.maintenance) throw new Error('VM_MAINTENANCE_PREVIEW_UNAVAILABLE');
    return this.maintenance;
  }
  async onModuleDestroy() {
    await this.retention?.stop();
    await this.pool?.end();
  }
}
