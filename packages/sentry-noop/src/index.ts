// Zero-egress no-op replacement for @sentry/solid in ocgnull.
export function init(_options?: unknown): void {}
export function isEnabled(): boolean {
  return false
}
export function captureException(_error?: unknown, _context?: unknown): string {
  return ""
}
export function captureMessage(_message?: string, _context?: unknown): string {
  return ""
}
export function captureFeedback(_feedback?: unknown): string {
  return ""
}
export function addBreadcrumb(_breadcrumb?: unknown): void {}
export function setTag(_key?: string, _value?: unknown): void {}
export function setTags(_tags?: Record<string, unknown>): void {}
export function setContext(_name?: string, _context?: unknown): void {}
export function setExtra(_key?: string, _extra?: unknown): void {}
export function setUser(_user?: unknown): void {}
export function withScope<T>(fn: (scope: { setTag: () => void; setExtra: () => void; setContext: () => void }) => T): T {
  return fn({ setTag() {}, setExtra() {}, setContext() {} })
}
export function withSentryErrorBoundary<T>(component: T): T {
  return component
}
export function ErrorBoundary(props: { children?: unknown }): unknown {
  return props?.children ?? null
}
export function browserTracingIntegration(_options?: unknown): Record<string, never> {
  return {}
}
export function replayIntegration(_options?: unknown): Record<string, never> {
  return {}
}
export function feedbackIntegration(_options?: unknown): Record<string, never> {
  return {}
}
export function globalHandlersIntegration(_options?: unknown): Record<string, never> {
  return {}
}
export const defaultIntegrations: readonly unknown[] = []
export default {
  init,
  captureException,
  captureMessage,
  captureFeedback,
  addBreadcrumb,
  setTag,
  setTags,
  setContext,
  setExtra,
  setUser,
  withScope,
  withSentryErrorBoundary,
  ErrorBoundary,
  browserTracingIntegration,
  replayIntegration,
  feedbackIntegration,
  globalHandlersIntegration,
  defaultIntegrations,
}
