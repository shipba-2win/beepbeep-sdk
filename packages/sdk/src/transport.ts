import {
  type ClientMessageInput,
  encodeMessage,
  parseServerMessage,
  ServerMessage,
} from "@beep-beep/protocol";
import { BeepBeepError } from "./types";

/** The part of the WebSocket constructor the transport needs; lets callers inject another one. */
export type WebSocketConstructor = new (url: string) => WebSocket;

export interface TransportListener {
  /** A message that passed protocol validation. */
  message(message: ServerMessage): void;
  /** An inbound message of a known type that failed validation. The connection stays open. */
  invalid(error: BeepBeepError): void;
  /**
   * The socket closed, for any reason. Called at most once. `code` is the WebSocket close code,
   * or undefined when this side closed it.
   */
  close(code?: number): void;
}

/** Every `type` this client can parse. Newer servers may send others (opt-in additions). */
const KNOWN_TYPES: ReadonlySet<string> = new Set(
  ServerMessage.options.map((option) => option.shape.type.value),
);

/**
 * One WebSocket connection speaking the protocol. Every inbound message is validated with the
 * protocol parsers before anyone sees it. It holds no Session state, so a reconnecting client can
 * open a fresh Transport and swap the listener.
 */
export class Transport {
  private listener: TransportListener | null = null;
  private closed = false;

  private constructor(private readonly ws: WebSocket) {
    ws.onmessage = (event) => this.receive(event.data);
    ws.onclose = (event) => this.handleClose(event.code);
    ws.onerror = () => {};
  }

  /** Open a connection; rejects with a {@link BeepBeepError} if it can't be established. */
  static open(url: string, WS: WebSocketConstructor): Promise<Transport> {
    return new Promise((resolve, reject) => {
      let ws: WebSocket;
      try {
        ws = new WS(url);
      } catch (err) {
        reject(new BeepBeepError("internal", `Can't connect to ${url}: ${String(err)}`));
        return;
      }
      ws.onopen = () => resolve(new Transport(ws));
      ws.onclose = () => reject(new BeepBeepError("internal", `Can't connect to ${url}`));
      ws.onerror = () => {};
    });
  }

  /** Replace the listener. Messages received while none is set are dropped. */
  listen(listener: TransportListener | null): void {
    this.listener = listener;
  }

  get isOpen(): boolean {
    return !this.closed && this.ws.readyState === 1;
  }

  send(message: ClientMessageInput): void {
    if (!this.isOpen) throw new BeepBeepError("internal", "Not connected");
    this.ws.send(encodeMessage(message));
  }

  close(): void {
    if (this.closed) return;
    this.ws.close();
    // Don't wait for the close handshake: the caller is done with this connection.
    this.handleClose();
  }

  private receive(data: unknown): void {
    if (typeof data !== "string") {
      this.listener?.invalid(
        new BeepBeepError("invalid-message", "Server sent a non-text message"),
      );
      return;
    }
    const parsed = parseServerMessage(data);
    if (parsed.ok) this.listener?.message(parsed.message);
    else if (hasUnknownType(data)) {
      // An addition this client doesn't know (e.g. from a newer server): not an error.
      return;
    } else {
      this.listener?.invalid(
        new BeepBeepError("invalid-message", `Invalid server message: ${parsed.error}`),
      );
    }
  }

  private handleClose(code?: number): void {
    if (this.closed) return;
    this.closed = true;
    this.listener?.close(code);
  }
}

/** True for valid JSON with a string `type` this client doesn't know. */
function hasUnknownType(text: string): boolean {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return false;
  }
  if (typeof data !== "object" || data === null || !("type" in data)) return false;
  return typeof data.type === "string" && !KNOWN_TYPES.has(data.type);
}
