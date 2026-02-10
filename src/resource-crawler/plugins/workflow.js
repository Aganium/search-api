/**
 * Workflow Plugin
 * 
 * Extracts workflow metadata from n8n/langchain manifests:
 * - workflow name, nodes/tools, categories
 */

export async function workflowPlugin(seed, utils) {
  const { fetchWithTimeout, redactSecrets, truncateText } = utils;
  const { url, name, description, tags, workflow_type, nodes } = seed;
  
  const result = {
    resource_type: 'workflow',
    source_url: url || `local://workflow/${name}`,
    name: name || 'Unknown Workflow',
    description: description || '',
    tags: tags || [],
    data: null,
    discovered_at: new Date().toISOString(),
    success: false,
    error_code: null,
  };
  
  try {
    console.log(`[workflow] Processing ${name}`);
    
    // For URL-based workflows, try to fetch manifest
    if (url && url.startsWith('http')) {
      try {
        const response = await fetchWithTimeout(url);
        if (response.ok) {
          const workflow = await response.json();
          
          // Detect workflow type
          let detectedType = workflow_type || 'custom';
          if (workflow.nodes && Array.isArray(workflow.nodes)) {
            detectedType = 'n8n';
          } else if (workflow.chains || workflow.agents) {
            detectedType = 'langchain';
          }
          
          // Extract nodes/steps
          const extractedNodes = extractWorkflowNodes(workflow, detectedType);
          
          result.name = workflow.name || name;
          result.description = truncateText(redactSecrets(workflow.description || description || ''), 1000);
          result.tags = [...new Set([
            ...(tags || []),
            ...(workflow.tags || []),
            detectedType,
          ])];
          
          result.data = {
            workflow_type: detectedType,
            steps_count: extractedNodes.length,
            nodes: extractedNodes.slice(0, 50), // Limit to 50 nodes
            integrations: extractIntegrations(extractedNodes),
            version: workflow.version || '1.0.0',
          };
          
          result.success = true;
          console.log(`[workflow] Fetched ${result.name}: ${result.data.steps_count} steps (${detectedType})`);
          return result;
        }
      } catch (err) {
        // Fall through to seed-only mode
      }
    }
    
    // Seed-only mode
    result.description = truncateText(redactSecrets(description || ''), 1000);
    result.data = {
      workflow_type: workflow_type || 'custom',
      steps_count: nodes?.length || 0,
      nodes: (nodes || []).slice(0, 50),
      integrations: extractIntegrations(nodes || []),
    };
    
    result.success = true;
    console.log(`[workflow] Processed ${result.name} (seed-only mode)`);
    
  } catch (err) {
    console.error(`[workflow] Error processing ${name}:`, err.message);
    result.error_code = err.name === 'AbortError' ? 'TIMEOUT' : 'PROCESS_ERROR';
    result.description = err.message;
  }
  
  return result;
}

function extractWorkflowNodes(workflow, type) {
  const nodes = [];
  
  if (type === 'n8n' && workflow.nodes) {
    for (const node of workflow.nodes) {
      nodes.push({
        name: node.name,
        type: node.type,
        category: node.typeVersion ? `v${node.typeVersion}` : null,
      });
    }
  } else if (type === 'langchain') {
    // Extract from chains/agents
    if (workflow.chains) {
      for (const chain of Object.keys(workflow.chains)) {
        nodes.push({ name: chain, type: 'chain' });
      }
    }
    if (workflow.agents) {
      for (const agent of Object.keys(workflow.agents)) {
        nodes.push({ name: agent, type: 'agent' });
      }
    }
  }
  
  return nodes;
}

function extractIntegrations(nodes) {
  const integrations = new Set();
  
  for (const node of nodes || []) {
    if (node.type) {
      // Extract integration name from n8n node types
      const match = node.type.match(/n8n-nodes-base\.(\w+)/);
      if (match) {
        integrations.add(match[1]);
      } else {
        integrations.add(node.type);
      }
    }
  }
  
  return [...integrations].slice(0, 20);
}
