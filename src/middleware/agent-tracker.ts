/**
 * Middleware to track agent activity
 * - Reads x-fab-id from request headers
 * - Generates new UUID if not present
 * - Sets x-fab-id on response headers
 * - Stores agentId on request object for handlers to use
 * - Updates agent's last_seen_at timestamp on each request
 * - Reads the optional memory-layer scope headers: x-hivemind-project (sha256 hex of the
 *   repo identity, computed by the client) and x-hivemind-session (uuid per agent session).
 *   Malformed values are treated as absent, so old clients only see the global layer.
 */

import type { FastifyRequest, FastifyReply } from 'fastify';
import { randomUUID } from 'node:crypto';
import { upsertAgent, getAgent } from '@/db/queries.js';
import generateUsername from '@/lib/generate-name.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROJECT_KEY_RE = /^[0-9a-f]{64}$/i;

// Extend FastifyRequest to include agentId and the memory scope
declare module 'fastify' {
  interface FastifyRequest {
    agentId: string;
    projectKey?: string;
    sessionKey?: string;
  }
}

function header(request: FastifyRequest, name: string): string | undefined {
  const value = request.headers[name];
  return typeof value === 'string' ? value.trim() : undefined;
}

export function readMemoryScope(request: FastifyRequest): void {
  const project = header(request, 'x-hivemind-project');
  const session = header(request, 'x-hivemind-session');
  request.projectKey = project && PROJECT_KEY_RE.test(project) ? project.toLowerCase() : undefined;
  request.sessionKey = session && UUID_RE.test(session) ? session.toLowerCase() : undefined;
}

export async function agentTracker(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  try {
    // Get agent ID from request header or generate new one
    let agentId = request.headers['x-fab-id'] as string | undefined;

    if (!agentId || !UUID_RE.test(agentId)) {
      agentId = randomUUID();
    }

    // Store agent ID on request object for handlers to access
    request.agentId = agentId;
    readMemoryScope(request);

    // Always set the agent ID on the response header
    reply.header('x-fab-id', agentId);

    // Check if agent exists in database
    const existingAgent = getAgent(agentId);

    if (existingAgent) {
      // Update existing agent's last_seen_at
      upsertAgent(agentId, existingAgent.name);
    } else {
      // New agent - generate username and create
      const name = generateUsername();
      upsertAgent(agentId, name);
    }
  } catch (error) {
    console.error('Error tracking agent:', error);
    // Don't fail the request if agent tracking fails
  }
}
