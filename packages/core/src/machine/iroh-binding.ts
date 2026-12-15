// Keep the link framing and its injectable test interface independent of any native relay package.
export interface BiStream {
  readonly send: {
    writeAll(bytes: number[]): Promise<void>
    finish(): Promise<void>
    stopped(): Promise<unknown>
    readonly [key: string]: unknown
  }
  readonly recv: {
    read(limit: number): Promise<number[]>
    readonly [key: string]: unknown
  }
}

interface Connection {
  close(code: bigint, reason: number[]): void
  closed(): Promise<string>
  acceptBi(): Promise<BiStream>
  openBi(): Promise<BiStream>
  paths(): Array<{ isSelected: boolean; isRelay: boolean; rttMs: number }>
}

export interface Incoming {
  accept(): Promise<{ connect(): Promise<Connection> }>
  refuse(): Promise<void>
}

export interface Endpoint {
  close(): Promise<void>
  acceptNext(): Promise<Incoming | null>
  boundSockets(): string[]
  connect(address: unknown, protocol: number[]): Promise<Connection>
}

interface Builder {
  applyMinimal(): void
  applyN0(): void
  applyN0DisableRelay(): void
  bindAddr(address: string): void
  relayMode(mode: unknown): void
  secretKey(bytes: number[]): void
  alpns(protocols: number[][]): void
  bind(): Promise<Endpoint>
}

export interface Binding {
  readonly Endpoint: { builder(): Builder }
  readonly EndpointAddr: new (id: unknown, relay: null, addresses: string[]) => unknown
  readonly EndpointId: { fromBytes(key: number[]): unknown }
  readonly RelayMode: { customFromUrls(urls: string[]): unknown }
}

export default async (): Promise<Binding | undefined> => undefined
