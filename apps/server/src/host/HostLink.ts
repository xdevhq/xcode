// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- The helper is a raw Node process with callback streams.
// Callback-based like the PTY interface it serves: terminal writes stay synchronous.
import type * as NodeStream from "node:stream";

import {
  XCODE_HOST_FRAME_INPUT,
  XCODE_HOST_FRAME_OUTPUT,
  XCODE_HOST_PROTOCOL_VERSIONS,
  XcodeHostFailureCode,
  XcodeHostIncoming,
  XcodeHostOutgoing,
  decodeXcodeHostFrame,
  encodeXcodeHostFrame,
  type ResourceMonitorEvent,
  type XcodeHostEvent,
  type XcodeHostWelcome,
} from "@xcode/contracts";
import * as Schema from "effect/Schema";
import WebSocket from "ws";

const decodeIncoming = Schema.decodeUnknownSync(Schema.fromJsonString(XcodeHostIncoming));
const encodeOutgoing = Schema.encodeSync(Schema.fromJsonString(XcodeHostOutgoing));

/** One terminal's traffic. Output may already be buffered when the listener is added. */
export interface HostSessionListener {
  readonly output: (offset: number, data: Uint8Array) => void;
  readonly truncated: (lostBytes: number) => void;
  readonly exit: (exitCode: number, signal: number | null) => void;
  /** The connection ended; the session may still be alive in an external helper. */
  readonly disconnected: (reason: string) => void;
}

export class HostRequestFailed extends Schema.TaggedError<HostRequestFailed>()(
  "HostRequestFailed",
  {
    code: Schema.Union([XcodeHostFailureCode, Schema.Literal("disconnected")]),
    reason: Schema.String,
  },
) {
  override get message(): string {
    return this.reason;
  }
}

/** Why opening a link failed; `retry` is false when trying again cannot help. */
export class HostHandshakeFailed extends Schema.TaggedError<HostHandshakeFailed>()(
  "HostHandshakeFailed",
  { reason: Schema.String, retry: Schema.Boolean },
) {
  override get message(): string {
    return this.reason;
  }
}

type Buffered =
  | {
      readonly kind: "output";
      readonly offset: number;
      readonly data: Uint8Array;
    }
  | { readonly kind: "truncated"; readonly lostBytes: number }
  | {
      readonly kind: "exit";
      readonly exitCode: number;
      readonly signal: number | null;
    };

type SessionEvent = Extract<XcodeHostEvent, { sessionId: number }>;
type ReplyEvent = Exclude<Extract<XcodeHostEvent, { requestId: string }>, { type: "welcome" }>;

/** An open, authenticated WebSocket to `xcode-host`, after `hello`/`welcome`. */
export class HostLink {
  private readonly listeners = new Map<number, HostSessionListener>();
  // Output that arrives between `spawned`/`attached` and `listen`; the credit window bounds it.
  private readonly unclaimed = new Map<number, Array<Buffered>>();
  private readonly pending = new Map<
    string,
    {
      resolve: (event: ReplyEvent) => void;
      reject: (error: HostRequestFailed) => void;
    }
  >();
  private readonly monitorListeners = new Set<(event: ResourceMonitorEvent) => void>();
  private closeReason: string | undefined;
  private readonly closedCallbacks = new Set<(reason: string) => void>();
  private nextRequest = 0;
  private readonly socket: WebSocket;
  readonly welcome: XcodeHostWelcome;

  private constructor(
    socket: WebSocket,
    welcome: XcodeHostWelcome,
    early: ReadonlyArray<XcodeHostIncoming>,
  ) {
    this.socket = socket;
    this.welcome = welcome;
    socket.on("message", (data, isBinary) => this.receive(data, isBinary));
    socket.on("close", (code, reason) =>
      this.shutDown(reason.toString() || `the terminal host connection closed (${code})`),
    );
    socket.on("error", (error) => this.shutDown(error.message));
    for (const message of early) this.dispatch(message);
  }

