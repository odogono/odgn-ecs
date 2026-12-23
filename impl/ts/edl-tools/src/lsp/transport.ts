import type { Readable, Writable } from 'node:stream';

import type { JsonRpcMessage } from './protocol';

const HEADER_DELIMITER = Buffer.from('\r\n\r\n', 'ascii');

/** Encodes a JSON-RPC message with an LSP `Content-Length` header in UTF-8 bytes. */
export const encodeLspMessage = (message: JsonRpcMessage): Buffer => {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
  return Buffer.concat([header, body]);
};

export type LspTransport = {
  close: () => void;
  send: (message: JsonRpcMessage) => void;
};

/**
 * Connects a byte-accurate LSP `Content-Length` reader/writer over stdio
 * (or any Node.js `Readable`/`Writable` stream pair).
 */
export const createLspTransport = (
  input: Readable,
  output: Writable,
  onMessage: (message: JsonRpcMessage) => void,
  onError?: (error: Error) => void,
  onClose?: () => void
): LspTransport => {
  let buffer: Buffer = Buffer.alloc(0);
  let closed = false;

  const parseNext = (): boolean => {
    const headerEnd = buffer.indexOf(HEADER_DELIMITER);
    if (headerEnd === -1) {
      return false;
    }
    const headerText = buffer.subarray(0, headerEnd).toString('ascii');
    let contentLength = -1;
    for (const line of headerText.split('\r\n')) {
      const match = /^content-length:\s*(\d+)\s*$/i.exec(line);
      if (match) {
        contentLength = Number.parseInt(match[1]!, 10);
      }
    }
    if (contentLength < 0 || !Number.isFinite(contentLength)) {
      buffer = buffer.subarray(headerEnd + HEADER_DELIMITER.length);
      onError?.(new Error(`Invalid LSP header: missing Content-Length`));
      return true;
    }
    const bodyStart = headerEnd + HEADER_DELIMITER.length;
    const bodyEnd = bodyStart + contentLength;
    if (buffer.length < bodyEnd) {
      return false;
    }
    const bodyText = buffer.subarray(bodyStart, bodyEnd).toString('utf8');
    buffer = buffer.subarray(bodyEnd);
    try {
      const message = JSON.parse(bodyText) as JsonRpcMessage;
      onMessage(message);
    } catch (error) {
      onError?.(
        error instanceof Error
          ? error
          : new Error(`Invalid JSON: ${String(error)}`)
      );
    }
    return true;
  };

  const handleData = (chunk: Buffer | string) => {
    if (closed) {
      return;
    }
    const bytes =
      typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    buffer = Buffer.concat([buffer, bytes]);
    while (!closed && parseNext()) {
      // Drain all complete frames in the buffer.
    }
  };

  const handleEnd = () => {
    if (!closed) {
      closed = true;
      onClose?.();
    }
  };

  input.on('data', handleData);
  input.on('end', handleEnd);
  input.on('close', handleEnd);

  return {
    close: () => {
      if (closed) {
        return;
      }
      closed = true;
      input.off('data', handleData);
      input.off('end', handleEnd);
      input.off('close', handleEnd);
    },
    send: message => {
      if (!closed) {
        output.write(encodeLspMessage(message));
      }
    }
  };
};
