import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Pool } from 'pg';
import { VmPairings } from './vm-pairings';
import { VmDiagnosticJobs } from './vm-diagnostic-jobs';

@Injectable()
export class VmPairingsService implements OnModuleInit, OnModuleDestroy {
  private pool?: Pool;
  private pairings?: VmPairings;
  private diagnostics?: VmDiagnosticJobs;

  async onModuleInit() {
    if (process.env.NYX_VM_PAIRING_PREVIEW !== 'true') return;
    if (process.env.NYX_DEPLOYMENT_MODE !== 'public' ||
        process.env.NYX_PUBLIC_CONNECTORS_ENABLED !== 'true' ||
        process.env.HEROKU_APP_NAME !== 'dev-nest-nyx' || !process.env.DATABASE_URL) {
      throw new Error('VM_PAIRING_PREVIEW_ISOLATION_REQUIRED');
    }
    this.pool = new Pool({connectionString:process.env.DATABASE_URL,max:3});
    const diagnosticEnabled = process.env.NYX_VM_DIAGNOSTICS_PREVIEW === 'true';
    const pairings = new VmPairings(this.pool,diagnosticEnabled);
    await pairings.initialize();
    if (diagnosticEnabled) {
      const diagnostics = new VmDiagnosticJobs(this.pool);
      await diagnostics.initialize();
      this.diagnostics = diagnostics;
    }
    this.pairings = pairings;
  }
  enabled() { return this.pairings !== undefined; }
  vmPairings() {
    if (!this.pairings) throw new Error('VM_PAIRING_PREVIEW_UNAVAILABLE');
    return this.pairings;
  }
  diagnosticsEnabled() { return this.diagnostics !== undefined; }
  vmDiagnostics() {
    if (!this.diagnostics) throw new Error('VM_DIAGNOSTICS_PREVIEW_UNAVAILABLE');
    return this.diagnostics;
  }
  async onModuleDestroy() { await this.pool?.end(); }
}
