/**
 * Mock Agent Server for Integration Tests
 * 
 * Simulates an Agenium-compatible agent that responds to:
 * - GET /health - Health check
 * - GET /.well-known/agent.json - Agent card (capabilities, methods)
 * - POST /a2a/handshake - mTLS handshake simulation
 */

import express from 'express';

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 9999;
const AGENT_NAME = process.env.AGENT_NAME || 'mock-agent';
const PUBLIC_KEY = process.env.PUBLIC_KEY || 'ed25519:mock-agent-public-key-12345';
const SIMULATE_KEY_MISMATCH = process.env.SIMULATE_KEY_MISMATCH === 'true';
const SIMULATE_SLOW = parseInt(process.env.SIMULATE_SLOW_MS || '0');
const SIMULATE_ERROR = process.env.SIMULATE_ERROR === 'true';

// Agent card definition
const agentCard = {
  name: AGENT_NAME,
  description: `Mock agent ${AGENT_NAME} for testing`,
  version: '1.0.0',
  protocol_versions: ['1.0', '1.1'],
  public_key: SIMULATE_KEY_MISMATCH ? 'ed25519:WRONG-KEY-12345' : PUBLIC_KEY,
  capabilities: ['a2a.messaging', 'a2a.tasks', 'tools.execute'],
  methods: [
    {
      name: 'send_message',
      description: 'Send a message to the agent',
      input_schema: {
        type: 'object',
        properties: {
          content: { type: 'string', description: 'Message content' },
          priority: { type: 'string', enum: ['low', 'normal', 'high'] }
        },
        required: ['content']
      },
      output_schema: {
        type: 'object',
        properties: {
          message_id: { type: 'string' },
          status: { type: 'string' }
        }
      }
    },
    {
      name: 'execute_task',
      description: 'Execute a task asynchronously',
      input_schema: {
        type: 'object',
        properties: {
          task_type: { type: 'string' },
          parameters: { type: 'object' }
        },
        required: ['task_type']
      },
      output_schema: {
        type: 'object',
        properties: {
          task_id: { type: 'string' },
          status: { type: 'string' }
        }
      }
    }
  ],
  tags: ['messaging', 'tasks', 'automation', 'mock'],
  contact: 'test@example.com'
};

// Simulate latency
async function maybeDelay() {
  if (SIMULATE_SLOW > 0) {
    await new Promise(r => setTimeout(r, SIMULATE_SLOW));
  }
}

// Health endpoint
app.get('/health', async (req, res) => {
  await maybeDelay();
  if (SIMULATE_ERROR) {
    return res.status(500).json({ error: 'Simulated error' });
  }
  res.json({ status: 'healthy', agent: AGENT_NAME });
});

// Agent card endpoint (well-known)
app.get('/.well-known/agent.json', async (req, res) => {
  await maybeDelay();
  if (SIMULATE_ERROR) {
    return res.status(500).json({ error: 'Simulated error' });
  }
  res.json(agentCard);
});

// A2A handshake endpoint
app.post('/a2a/handshake', async (req, res) => {
  await maybeDelay();
  if (SIMULATE_ERROR) {
    return res.status(500).json({ error: 'Simulated error' });
  }
  
  res.json({
    success: true,
    agent_uri: `agent://${AGENT_NAME}`,
    public_key: agentCard.public_key,
    protocol_version: '1.0',
    capabilities: agentCard.capabilities,
    timestamp: new Date().toISOString()
  });
});

// Alternative agent card endpoint
app.get('/agent/card', async (req, res) => {
  await maybeDelay();
  if (SIMULATE_ERROR) {
    return res.status(500).json({ error: 'Simulated error' });
  }
  res.json(agentCard);
});

// Root endpoint
app.get('/', (req, res) => {
  res.json({
    name: AGENT_NAME,
    type: 'mock-agent',
    endpoints: [
      '/.well-known/agent.json',
      '/a2a/handshake',
      '/health'
    ]
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`[mock-agent] ${AGENT_NAME} listening on :${PORT}`);
  console.log(`[mock-agent] Public key: ${PUBLIC_KEY}`);
  console.log(`[mock-agent] Key mismatch simulation: ${SIMULATE_KEY_MISMATCH}`);
  console.log(`[mock-agent] Slow simulation: ${SIMULATE_SLOW}ms`);
  console.log(`[mock-agent] Error simulation: ${SIMULATE_ERROR}`);
});
