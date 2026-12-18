import { Body, Controller, Header, Headers, HttpCode, NotFoundException, Param, Post, UnauthorizedException } from '@nestjs/common';
import { z } from 'zod';
import { Public } from '../common/public.decorator';
import { allowsDiagnostics, allowsLimitedSudo, allowsWorkspace } from './vm-access-modes';
import { VmPairingsService } from './vm-pairings.service';
import { ACTIVE_STATES, SUB_STATES, ownerActionCatalog } from './vm-maintenance-approvals';

const enrollment = z.object({workerCredentialDigest:z.string().regex(/^[a-f0-9]{64}$/)}).strict();
const heartbeat = z.object({offlineSelfTestPassed:z.boolean(),maintenanceReady:z.boolean().optional(),workspaceReady:z.literal(true).optional()}).strict();
const claim = z.object({}).strict();
const receipt = z.object({id:z.uuid(),stdout:z.string().max(8192),stderr:z.string().max(8192),
  exitCode:z.number().int().min(0).max(255)}).strict();
const maintenanceReceipt = z.object({id:z.uuid(),activeState:z.enum(ACTIVE_STATES),subState:z.enum(SUB_STATES)}).strict();

@Controller('vm-pairing-worker')
@Public()
export class VmPairingsController {
  constructor(private readonly service: VmPairingsService) {}
  private credential(header?: string) {
    if (!this.service.enabled()) throw new NotFoundException();
    const parsed = typeof header === 'string' ? header.match(/^Bearer ([a-f0-9]{64})$/) : null;
    if (!parsed) throw new UnauthorizedException();
    return parsed[1];
  }

  @Post(':id/enroll')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async enroll(@Param('id') id: string, @Headers('authorization') authorization: string | undefined, @Body() body: unknown) {
    const proof = this.credential(authorization);
    const input = enrollment.safeParse(body);
    if (!input.success || !await this.service.vmPairings().enroll(id,proof,input.data.workerCredentialDigest)) {
      throw new UnauthorizedException();
    }
    return { accepted:true };
  }

  @Post(':id/heartbeat')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async heartbeat(@Param('id') id: string, @Headers('authorization') authorization: string | undefined, @Body() body: unknown) {
    const credential = this.credential(authorization);
    const input = heartbeat.safeParse(body);
    if (!input.success) throw new UnauthorizedException();
    const mode=await this.service.vmPairings().heartbeat(id,credential,input.data.offlineSelfTestPassed);
    if (!mode) throw new UnauthorizedException();
    const ready=input.data.offlineSelfTestPassed;
    const workspace=allowsWorkspace(mode) && this.service.workspaceEnabled?.()===true;
    if (workspace) await this.service.vmWorkspace().readiness(id,credential,ready&&input.data.workspaceReady===true);
    const base={accepted:true,canRunJobs:ready && allowsDiagnostics(mode) && this.service.diagnosticsEnabled(),
      ...(workspace&&ready ? {workspacePreview:true} : {})};
    if (!allowsLimitedSudo(mode) || !this.service.maintenanceEnabled()) return base;
    const canInspectWorkerService=await this.service.vmMaintenance().workerCapability(id,credential,
      ready && input.data.maintenanceReady===true);
    return {...base,...(ready ? {maintenancePreview:true} : {}),
      ...(canInspectWorkerService ? {canInspectWorkerService:true} : {}),
      ...(canInspectWorkerService && this.service.vmMaintenance().dockerStartEnabled ? {dockerStartPreview:true} : {}),
      ...(canInspectWorkerService && this.service.vmMaintenance().namedStartEnabled ? {namedStartPreview:true} : {})};
  }

  @Post(':id/claim')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async claim(@Param('id') id: string, @Headers('authorization') authorization: string | undefined, @Body() body: unknown) {
    if (!this.service.diagnosticsEnabled()) throw new NotFoundException();
    const credential = this.credential(authorization);
    if (!claim.safeParse(body).success) throw new UnauthorizedException();
    const result = await this.service.vmDiagnostics().claimAuthorized(id,credential);
    if (!result) throw new UnauthorizedException();
    return result;
  }

  @Post(':id/complete')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async complete(@Param('id') id: string, @Headers('authorization') authorization: string | undefined, @Body() body: unknown) {
    if (!this.service.diagnosticsEnabled()) throw new NotFoundException();
    const credential = this.credential(authorization);
    const input = receipt.safeParse(body);
    if (!input.success || !await this.service.vmDiagnostics().complete(id,credential,input.data.id,input.data)) {
      throw new UnauthorizedException();
    }
    return { accepted:true };
  }

  @Post(':id/workspace/claim')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async claimWorkspace(@Param('id') id:string,@Headers('authorization') authorization:string|undefined,@Body() body:unknown) {
    if (!this.service.workspaceEnabled()) throw new NotFoundException();
    const credential=this.credential(authorization);
    if (!claim.safeParse(body).success) throw new UnauthorizedException();
    const result=await this.service.vmWorkspace().claimAuthorized(id,credential);
    if (!result) throw new UnauthorizedException();
    return result;
  }

  @Post(':id/workspace/complete')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async completeWorkspace(@Param('id') id:string,@Headers('authorization') authorization:string|undefined,@Body() body:unknown) {
    if (!this.service.workspaceEnabled()) throw new NotFoundException();
    const credential=this.credential(authorization);
    const input=receipt.safeParse(body);
    if (!input.success || !await this.service.vmWorkspace().complete(id,credential,input.data.id,input.data))
      throw new UnauthorizedException();
    return {accepted:true};
  }

  @Post(':id/maintenance/claim')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async claimMaintenance(@Param('id') id:string,@Headers('authorization') authorization:string|undefined,@Body() body:unknown) {
    if (!this.service.maintenanceEnabled()) throw new NotFoundException();
    const credential=this.credential(authorization);
    const input=z.object({dockerStartReady:z.literal(true).optional(),ownerActions:ownerActionCatalog.optional()}).strict().safeParse(body);
    if (!input.success) throw new UnauthorizedException();
    const result=await this.service.vmMaintenance().claim(id,credential,input.data.dockerStartReady===true,input.data.ownerActions);
    if (!result) throw new UnauthorizedException();
    return result;
  }

  @Post(':id/maintenance/complete')
  @HttpCode(200)
  @Header('Cache-Control', 'no-store')
  async completeMaintenance(@Param('id') id:string,@Headers('authorization') authorization:string|undefined,@Body() body:unknown) {
    if (!this.service.maintenanceEnabled()) throw new NotFoundException();
    const credential=this.credential(authorization);
    const input=maintenanceReceipt.safeParse(body);
    if (!input.success || !await this.service.vmMaintenance().complete(id,credential,input.data.id,input.data)) {
      throw new UnauthorizedException();
    }
    return {accepted:true};
  }
}
