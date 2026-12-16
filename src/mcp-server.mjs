import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

import {
  DEFAULT_BASE_URL,
  buildArtifacts,
  exportAgentOsHarness,
  readJson,
  readPolicy,
  searchSourceMap,
  sourceMapFreshness,
} from './core.mjs';
import {
  buildMicroEcfContextPack,
  buildMicroEcfResidentStatus,
} from './resident.mjs';
import {
  buildHandoff,
  buildWorklogStatus,
  readWorklogArtifacts,
} from './work-memory.mjs';

const PACKAGE_VERSION = JSON.parse(
  fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

const TOOLS = [
  {
    name: 'micro_ecf.search_context',
    description: 'Search local Micro ECF source-map summaries. Returns metadata only, not raw source contents.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'number' },
      },
      required: ['query'],
    },
  },
  {
    name: 'micro_ecf.get_source',
    description: 'Read one source metadata record from the local source map by source id or path.',
    inputSchema: {
      type: 'object',
      properties: {
        source_id: { type: 'string' },
        path: { type: 'string' },
      },
    },
  },
  {
    name: 'micro_ecf.get_policy',
    description: 'Read the local Micro ECF policy file.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'micro_ecf.build_packet',
    description: 'Build local context-packet, policy-summary, source-map, and deployment-preview artifacts.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'micro_ecf.export_agent_os_harness',
    description: 'Export a no-spend Agent OS Harness packet from the local Micro ECF policy.',
    inputSchema: {
      type: 'object',
      properties: {
        output: { type: 'string' },
      },
    },
  },
  {
    name: 'micro_ecf.status',
    description: 'Return local Micro ECF resident status for the current artifact root.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'micro_ecf.context_pack',
    description: 'Return a Codex/IDE-friendly local context pack summary without raw source content.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string' },
      },
    },
  },
  {
    name: 'micro_ecf.worklog_status',
    description: 'Read local Micro ECF worklog current/history/checkpoint status. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'micro_ecf.handoff',
    description: 'Read local Micro ECF next-session handoff summary. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'micro_ecf.work_memory',
    description: 'Read local worklog, docs-sync plan, handoff, and latest summary artifacts. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

export async function startStdioMcpServer({ root, projectRoot }) {
  const resolvedRoot = path.resolve(root);
  const project = path.resolve(projectRoot || path.dirname(resolvedRoot));
  const rel = path.relative(project, resolvedRoot);
  if (!rel || rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel))
    throw Error('The artifact directory must be inside the Micro ECF project.');
  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  for await (const line of rl) {
    if (!line.trim()) continue;
    const request = JSON.parse(line);
    try {
      const result = await handleRequest(request, resolvedRoot, project);
      writeResponse({ jsonrpc: '2.0', id: request.id, result });
    } catch (err) {
      writeResponse({
        jsonrpc: '2.0',
        id: request.id,
        error: {
          code: -32000,
          message: err.message,
        },
      });
    }
  }
}

async function handleRequest(request, root, projectRoot) {
  if (request.method === 'initialize') {
    return {
      protocolVersion: '2024-11-05',
      serverInfo: {
        name: 'micro-ecf',
        version: PACKAGE_VERSION,
      },
      capabilities: {
        tools: {},
      },
    };
  }

  if (request.method === 'tools/list') {
    return { tools: TOOLS };
  }

  if (request.method === 'tools/call') {
    const name = request.params?.name;
    const args = request.params?.arguments || {};
    const payload = await callTool(name, args, root, projectRoot);
    return {
      content: [
        {
          type: 'text',
          text: JSON.stringify(payload, null, 2),
        },
      ],
    };
  }

  return {};
}

