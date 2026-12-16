import { Body, Controller, Headers, HttpCode, Injectable, NotFoundException, Post, UnauthorizedException } from '@nestjs/common';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { Public } from '../common/public.decorator';

const MAX_OUTPUT = 8192;
const WAIT_MS = 180_000;
const RETAIN_MS = 900_000;
const LIMIT = 16;
export const shellInput = z.object({
  requestId: z.uuid().describe('Stable per-command idempotency ID; reuse it if retrying a submission'),
  command: z.string().min(1).max(8192).refine(x => !x.includes('\u0000')),
}).strict();
const receipt = z.object({
  id: z.uuid(),
  exitCode: z.number().int().min(0).max(255),
  stdout: z.string().max(MAX_OUTPUT),
  stderr: z.string().max(MAX_OUTPUT),
  truncated: z.boolean(),
}).strict();
type Receipt = z.infer<typeof receipt>;
type Job = { id: string; command: string; expiresAt: number; deleteAt: number; state: 'pending' | 'running' | 'complete' | 'indeterminate'; receipt?: Receipt };

@Injectable()
export class DotDevShell {
  private jobs = new Map<string, Job>();

  enabled() {
    const token = process.env.NYX_DOT_DEV_SHELL_TOKEN ?? '';
    return process.env.NYX_DEPLOYMENT_MODE === 'public' &&
      process.env.NYX_DOT_DEV_SHELL_ENABLED === 'true' &&
      process.env.HEROKU_APP_NAME === 'dev-nest-nyx' &&
      Boolean(process.env.NYX_DOT_DEV_SHELL_OWNER) &&
      /^[a-f0-9]{64}$/.test(token) &&
      token !== process.env.NYX_DOT_WORKER_TOKEN;
  }

  requireOwner(owner: string) {
    if (!this.enabled() || owner !== process.env.NYX_DOT_DEV_SHELL_OWNER) {
      throw new NotFoundException();
    }
  }

  authorizeWorker(header?: string) {
    if (!this.enabled()) throw new NotFoundException();
    const expected = Buffer.from('Bearer ' + process.env.NYX_DOT_DEV_SHELL_TOKEN);
    const supplied = Buffer.from(header ?? '');
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
      throw new UnauthorizedException();
    }
  }

  private sweep(now = Date.now()) {
    for (const [id, job] of this.jobs) {
      if (job.deleteAt <= now) this.jobs.delete(id);
      else if (job.expiresAt <= now && (job.state === 'pending' || job.state === 'running')) {
        job.state = 'indeterminate';
      }
    }
  }

  private view(job: Job) {
    if (job.receipt) return { ...job.receipt, status: job.state };
    return { id: job.id, status: job.state };
  }

  submit(owner: string, input: z.infer<typeof shellInput>) {
    this.requireOwner(owner);
    this.sweep();
    const prior = this.jobs.get(input.requestId);
    if (prior) {
      if (prior.command !== input.command) throw new Error('DOT_SHELL_REQUEST_ID_CONFLICT');
      return this.view(prior);
    }
    if (this.jobs.size >= LIMIT || [...this.jobs.values()].some(j => j.state === 'pending' || j.state === 'running')) {
      throw new Error('DOT_SHELL_BUSY');
    }
    const now = Date.now();
    const job: Job = { id: input.requestId, command: input.command, expiresAt: now + WAIT_MS, deleteAt: now + RETAIN_MS, state: 'pending' };
    this.jobs.set(job.id, job);
    return this.view(job);
  }

  status(owner: string, id: string) {
    this.requireOwner(owner);
    this.sweep();
    const job = this.jobs.get(id);
    return job ? this.view(job) : { id, status: 'unavailable' };
  }

  claim() {
    this.sweep();
    const job = [...this.jobs.values()].find(j => j.state === 'pending');
    if (!job) return { job: null };
    job.state = 'running';
    job.expiresAt = Date.now() + WAIT_MS;
    return { job: { id: job.id, command: job.command } };
  }

  complete(body: unknown) {
    const result = receipt.safeParse(body);
    if (!result.success) throw new NotFoundException();
    this.sweep();
    const job = this.jobs.get(result.data.id);
    if (!job || !['running', 'complete'].includes(job.state)) throw new NotFoundException();
    if (job.state === 'complete') {
      if (JSON.stringify(job.receipt) !== JSON.stringify(result.data)) throw new NotFoundException();
      return { accepted: true };
    }
    job.receipt = result.data;
    job.state = 'complete';
    return { accepted: true };
  }
}

@Controller('dot-dev-shell-worker')
@Public()
export class DotDevShellController {
  constructor(private readonly shell: DotDevShell) {}

  @Post('claim')
  @HttpCode(200)
  claim(@Headers('authorization') authorization?: string) {
    this.shell.authorizeWorker(authorization);
    return this.shell.claim();
  }

  @Post('complete')
  @HttpCode(200)
  complete(@Body() body: unknown, @Headers('authorization') authorization?: string) {
    this.shell.authorizeWorker(authorization);
    return this.shell.complete(body);
  }
}