  /** Upgrades `stream` and negotiates the protocol. */
  static open(options: {
    readonly stream: NodeStream.Duplex;
    readonly token: string;
    readonly homeKey: string;
    readonly timeoutMs: number;
  }): Promise<HostLink> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket("ws://xcode-host/", {
        createConnection: () => options.stream as never,
        headers: { authorization: `Bearer ${options.token}` },
        perMessageDeflate: false,
        handshakeTimeout: options.timeoutMs,
      });
      socket.binaryType = "nodebuffer";
      const early: Array<XcodeHostIncoming> = [];
      const timer = setTimeout(
        () =>
          fail(
            new HostHandshakeFailed({
              reason: "the terminal host did not answer",
              retry: true,
            }),
          ),
        options.timeoutMs,
      );
      const cleanup = () => {
        clearTimeout(timer);
        socket.removeAllListeners();
      };
      const fail = (error: HostHandshakeFailed) => {
        cleanup();
        socket.on("error", () => {});
        socket.terminate();
        reject(error);
      };
      socket.on("unexpected-response", (_request, response) => {
        const status = response.statusCode ?? 0;
        fail(
          new HostHandshakeFailed({
            reason:
              status === 401
                ? "the terminal host refused the token"
                : status === 403
                  ? "the terminal host refused the connection"
                  : `the terminal host answered HTTP ${status}`,
            retry: false,
          }),
        );
      });
      socket.on("error", (error) =>
        fail(new HostHandshakeFailed({ reason: error.message, retry: true })),
      );
      socket.on("close", () =>
        fail(
          new HostHandshakeFailed({
            reason: "the terminal host closed the connection",
            retry: true,
          }),
        ),
      );
      socket.on("open", () => {
        socket.send(
          encodeOutgoing({
            type: "hello",
            protocolVersions: [...XCODE_HOST_PROTOCOL_VERSIONS],
            homeKey: options.homeKey,
          }),
        );
      });
      socket.on("message", (data, isBinary) => {
        if (isBinary) return;
        let message: XcodeHostIncoming;
        try {
          message = decodeIncoming(data.toString());
        } catch (error) {
          fail(
            new HostHandshakeFailed({
              reason: `unreadable message: ${String(error)}`,
              retry: false,
            }),
          );
          return;
        }
        if (message.type === "welcome") {
          cleanup();
          resolve(new HostLink(socket, message, early));
          return;
        }
        if (message.type === "requestFailed" && message.code === "protocol-mismatch") {
          fail(new HostHandshakeFailed({ reason: message.message, retry: false }));
          return;
        }
        early.push(message);
      });
    });
  }

  get closed(): boolean {
    return this.closeReason !== undefined;
  }

  onClose(callback: (reason: string) => void): () => void {
    if (this.closeReason !== undefined) {
      callback(this.closeReason);
      return () => {};
    }
    this.closedCallbacks.add(callback);
    return () => this.closedCallbacks.delete(callback);
  }

  onMonitorEvent(callback: (event: ResourceMonitorEvent) => void): () => void {
    this.monitorListeners.add(callback);
    return () => this.monitorListeners.delete(callback);
  }

  /** Throws when the connection is gone, like a write to an ended PTY. */
  send(message: XcodeHostOutgoing): void {
    this.assertOpen();
    this.socket.send(encodeOutgoing(message));
  }

  input(sessionId: number, data: Uint8Array): void {
    this.assertOpen();
    this.socket.send(
      encodeXcodeHostFrame({
        kind: XCODE_HOST_FRAME_INPUT,
        sessionId,
        offset: 0,
        data,
      }),
    );
  }

  requestId(): string {
    this.nextRequest += 1;
    return `r${this.nextRequest}`;
  }

  /** Sends a request and resolves with the event that answers it. */
  request<T extends ReplyEvent["type"]>(
    message: Extract<XcodeHostOutgoing, { requestId: string }>,
    _reply: T,
  ): Promise<Extract<ReplyEvent, { type: T }>> {
    return new Promise((resolve, reject) => {
      if (this.closeReason !== undefined) {
        reject(
          new HostRequestFailed({
            code: "disconnected",
            reason: this.closeReason,
          }),
        );
        return;
      }
      this.pending.set(message.requestId, {
        resolve: resolve as (event: ReplyEvent) => void,
        reject,
      });
      this.socket.send(encodeOutgoing(message));
    });
  }

  /** Withdraws interest in a reply; a later answer is dropped. */
  forget(requestId: string): void {
    this.pending.delete(requestId);
  }

  listen(sessionId: number, listener: HostSessionListener): () => void {
    this.listeners.set(sessionId, listener);
    const buffered = this.unclaimed.get(sessionId);
    this.unclaimed.delete(sessionId);
    for (const event of buffered ?? []) this.deliver(listener, event);
    if (this.closeReason !== undefined) listener.disconnected(this.closeReason);
    return () => {
      if (this.listeners.get(sessionId) === listener) this.listeners.delete(sessionId);
    };
  }

  close(): void {
    this.socket.close();
    this.shutDown("closed by the server");
  }

  private assertOpen(): void {
    if (this.closeReason !== undefined) {
      throw new HostRequestFailed({
        code: "disconnected",
        reason: this.closeReason,
      });
    }
  }

  private receive(data: WebSocket.RawData, isBinary: boolean): void {
    if (isBinary) {
      const frame = decodeXcodeHostFrame(data as Buffer);
      if (frame?.kind !== XCODE_HOST_FRAME_OUTPUT) return;
      this.toSession(frame.sessionId, {
        kind: "output",
        offset: frame.offset,
        data: frame.data,
      });
      return;
    }
    let message: XcodeHostIncoming;
    try {
      message = decodeIncoming(data.toString());
    } catch (error) {
      this.socket.terminate();
      this.shutDown(`the terminal host sent an unreadable message: ${String(error)}`);
      return;
    }
    this.dispatch(message);
  }

  private dispatch(message: XcodeHostIncoming): void {
    switch (message.type) {
      case "truncated":
        return this.toSession(message.sessionId, {
          kind: "truncated",
          lostBytes: message.lostBytes,
        });
      case "exit":
        return this.toSession(message.sessionId, {
          kind: "exit",
          exitCode: message.exitCode,
          signal: message.signal,
        });
      case "spawned":
      case "attached":
        this.unclaimed.set(message.sessionId, []);
        return this.answer(message);
      case "sessions":
      case "inspected":
      case "ownedResult":
        return this.answer(message);
      case "requestFailed": {
        if (message.requestId === null) return;
        const waiter = this.pending.get(message.requestId);
        this.pending.delete(message.requestId);
        waiter?.reject(
          new HostRequestFailed({
            code: message.code,
            reason: message.message,
          }),
        );
        return;
      }
      case "welcome":
        return;
      default:
        for (const listener of this.monitorListeners) listener(message);
    }
  }

  private answer(event: ReplyEvent): void {
    const waiter = this.pending.get(event.requestId);
    this.pending.delete(event.requestId);
    waiter?.resolve(event);
  }

  private toSession(sessionId: SessionEvent["sessionId"], event: Buffered): void {
    const listener = this.listeners.get(sessionId);
    if (listener) {
      this.deliver(listener, event);
      return;
    }
    this.unclaimed.get(sessionId)?.push(event);
  }

  private deliver(listener: HostSessionListener, event: Buffered): void {
    switch (event.kind) {
      case "output":
        return listener.output(event.offset, event.data);
      case "truncated":
        return listener.truncated(event.lostBytes);
      case "exit":
        return listener.exit(event.exitCode, event.signal);
    }
  }

  private shutDown(reason: string): void {
    if (this.closeReason !== undefined) return;
    this.closeReason = reason;
    const error = new HostRequestFailed({
      code: "disconnected",
      reason: reason,
    });
    for (const waiter of this.pending.values()) waiter.reject(error);
    this.pending.clear();
    for (const listener of this.listeners.values()) listener.disconnected(reason);
    for (const callback of this.closedCallbacks) callback(reason);
    this.closedCallbacks.clear();
  }
}