async function callTool(name, args, root, projectRoot) {
  const policyPath = path.join(root, 'policy.json');
  const sourceMapPath = path.join(root, 'source-map.json');

  if (name === 'micro_ecf.search_context') {
    requireFreshContext(root, projectRoot);
    const sourceMap = readJson(sourceMapPath);
    return searchSourceMap(sourceMap, args.query, Number(args.limit || 10));
  }

  if (name === 'micro_ecf.get_source') {
    requireFreshContext(root, projectRoot);
    const sourceMap = readJson(sourceMapPath);
    const source = (sourceMap.sources || []).find((entry) => (
      entry.id === args.source_id || entry.path === args.path
    ));
    if (!source) throw new Error('Source metadata not found');
    return source;
  }

  if (name === 'micro_ecf.get_policy') {
    return readPolicy(policyPath).policy;
  }

  if (name === 'micro_ecf.build_packet') {
    return buildArtifacts({
      projectRoot,
      policyPath,
      sourceMapPath,
      outputDir: root,
    });
  }

  if (name === 'micro_ecf.export_agent_os_harness') {
    const outputPath = path.resolve(root, args.output || 'harness-export.json');
    const relativeOutput = path.relative(root, outputPath);
    if (relativeOutput === '..' || relativeOutput.startsWith(`..${path.sep}`) || path.isAbsolute(relativeOutput)) {
      throw new Error('Harness export output must stay within the configured Micro ECF artifact root');
    }
    const { output, freshness } = exportAgentOsHarness({
      projectRoot,
      policyPath,
      outputPath,
      baseUrl: DEFAULT_BASE_URL,
      artifactRefs: artifactRefsFor(root),
    });
    return {
      ok: true,
      output,
      freshness,
      no_spend: true,
    };
  }

  if (name === 'micro_ecf.status') {
    return buildMicroEcfResidentStatus({
      targetDir: projectRoot,
      outputDir: root,
    });
  }

  if (name === 'micro_ecf.context_pack') {
    return buildMicroEcfContextPack({
      targetDir: projectRoot,
      outputDir: root,
      task: args.task,
    });
  }

  if (name === 'micro_ecf.worklog_status') {
    return buildWorklogStatus({
      targetDir: projectRoot,
      outputDir: root,
    });
  }

  if (name === 'micro_ecf.handoff') {
    return buildHandoff({
      targetDir: projectRoot,
      outputDir: root,
    });
  }

  if (name === 'micro_ecf.work_memory') {
    return readWorklogArtifacts({
      targetDir: projectRoot,
      outputDir: root,
    });
  }

  throw new Error(`Unknown tool: ${name}`);
}

function requireFreshContext(root, projectRoot) {
  const policy = readPolicy(path.join(root, 'policy.json')).policy;
  const sourceMap = readJson(path.join(root, 'source-map.json'));
  const packetPath = path.join(root, 'context-packet.json');
  const packet = fs.existsSync(packetPath) ? readJson(packetPath) : null;
  const check = sourceMapFreshness(projectRoot, sourceMap, policy, packet);
  if (!check.ok) {
    throw new Error(`Context is not fresh (${check.reason}); run micro-ecf index . and micro-ecf build-packet in the source project.`);
  }
}

function artifactRefsFor(root) {
  return {
    context_packet: path.join(root, 'context-packet.json').replace(/\\/g, '/'),
    policy_summary: path.join(root, 'policy-summary.json').replace(/\\/g, '/'),
    source_map: path.join(root, 'source-map.json').replace(/\\/g, '/'),
    deployment_preview: path.join(root, 'deployment-preview.json').replace(/\\/g, '/'),
  };
}

function writeResponse(response) {
  process.stdout.write(`${JSON.stringify(response)}\n`);
}

if (process.argv[1] && process.argv[1].endsWith('mcp-server.mjs')) {
  const rootArg = process.argv[2] || '.micro-ecf';
  const dirIndex = process.argv.indexOf('--dir');
  const projectRoot = dirIndex >= 0 ? process.argv[dirIndex + 1] : undefined;
  startStdioMcpServer({ root: rootArg, projectRoot }).catch((err) => {
    console.error(JSON.stringify({ ok: false, error: err.message }, null, 2));
    process.exit(1);
  });
}
