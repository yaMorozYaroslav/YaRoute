import { Body, Controller, Headers, HttpCode, Injectable, NotFoundException, Post, UnauthorizedException } from '@nestjs/common';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { Public } from '../common/public.decorator';

const ttl = 120_000;
const receiptSchema = z.object({
  id: z.uuid(),
  hostname: z.string().regex(/^dot-assystant(?:\.[a-z0-9.-]+)?$/).max(253),
  exitCode: z.literal(0),
}).strict();

@Injectable()
export class DotHostnameBridge {
  private job?: { id: string; expiresAt: number; hostname?: string };

  enabled() {
    return process.env.NYX_DEPLOYMENT_MODE === 'public' &&
      Boolean(process.env.NYX_DOT_OWNER) &&
      /^[a-f0-9]{64}$/.test(process.env.NYX_DOT_WORKER_TOKEN ?? '');
  }

  acceptsOwner(owner: string) {
    return this.enabled() && owner === process.env.NYX_DOT_OWNER;
  }

  authorizeWorker(header?: string) {
    if (!this.enabled()) throw new NotFoundException();
    const expected = Buffer.from('Bearer ' + process.env.NYX_DOT_WORKER_TOKEN);
    const supplied = Buffer.from(header ?? '');
    if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) {
      throw new UnauthorizedException();
    }
  }

  run() {
    if (!this.job || this.job.expiresAt <= Date.now() || this.job.hostname) {
      this.job = { id: randomUUID(), expiresAt: Date.now() + ttl };
    }
    return { id: this.job.id, operation: 'hostname', status: 'pending' };
  }

  status(id: string) {
    if (this.job?.id !== id || this.job.expiresAt <= Date.now()) return { id, status: 'unavailable' };
    if (!this.job.hostname) return { id, status: 'pending' };
    return { id, status: 'complete', hostname: this.job.hostname, exitCode: 0 };
  }

  next() {
    if (!this.job || this.job.hostname || this.job.expiresAt <= Date.now()) return { job: null };
    return { job: { id: this.job.id, operation: 'hostname' } };
  }

  complete(body: unknown) {
    const result = receiptSchema.parse(body);
    if (!this.job || this.job.id !== result.id || this.job.expiresAt <= Date.now()) {
      throw new NotFoundException();
    }
    this.job.hostname ??= result.hostname;
    return { accepted: true };
  }
}

@Controller('dot-worker')
@Public()
export class DotHostnameController {
  constructor(private readonly bridge: DotHostnameBridge) {}

  @Post('next')
  @HttpCode(200)
  next(@Headers('authorization') authorization?: string) {
    this.bridge.authorizeWorker(authorization);
    return this.bridge.next();
  }

  @Post('complete')
  @HttpCode(200)
  complete(@Body() body: unknown, @Headers('authorization') authorization?: string) {
    this.bridge.authorizeWorker(authorization);
    const parsed = receiptSchema.safeParse(body);
    if (!parsed.success) throw new NotFoundException();
    return this.bridge.complete(parsed.data);
  }
}
