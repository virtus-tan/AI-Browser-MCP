/**
 * Minimal, dependency-free RFC 6455 WebSocket server.
 *
 * Only what the bridge needs: text frames, ping/pong, close, fragmentation.
 * No extensions, no permessage-deflate, no binary application data.
 */

import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";

const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const OP_CONTINUATION = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export class WsConnection extends EventEmitter {
  constructor(socket, req) {
    super();
    this.socket = socket;
    this.req = req;
    this._buf = Buffer.alloc(0);
    this._closed = false;
    this._fragments = [];
    this._fragmentOpcode = 0;
    this._alive = true;

    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("close", () => this._finish());
    socket.on("end", () => this._finish());
    socket.on("error", (err) => {
      this.emit("error", err);
      this._finish();
    });
    socket.setNoDelay(true);
    socket.setTimeout(0);
  }

  get remote() {
    return `${this.req.socket.remoteAddress}:${this.req.socket.remotePort}`;
  }

  send(value) {
    if (this._closed) return false;
    const text = typeof value === "string" ? value : JSON.stringify(value);
    try {
      this.socket.write(encodeFrame(OP_TEXT, Buffer.from(text, "utf8")));
      return true;
    } catch {
      this._finish();
      return false;
    }
  }

  ping() {
    if (this._closed) return;
    try {
      this.socket.write(encodeFrame(OP_PING, Buffer.alloc(0)));
    } catch {
      this._finish();
    }
  }

  close(code = 1000, reason = "") {
    if (this._closed) return;
    const payload = Buffer.alloc(2 + Buffer.byteLength(reason));
    payload.writeUInt16BE(code, 0);
    payload.write(reason, 2, "utf8");
    try {
      this.socket.write(encodeFrame(OP_CLOSE, payload));
    } catch {
      /* ignore */
    }
    try {
      this.socket.end();
    } catch {
      /* ignore */
    }
    this._finish();
  }

  _finish() {
    if (this._closed) return;
    this._closed = true;
    try {
      this.socket.destroy();
    } catch {
      /* ignore */
    }
    this.emit("close");
  }

  _onData(chunk) {
    if (this._closed) return;
    this._buf = this._buf.length ? Buffer.concat([this._buf, chunk]) : chunk;

    for (;;) {
      const buf = this._buf;
      if (buf.length < 2) return;

      const b0 = buf[0];
      const b1 = buf[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;

      let len = b1 & 0x7f;
      let off = 2;

      if (len === 126) {
        if (buf.length < off + 2) return;
        len = buf.readUInt16BE(off);
        off += 2;
      } else if (len === 127) {
        if (buf.length < off + 8) return;
        const big = buf.readBigUInt64BE(off);
        if (big > BigInt(64 * 1024 * 1024)) {
          this.close(1009, "frame too large");
          return;
        }
        len = Number(big);
        off += 8;
      }

      let maskKey = null;
      if (masked) {
        if (buf.length < off + 4) return;
        maskKey = buf.subarray(off, off + 4);
        off += 4;
      }

      if (buf.length < off + len) return;

      let payload = buf.subarray(off, off + len);
      if (masked) {
        const out = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) out[i] = payload[i] ^ maskKey[i & 3];
        payload = out;
      }
      this._buf = buf.subarray(off + len);

      switch (opcode) {
        case OP_PING:
          try {
            this.socket.write(encodeFrame(OP_PONG, payload));
          } catch {
            this._finish();
          }
          break;
        case OP_PONG:
          this._alive = true;
          break;
        case OP_CLOSE:
          this.close(1000, "");
          return;
        case OP_TEXT:
        case OP_BINARY:
          if (fin) {
            this._deliver(opcode, payload);
          } else {
            this._fragmentOpcode = opcode;
            this._fragments = [payload];
          }
          break;
        case OP_CONTINUATION:
          this._fragments.push(payload);
          if (fin) {
            const joined = Buffer.concat(this._fragments);
            this._fragments = [];
            this._deliver(this._fragmentOpcode || OP_TEXT, joined);
          }
          break;
        default:
          this.close(1002, "unsupported opcode");
          return;
      }
    }
  }

  _deliver(opcode, payload) {
    if (opcode !== OP_TEXT) return; // binary is unused by this protocol
    let msg;
    try {
      msg = JSON.parse(payload.toString("utf8"));
    } catch {
      this.emit("badjson", payload.toString("utf8").slice(0, 200));
      return;
    }
    this.emit("message", msg);
  }
}

/**
 * Upgrade an existing HTTP server to accept WebSocket connections.
 *
 * @param {import("node:http").Server} server
 * @param {(conn: WsConnection, url: URL, req: import("node:http").IncomingMessage) => void} onConnection
 */
export function attachWebSocketServer(server, onConnection) {
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);

    const key = req.headers["sec-websocket-key"];
    const upgrade = String(req.headers.upgrade || "").toLowerCase();

    if (upgrade !== "websocket" || !key) {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const accept = createHash("sha1").update(key + GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        "\r\n",
    );

    const conn = new WsConnection(socket, req);
    if (head && head.length) conn._onData(head);
    onConnection(conn, url, req);
  });
}
