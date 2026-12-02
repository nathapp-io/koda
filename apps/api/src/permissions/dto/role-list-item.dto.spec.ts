import type { RoleListEntry } from '../permissions.types';
import { RoleListItemDto } from './role-list-item.dto';

const entry = (overrides: Partial<RoleListEntry> = {}): RoleListEntry => ({
  id: 'role-1',
  key: 'qa',
  name: 'QA',
  description: 'Runs the QA pass',
  scope: 'PROJECT',
  system: false,
  locked: false,
  permissions: ['ticket.read'],
  memberCount: 2,
  ...overrides,
});

/**
 * US-005 (R3-54): the roles list carries how many principals hold each role. The count is the only
 * field `GET /roles` adds to `RoleDto`; create and update keep the narrower shape.
 */
describe('RoleListItemDto', () => {
  it('carries every RoleDto field plus memberCount', () => {
    const dto = RoleListItemDto.from(entry());

    expect(dto).toEqual({
      id: 'role-1',
      key: 'qa',
      name: 'QA',
      description: 'Runs the QA pass',
      scope: 'PROJECT',
      system: false,
      locked: false,
      permissions: ['ticket.read'],
      expandedKeys: ['ticket.read'],
      memberCount: 2,
    });
  });

  it('keeps a zero count instead of dropping the field', () => {
    const dto = RoleListItemDto.from(entry({ memberCount: 0 }));

    expect(dto.memberCount).toBe(0);
    expect(Object.keys(dto)).toContain('memberCount');
  });

  it('adds memberCount without changing what RoleDto answers', () => {
    const listed = RoleListItemDto.from(entry());
    const plain = RoleListItemDto.from(entry({ memberCount: 7 }));

    expect(plain.memberCount).toBe(7);
    expect(listed.expandedKeys).toEqual(['ticket.read']);
  });
});
