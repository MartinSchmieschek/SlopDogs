// Streamable HTTP MCP transport at POST /mcp.
//
// Stateless mode: every POST creates a fresh Server + Transport, processes one
// JSON-RPC request, responds, and tears down. No session handshake, no SSE
// long-poll. Works for Claude.ai Connectors, Cursor, Claude Desktop/Code, and
// the OpenAI Responses API's "mcp" tool type.

import { Router, type Request, type Response } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';
import { promises as fs, readFileSync } from 'fs';
import path from 'path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
    ListResourcesRequestSchema,
    ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { getKennelTools } from '../tools/kennels';
import { getNodeTools } from '../tools/nodes';
import { getMetaTools, setMetaToolRegistry } from '../tools/meta';
import { getAclTools } from '../tools/acl';
import { getKeyTools } from '../tools/keys';
import { pluginWerkzeuge } from '../tools/plugins';
import { PluginRegistry } from '../../services/plugins/PluginRegistry';
import { getMyPagesTools } from '../tools/myPages';
import { getSnapshotTools } from '../tools/snapshots';
import { type ToolDeps, type ToolDef, unknownArgsRefusal } from '../tools/types';
import { SchalterArgumente } from '../tools/schalterArgumente';
import type { AuthCtx } from '../auth/middleware';
import { buildMcpInitializeInstructions } from '../spuren-brief';
import { buildWerkzeugkasten } from '../werkzeugkasten';
import { envFirst } from '@martinschmieschek/slopdogs-core/runtime';
import { LocalMode } from '../../server-app/LocalMode';

/**
 * Welle 11: tools/list token diet. The full long-form description is kept on
 * the ToolDef and reachable via describe_tool(name); tools/list ships only a
 * one-liner so a session handshake doesn't burn 5-10k tokens on description text.
 *
 * Strategy: first sentence (cut at ".", "!" or "?" followed by whitespace) up to
 * 120 chars, else a hard 140-char clip with ellipsis.
 */
function shortDescription(d: string): string {
    if (!d) return '';
    const m = d.match(/^([\s\S]{1,120}?[.!?])\s/);
    if (m) return m[1];
    return d.length > 140 ? d.slice(0, 137) + '...' : d;
}

let cachedSkill: string | null = null;

async function loadSkill(projectRoot: string): Promise<string> {
    if (cachedSkill !== null) return cachedSkill;
    const candidates = [path.join(projectRoot, 'mcp', 'skill.md'), path.join(projectRoot, '..', 'mcp', 'skill.md')];
    for (const p of candidates) {
        try {
            cachedSkill = await fs.readFile(p, 'utf-8');
            return cachedSkill;
        } catch {
            /* try next */
        }
    }
    cachedSkill = '';
    return cachedSkill;
}

let cachedVersion: string | null = null;

/** serverInfo.version folgt package.json statt eines Literals. */
function loadPackageVersion(projectRoot: string): string {
    if (cachedVersion !== null) return cachedVersion;
    const candidates = [path.join(projectRoot, 'package.json'), path.join(projectRoot, '..', 'package.json')];
    for (const p of candidates) {
        try {
            const version = JSON.parse(readFileSync(p, 'utf-8')).version;
            if (typeof version === 'string' && version) {
                cachedVersion = version;
                return cachedVersion;
            }
        } catch {
            /* try next */
        }
    }
    cachedVersion = '0.0.0';
    return cachedVersion;
}

/** Stable URI fer the skill resource -- MCP-Clients addressieren es so. */
const SKILL_RESOURCE_URI = 'slopdogs://skill';
/** Frueherer Name (dataDogs) -- bleibt lesbar, bis alle Notizen und Skills umgestellt sind (P7). */
const LEGACY_SKILL_RESOURCE_URI = 'datadogs://skill';

