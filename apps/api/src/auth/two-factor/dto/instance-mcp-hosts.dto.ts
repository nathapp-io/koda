import { ApiProperty } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, Validate, ValidatorConstraint, type ValidatorConstraintInterface } from 'class-validator';
import { MAX_MCP_HOSTS, normalizeMcpHostEntry } from '../../../projects/mcp/mcp-host-rule';

/**
 * thread-mcp US-002 — the instance MCP host allowlist's body and answer.
 *
 * `hosts` replaces the list rather than patching it: the admin page owns the whole set, and a
 * replacement is the only shape in which removing the last entry is expressible. Each entry is checked
 * against the same grammar the service canonicalizes with, so a body carrying a scheme, a path or an
 * unbracketed IPv6 literal is refused by the pipe with a 400 before an approval request could freeze it.
 *
 * The same DTO validates twice — once in the global pipe, once inside the approval command, which has
 * no HTTP pipe — so both paths refuse the same bodies.
 */

/** Every entry of the list must be one the grammar allows; the list itself is checked by the decorators below. */
@ValidatorConstraint({ name: 'mcpHostEntries', async: false })
class McpHostEntriesConstraint implements ValidatorConstraintInterface {
  validate(value: unknown): boolean {
    if (!Array.isArray(value)) return false;
    return value.every((entry) => typeof entry === 'string' && normalizeMcpHostEntry(entry) !== null);
  }
}

export class UpdateInstanceMcpHostsDto {
  @ApiProperty({
    description: 'The hosts the instance may reach, as host, host:port, [ipv6] or [ipv6]:port',
    type: [String],
    maxItems: MAX_MCP_HOSTS,
  })
  @IsArray({ message: 'common.validation.isArray' })
  @ArrayMaxSize(MAX_MCP_HOSTS, { message: 'common.validation.mcpHostLimit|{"max":50}' })
  @Validate(McpHostEntriesConstraint, { message: 'common.validation.mcpHostEntry' })
  declare hosts: string[];
}

/** The allowlist as both routes answer it, in the canonical form it is stored in. */
export class InstanceMcpHostsDto {
  @ApiProperty({ description: 'The canonical hosts the instance may reach', type: [String] })
  declare hosts: string[];

  static from(hosts: readonly string[]): InstanceMcpHostsDto {
    return { hosts: [...hosts] };
  }
}
