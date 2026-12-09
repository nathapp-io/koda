import { Controller, Get, HttpStatus, Query, Res, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Principal } from '@nathapp/nestjs-auth';
import type { KodaPrincipal } from '../../../auth/principal/koda-principal.types';
import { Requires } from '../../../permissions/requires.decorator';
import { RequiresGuard } from '../../../permissions/requires.guard';
import { ProjectMcpOAuthService, type McpOAuthCallbackQuery } from './project-mcp-oauth.service';

/**
 * The redirect answer: Fastify's `reply.redirect`, which sets `Location` and sends an empty body. Only the two
 * members this route uses are named, so the controller stays free of the adapter's types.
 */
type RedirectReply = { redirect(url: string, code?: number): unknown };

/**
 * thread-mcp US-009 — the OAuth callback: `GET /mcp-oauth/callback?code&state&iss&error`.
 *
 * The browser's return leg. `ProjectMcpOAuthService.connect` sent it to the authorization server with
 * `redirectUri = <WEB_PUBLIC_URL>/api/mcp-oauth/callback`, so the web app proxies this path through to the API
 * and the browser's `koda_token` cookie (or a bearer token) authenticates it like any other route.
 *
 * Every answer is a redirect, never an envelope: the browser is on its way back to a page, not to a client that
 * reads `JsonResponse`. That is the documented exception to `.nax/rules/api-controllers.md` — the 302 body is
 * empty, and the outcome travels as the `mcpOAuth` / `mcpOAuthError` query flags the settings page reads.
 *
 * `@Requires('project.mcp.connect', { enforcedBy: 'service' })` with no `ProjectMembershipGuard`: the request
 * names no project, and the project a state belongs to is only known once the pending row has been redeemed. So
 * the guard passes through, and the service decides both the starting-user check and the key itself, as
 * `api-auth.md` requires for an edge decided on a row the route has not loaded.
 */
@ApiTags('projects')
@ApiBearerAuth()
@Controller('mcp-oauth')
export class McpOAuthCallbackController {
  constructor(private readonly oauth: ProjectMcpOAuthService) {}

  @Get('callback')
  @UseGuards(RequiresGuard)
  @Requires('project.mcp.connect', { enforcedBy: 'service' })
  @ApiOperation({ summary: 'Complete a project MCP server OAuth sign-in (project.mcp.connect)' })
  @ApiQuery({ name: 'code', required: false, schema: { type: 'string' } })
  @ApiQuery({ name: 'state', required: false, schema: { type: 'string' } })
  @ApiQuery({ name: 'iss', required: false, schema: { type: 'string' } })
  @ApiQuery({ name: 'error', required: false, schema: { type: 'string' } })
  @ApiResponse({
    status: 302,
    description:
      'The project settings tab, with mcpOAuth=connected, or mcpOAuth=failed and a mcpOAuthError from a fixed set',
  })
  @ApiResponse({ status: 401, description: 'No signed-in session' })
  async callback(
    @Query('code') code: unknown,
    @Query('state') state: unknown,
    @Query('iss') iss: unknown,
    @Query('error') error: unknown,
    @Principal() principal: KodaPrincipal,
    @Res() reply: RedirectReply,
  ) {
    const answer = await this.oauth.finish({ principal, callback: callbackQuery({ code, state, iss, error }) });
    // The status is explicit: Nest has already set the reply's status to the route's 200, and Fastify's
    // `redirect(url)` would keep that status instead of its own 302 default.
    return reply.redirect(answer.location, HttpStatus.FOUND);
  }
}

/**
 * The query the browser sent, as strings. A repeated parameter arrives as an array, and a value that is not a
 * string is dropped rather than coerced: the callback only ever acts on what an authorization server wrote once.
 */
function callbackQuery(raw: Record<string, unknown>): McpOAuthCallbackQuery {
  return {
    ...queryString('code', raw),
    ...queryString('state', raw),
    ...queryString('iss', raw),
    ...queryString('error', raw),
  };
}

/** One query value, when the browser sent it exactly once as a string; anything else is absent. */
function queryString(key: keyof McpOAuthCallbackQuery, raw: Record<string, unknown>): McpOAuthCallbackQuery {
  const value = raw[key];
  return typeof value === 'string' ? { [key]: value } : {};
}
