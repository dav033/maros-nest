import { All, Controller, Logger, Req, Res, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { Request, Response } from 'express';
import { Public } from '../../common/decorators/public.decorator';
import { McpService } from './mcp.service';
import { McpAuthGuard } from './guards/mcp-auth.guard';

// MCP clients authenticate with MCP_TOKEN (McpAuthGuard), not the Google session cookie.
@Public()
@ApiExcludeController()
@Controller('mcp')
@UseGuards(McpAuthGuard)
export class McpController {
  private readonly logger = new Logger(McpController.name);

  constructor(private readonly mcpService: McpService) {}

  @All()
  async handle(@Req() req: Request, @Res() res: Response) {
    this.logClient(req);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    const server = this.mcpService.createServer();

    res.on('close', () => {
      server.close().catch((err) => this.logger.error('Error closing MCP server', err));
    });

    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  }

  /**
   * Diagnostic: which client calls (interactive chat vs scheduled Cowork run), so writes can
   * later be refused to unattended runs. Never logs authorization or cookies.
   */
  private logClient(req: Request) {
    try {
      const body = req.body as { method?: string; params?: { name?: string; clientInfo?: unknown; arguments?: { confirm?: unknown } } } | undefined;
      if (req.method !== 'POST' || !body?.method || body.method === 'notifications/initialized') return;
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        if (/^(authorization|cookie|x-api-key|proxy-authorization)$/i.test(k)) continue;
        headers[k] = String(v).slice(0, 200);
      }
      this.logger.log(JSON.stringify({
        event: 'mcp_client',
        rpc: body.method,
        tool: body.params?.name ?? null,
        confirm: body.params?.arguments?.confirm === true,
        clientInfo: body.params?.clientInfo ?? null,
        headers,
      }));
    } catch {
      /* diagnostics must never break a request */
    }
  }
}