function buildServer(tools: ToolDef[], ctx: AuthCtx, deps: ToolDeps, skillContent: string, version: string): Server {
    const toolMap = new Map(tools.map((t) => [t.name, t]));
    // Welle 8 (P6): skill.md zusaetzlich als MCP-Resource exponieren. Wir behalten
    // die kurze `instructions`-Variante fuer MCP-Clients ohne Resource-Support;
    // der volle Inhalt ist ueber Resource `slopdogs://skill` abrufbar.
    const shortInstructions = buildMcpInitializeInstructions(Boolean(skillContent), buildWerkzeugkasten(deps.baseDogsList));
    const server = new Server(
        { name: 'slopdogs', version },
        {
            capabilities: { tools: {}, resources: {} },
            instructions: shortInstructions,
        },
    );

    server.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: tools.map((t) => ({
            name: t.name,
            description: shortDescription(t.description),
            inputSchema: t.inputSchema as any,
        })),
    }));

    server.setRequestHandler(CallToolRequestSchema, async (req): Promise<any> => {
        const tool = toolMap.get(req.params.name);
        if (!tool) {
            return {
                content: [{ type: 'text', text: `Unknown tool: ${req.params.name}` }],
                isError: true,
            };
        }
        const refused = unknownArgsRefusal(tool, req.params.arguments);
        if (refused) {
            return { content: [{ type: 'text', text: refused.message }], isError: true };
        }
        try {
            return await tool.handler(SchalterArgumente.normalisiere(tool.inputSchema, req.params.arguments), ctx, deps);
        } catch (err: any) {
            return {
                content: [{ type: 'text', text: `Tool ${tool.name} failed: ${err?.message ?? err}` }],
                isError: true,
            };
        }
    });

    // Resources: skill.md -- Clients koennen den vollen Skill-Guide lesen,
    // ohne dass er als (gekuerzte) `instructions` im Connection-Handshake landet.
    server.setRequestHandler(ListResourcesRequestSchema, async () => ({
        resources: [
            {
                uri: SKILL_RESOURCE_URI,
                name: 'Skill: SlopDogs MCP usage guide',
                description: 'Vollstaendiger Voidtongue/Pirate-Brief mit Tool-Workflows, Sandbox-Grenzen und Stale-Snapshot-Konventionen.',
                mimeType: 'text/markdown',
            },
            {
                uri: LEGACY_SKILL_RESOURCE_URI,
                name: 'Skill: SlopDogs MCP usage guide (deprecated URI)',
                description: `deprecated — use ${SKILL_RESOURCE_URI}`,
                mimeType: 'text/markdown',
            },
        ],
    }));

    server.setRequestHandler(ReadResourceRequestSchema, async (req): Promise<any> => {
        const uri = req.params.uri;
        if (uri !== SKILL_RESOURCE_URI && uri !== LEGACY_SKILL_RESOURCE_URI) {
            // Unknown resource -- MCP SDK turns thrown errors into proper JSON-RPC errors.
            throw new Error(`Unknown resource: ${uri}`);
        }
        return {
            contents: [
                {
                    uri,
                    mimeType: 'text/markdown',
                    text: skillContent,
                },
            ],
        };
    });

    return server;
}

/**
 * createMcpRouter is invoked once at startup. The snapshotCache comes from
 * the caller (main.ts) so MCP and the OpenAPI Actions transport observe the
 * same void memory.
 */
