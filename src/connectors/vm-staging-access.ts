const OWNER = /^oauth:[A-Za-z0-9._|:@+-]{1,256}$/;
const MAX_STAGING_OWNERS = 32;

/** Parse only explicit, exact verified OAuth owner keys. No wildcard or fallback. */
export class VmStagingAccess {
  private constructor(private readonly ownerKeys: readonly string[]) {}

  static parse(config?: string): VmStagingAccess {
    if (!config || config.length > MAX_STAGING_OWNERS * 264) return new VmStagingAccess([]);
    const keys = config.split(',').map(key=>key.trim());
    if (keys.length > MAX_STAGING_OWNERS || keys.some(key=>!OWNER.test(key)) ||
        new Set(keys).size !== keys.length) return new VmStagingAccess([]);
    return new VmStagingAccess(Object.freeze(keys));
  }

  get enabled() { return this.ownerKeys.length > 0; }
  permits(owner?: string) { return typeof owner === 'string' && this.ownerKeys.includes(owner); }
  require(owner: string) {
    if (!this.permits(owner)) throw new Error('VM_PAIRING_PREVIEW_UNAVAILABLE');
  }

  /** For server-side predicates joining a bearer credential to its stored owner. */
  sqlOwnerKeys() { return this.ownerKeys; }
}
