import { ApiProperty } from '@nestjs/swagger';
import type { RoleListEntry } from '../permissions.types';
import { RoleDto } from './role.dto';

/**
 * US-005 (R3-54): one row of `GET /roles` — everything `RoleDto` answers plus `memberCount`, the
 * number of distinct principals (users and agents) holding the role, counted across every scope.
 *
 * `RoleDto` itself is unchanged, so the create and update routes keep answering the narrower shape;
 * only the list says how many members a role has.
 */
export class RoleListItemDto extends RoleDto {
  @ApiProperty({
    description: 'Distinct principals holding this role, across every scope',
    example: 2,
  })
  declare memberCount: number;

  static from(role: RoleListEntry): RoleListItemDto {
    return { ...RoleDto.from(role), memberCount: role.memberCount };
  }
}