export function createMcpRouter(deps: ToolDeps): Router {
    const router = Router();
    const serverTools: ToolDef[] = [
        ...getKennelTools(),
        ...getNodeTools(),
        ...getSnapshotTools(),
        ...getAclTools(),
        ...getKeyTools(),
        ...getMyPagesTools(),
        ...getMetaTools(),
    ];
    // Die Werkzeuge der Plugins aus der Config (Teil 7.8); ein Name des Servers wird nie ueberdeckt.
    const tools: ToolDef[] = [...serverTools, ...pluginWerkzeuge(deps.plugins, serverTools)];
    // Wire the registry into the meta module so describe_tool can resolve names
    // back to their full long-form description + schema (Welle 11 token diet).
    setMetaToolRegistry(tools);

    // Rate limit -- pro Identity (User-Id, sonst IP, sonst 'anon').
    // Default 120/min, env-override per `SLOPDOGS_MCP_RATE_LIMIT`.
    const rateLimitMax = (() => {
        const raw = Number(envFirst('SLOPDOGS_MCP_RATE_LIMIT', 'DATADOGS_MCP_RATE_LIMIT'));
        return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 120;
    })();
    const mcpLimiter = rateLimit({
        windowMs: 60 * 1000,
        limit: rateLimitMax,
        standardHeaders: 'draft-7',
        legacyHeaders: false,
        keyGenerator: (req: Request) => {
            if (req.ctx?.user?.id) return req.ctx.user.id;
            if (req.ip) return ipKeyGenerator(req.ip);
            return 'anon';
        },
        message: {
            error: 'rate_limit_exceeded',
            error_description: `Too many MCP calls -- max ${rateLimitMax}/min per identity.`,
        },
    });

    router.post('/', mcpLimiter, async (req: Request, res: Response) => {
        const ctx = req.ctx;
        if (!ctx) {
            res.status(500).json({ error: 'no auth context — middleware misordered' });
            return;
        }
        // /mcp nimmt nur Bearer an: das Session-Cookie meldet hier niemanden an. Kein Client nutzt es (UI, Skill,
        // Tests sprechen /mcp mit Bearer), und so kann keine Seite im Browser des Nutzers mit dessen Session
        // MCP-Werkzeuge aufrufen.
        if ((!ctx.user && !ctx.isSuperUser) || (ctx.via === 'session' && !ctx.isSuperUser)) {
            const base = process.env.MCP_BASE_URL || `${req.protocol}://${req.get('host')}`;
            res.setHeader(
                'WWW-Authenticate',
                `Bearer realm="SlopDogs MCP", resource_metadata="${base}/.well-known/oauth-protected-resource"`,
            );
            res.status(401).json({
                error: 'unauthorized',
                error_description:
                    'Bearer token required. Discover OAuth at /.well-known/oauth-authorization-server, then sign in with the ' +
                    'required Google account. Closed beta: a beta key is required on first sign-in unless your account is a beta admin.',
            });
            return;
        }

        const skill = await loadSkill(deps.projectRoot);
        const skillContent = deps.plugins ? deps.plugins.ohneFremdeAbschnitte(skill) : PluginRegistry.leer().ohneFremdeAbschnitte(skill);
        const server = buildServer(tools, ctx, deps, skillContent, loadPackageVersion(deps.projectRoot));
        const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined, // stateless
        });
        res.on('close', () => {
            void transport.close();
            void server.close();
        });
        try {
            await server.connect(transport);
            await transport.handleRequest(req, res, req.body);
        } catch (err: any) {
            console.error('[mcp] handleRequest', err);
            if (!res.headersSent) {
                res.status(500).json({ error: 'mcp internal', message: err?.message ?? String(err) });
            }
        }
    });

    // GET /mcp: kein SSE im stateless Modus (405, Allow: POST) — aber der Body ist eine Willkommens-
    // nachricht, die dem anfragenden Agenten sagt, WAS zum Verbinden noetig ist (OAuth, geforderter
    // Account, Beta-Key). Ein MCP-Client, der hier GET probiert, liest so direkt den Weg zur Connection.
    router.get('/', (req: Request, res: Response) => {
        const base = process.env.MCP_BASE_URL || `${req.protocol}://${req.get('host')}`;
        // Lokaler Modus (Spur L): kein OAuth, kein Token — der Brief darf keinen Login-Weg beschreiben.
        if (LocalMode.isEnabled(process.env)) {
            res.set('Allow', 'POST')
                .status(405)
                .json({
                    error: 'method_not_allowed',
                    error_description: 'This server speaks MCP over POST /mcp (JSON-RPC, stateless). It does not use GET/SSE.',
                    service: 'SlopDogs MCP (local mode)',
                    message: 'Local network instance: no sign-in, no token. Every client in this network shares one local user.',
                    how_to_connect: {
                        transport: 'streamable-http (stateless): send JSON-RPC to POST /mcp without an Authorization header.',
                        example: `claude mcp add --transport http slopdogs ${base}/mcp`,
                    },
                });
            return;
        }
        res.set('Allow', 'POST')
            .status(405)
            .json({
                error: 'method_not_allowed',
                error_description: 'This server speaks MCP over POST /mcp (JSON-RPC, stateless). It does not use GET/SSE.',
                service: 'SlopDogs MCP',
                message: 'Welcome. To use SlopDogs, connect with OAuth and sign in with the required account.',
                how_to_connect: {
                    transport: 'streamable-http (stateless): send JSON-RPC to POST /mcp with an Authorization: Bearer <token> header.',
                    steps: [
                        `Discover OAuth: GET ${base}/.well-known/oauth-authorization-server and ${base}/.well-known/oauth-protected-resource.`,
                        'Register your client (RFC 7591 Dynamic Client Registration) at POST /auth/register. redirect_uri may be https://…, a loopback http://127.0.0.1:<port>/… or http://localhost:<port>/…, or your native app scheme such as cursor://anysphere.cursor-mcp/oauth/callback.',
                        'Authorize with PKCE (S256) at /auth/authorize — the flow opens Google sign-in in the system browser.',
                        'Sign in with the required Google account. Closed beta: a beta key is required on first sign-in unless your account is a beta admin.',
                        'Exchange the authorization code for a Bearer token at /auth/token, then call POST /mcp with that token.',
                    ],
                    discovery: `${base}/.well-known/oauth-authorization-server`,
                    manage_tokens: `${base}/auth/tokens`,
                },
            });
    });

    return router;
}
