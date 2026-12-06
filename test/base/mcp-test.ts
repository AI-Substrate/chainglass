/**
 * MCP Test Helper for @chainglass/mcp-server tests.
 *
 * Uses InMemoryTransport from @modelcontextprotocol/sdk directly against
 * `createMcpServer()` (no CLI `cg mcp` subprocess needed).
 */

import { createMcpServer } from '@chainglass/mcp-server';
import type { ILogger } from '@chainglass/shared';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

export interface McpTestClient {
  client: Client;
  stderr: string[];
  close: () => Promise<void>;
}

function createCapturingLogger(stderr: string[]): ILogger {
  const record = (level: string, message: string, extra?: unknown) => {
    stderr.push(
      extra !== undefined
        ? `[${level}] ${message} ${JSON.stringify(extra)}\n`
        : `[${level}] ${message}\n`
    );
  };
  const logger: ILogger = {
    trace: (message, data) => record('TRACE', message, data),
    debug: (message, data) => record('DEBUG', message, data),
    info: (message, data) => record('INFO', message, data),
    warn: (message, data) => record('WARN', message, data),
    error: (message, err, data) => record('ERROR', message, { err: err?.message, ...data }),
    fatal: (message, err, data) => record('FATAL', message, { err: err?.message, ...data }),
    child: () => logger,
  };
  return logger;
}

export async function createTestClient(): Promise<McpTestClient> {
  const stderr: string[] = [];
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer({ logger: createCapturingLogger(stderr) });
  const client = new Client({ name: 'test-client', version: '1.0.0' }, { capabilities: {} });

  await server.connect(serverTransport);
  await client.connect(clientTransport);

  return {
    client,
    stderr,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

export { afterEach, beforeEach, describe, expect, it } from 'vitest';
