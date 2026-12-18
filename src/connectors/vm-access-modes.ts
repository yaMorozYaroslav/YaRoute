// These are mutually exclusive effective policies, not independently writable grants.
export const VM_ACCESS_MODES = ['limited_non_root','full_non_root','limited_sudo','limited_non_root_and_sudo','full_non_root_and_sudo'] as const;
export type VmAccessMode = typeof VM_ACCESS_MODES[number];
export type StoredVmAccessMode = VmAccessMode | 'legacy';
export function isVmAccessMode(value: unknown): value is VmAccessMode {
  return typeof value === 'string' && VM_ACCESS_MODES.some(mode=>mode===value);
}
export function allowsDiagnostics(mode: StoredVmAccessMode) {
  return mode === 'legacy' || mode === 'limited_non_root' || mode === 'limited_non_root_and_sudo' || allowsWorkspace(mode);
}
export function allowsLimitedSudo(mode: StoredVmAccessMode) {
  return mode === 'legacy' || mode === 'limited_sudo' || mode === 'limited_non_root_and_sudo' || mode === 'full_non_root_and_sudo';
}
export function allowsWorkspace(mode: StoredVmAccessMode) {
  return mode === 'full_non_root' || mode === 'full_non_root_and_sudo';
}
// Fixed SQL fragments; never interpolate caller input.
export const VM_DIAGNOSTIC_MODES_SQL = "('legacy','limited_non_root','limited_non_root_and_sudo','full_non_root','full_non_root_and_sudo')";
export const VM_SUDO_MODES_SQL = "('legacy','limited_sudo','limited_non_root_and_sudo','full_non_root_and_sudo')";
export const VM_WORKSPACE_MODES_SQL = "('full_non_root','full_non_root_and_sudo')";
